/**
 * Serveurs MCP donnés aux agents. Écrits une fois, traduits pour chaque CLI au lancement ; rien n'est ajouté à leurs réglages.
 *   ~/.config/orch/mcp.json  { "mcpServers": { … } }  (format de Claude Code) : toujours donnés
 *   ceux de Claude Code (~/.claude.json) : donnés aux autres IA si l'utilisateur les partage dans /mcp
 * Le .mcp.json d'un projet n'est pas lu : un dépôt téléchargé pourrait sinon lancer ce qu'il veut.
 */
import { spawn } from './which.js';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { HOME, loadConfig, readJson, writeJson, type Config } from './config.js';
import { t } from './i18n.js';
import { kill, running } from './runner.js';
import type { Cli } from './types.js';

export interface Server { type?: string; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string> }
export type Servers = Record<string, Server>;

export const mcpPath = () => join(HOME, 'mcp.json');
/** « ${NOM} » et « ${NOM:-défaut} » sont remplacés, comme dans Claude Code : aucune clé n'a besoin d'être en clair. */
const fill = <T>(value: T): T => typeof value === 'string' ? value.replace(/\$\{(\w+)(?::-([^}]*))?\}/g, (_, name, other) => process.env[name] ?? other ?? '') as T
  : Array.isArray(value) ? value.map(fill) as T : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v)])) as T : value;
const usable = (all: unknown): Servers => Object.fromEntries(Object.entries((all ?? {}) as Servers).filter(([, s]) => typeof s?.command === 'string' || typeof s?.url === 'string'));

export const ownServers = (): Servers => usable(readJson<{ mcpServers?: Servers }>(mcpPath(), {}).mcpServers);
export function claudeServers(home = homedir()): Servers {
  try { return usable(readJson<{ mcpServers?: Servers }>(join(home, '.claude.json'), {}).mcpServers); } catch { return {}; }
}

/** Ce que reçoit cette CLI. Claude a déjà les siens. */
export function serversFor(cli: Cli, config: Pick<Config, 'mcp'> = loadConfig(), own = ownServers(), claude = config.mcp.length ? claudeServers() : {}): Servers {
  return fill({ ...(cli === 'claude' ? {} : Object.fromEntries(Object.entries(claude).filter(([name]) => config.mcp.includes(name)))), ...own });
}
/** CLI à qui un serveur peut être donné au lancement ; les autres gardent leur propre liste. */
export const RECEIVES: readonly string[] = ['claude', 'opencode', 'kiro-cli'];

export const forOpencode = (servers: Servers) => ({ servers: Object.fromEntries(Object.entries(servers).map(([name, s]) => [name, s.command
  ? { type: 'local', command: [s.command, ...s.args ?? []], ...(s.env && { environment: s.env }) }
  : { type: 'remote', url: s.url, ...(s.headers && { headers: s.headers }) }])) });
const pairs = (o: Record<string, string> = {}) => Object.entries(o).map(([name, value]) => ({ name, value }));
export const forAcp = (servers: Servers) => Object.entries(servers).map(([name, s]) => s.command
  ? { name, command: s.command, args: s.args ?? [], env: pairs(s.env) }
  : { type: s.type === 'sse' ? 'sse' : 'http', name, url: s.url, headers: pairs(s.headers) });

/** Vrai navigateur pour toutes les IA (pages, clics, formulaires, captures), ajouté seulement si l'utilisateur le choisit dans /mcp.
 *  Profil vide et jetable : ni ses mots de passe ni ses sessions. Version et empreinte fixées : rien ne change sans une mise à jour d'orch. */
export const BROWSER = 'browser';
const TOOL = { name: 'chrome-devtools-mcp', version: '1.17.0', integrity: 'sha512-ak40ip3Q5hp9U45Dta4nKM1rmG1PhKO66JoQvR1jCdfqK8m/HWPxEhXC9LZT4VVenAUkNjkfnYCjrisX53rHPg==', entry: 'out/Default/gen/src/bin/chrome-devtools-mcp.js' };
const toolDir = () => join(HOME, 'tools', `${TOOL.name}-${TOOL.version}`);
/** Lancé par son chemin complet : un paquet du même nom dans un projet n'est jamais pris à sa place. */
export const browserServer = (): Server => ({ command: process.execPath, args: [join(toolDir(), 'node_modules', TOOL.name, TOOL.entry),
  '--headless', '--isolated', '--usageStatistics=false', '--performanceCrux=false', '--fileNavigations=false', '--categoryPerformance=false', '--categoryMemory=false', '--categoryEmulation=false'] });
/** Installé une fois dans le dossier d'orch, sans exécuter aucun script du paquet. */
export async function installBrowser(): Promise<Server> {
  const dir = toolDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // npm refuse le paquet si son contenu ne correspond pas à l'empreinte du fichier de verrouillage.
  const url = `https://registry.npmjs.org/${TOOL.name}/-/${TOOL.name}-${TOOL.version}.tgz`, dependencies = { [TOOL.name]: TOOL.version };
  writeJson(join(dir, 'package.json'), { name: 'orch-tools', version: '1.0.0', private: true, dependencies });
  writeJson(join(dir, 'package-lock.json'), { name: 'orch-tools', version: '1.0.0', lockfileVersion: 3, requires: true, packages: {
    '': { name: 'orch-tools', version: '1.0.0', dependencies }, [`node_modules/${TOOL.name}`]: { version: TOOL.version, resolved: url, integrity: TOOL.integrity } } });
  await new Promise<void>((ok, fail) => {
    let noise = '';
    const child = spawn('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/'], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], timeout: INSTALL_MS });
    child.stderr!.on('data', d => { noise = (noise + d).slice(-4000); });
    child.on('error', fail).on('close', code => code === 0 ? ok() : fail(new Error(why(noise) ?? `npm: ${code}`)));
  });
  return browserServer();
}
/** Ajoute un serveur à mcp.json sans toucher au reste du fichier. */
export function addServer(name: string, server: Server): void {
  const file = readJson<{ mcpServers?: Servers }>(mcpPath(), {});
  writeJson(mcpPath(), { ...file, mcpServers: { ...file.mcpServers, [name]: server } });
}

export interface Health { ok: boolean; tools: number; error: string; ms: number }
const HELLO = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'orch', version: '0.1.0' } };

/** Vrai essai, sans IA ni tokens : ouvre le serveur et lui demande ses outils. */
export async function tryServer(server: Server, timeoutMs = 20_000): Promise<Health> {
  const s = fill(server), start = Date.now();
  try {
    const tools = await (s.command ? local(s, timeoutMs) : remote(s, timeoutMs));
    return { ok: true, tools, error: '', ms: Date.now() - start };
  } catch (e) {
    const error = (e as Error).name === 'TimeoutError' ? t().mcpSilent(Math.round(timeoutMs / 1000)) : String(((e as Error).cause as Error | undefined)?.message || (e as Error).message);
    return { ok: false, tools: 0, error: error.replace(/\s+/g, ' ').slice(0, 200), ms: Date.now() - start };
  }
}

/** npm finit toujours par « A complete log… » : la cause est plus haut. */
const why = (noise: string) => {
  const lines = noise.split('\n').map(l => l.trim()).filter(l => l && !/complete log of this run|^at |^npm (warn|notice)/i.test(l));
  return lines.find(l => /not found|enoent|eacces|cannot|missing|invalid|unauthori|denied|\d{3} /i.test(l)) ?? lines.at(-1);
};

/** Ces programmes téléchargent d'abord le serveur : les couper au milieu laisse une installation cassée, que npm ne répare pas seul. */
const DOWNLOADS = /^(npx|bunx|pnpx|pnpm|yarn|uvx|uv|pipx)(\.cmd|\.exe)?$/i;
const INSTALL_MS = 10 * 60_000;

const local = (s: Server, timeoutMs: number) => new Promise<number>((ok, fail) => {
  // Dans un fichier et non un tuyau : si orch se ferme, l'installation continue sans erreur d'écriture.
  const dir = mkdtempSync(join(tmpdir(), 'orch-mcp-')), log = openSync(join(dir, 'log'), 'a');
  const child = spawn(s.command!, s.args ?? [], { cwd: HOME, env: { ...process.env, ...s.env }, stdio: ['pipe', 'pipe', log], detached: process.platform !== 'win32' });
  closeSync(log);
  running.add(child);
  const noise = () => { try { return readFileSync(join(dir, 'log'), 'utf8').slice(-4000); } catch { return ''; } };
  const end = (done: () => void) => { clearTimeout(timer); running.delete(child); kill(child, 'SIGKILL'); done(); rmSync(dir, { recursive: true, force: true }); };
  let timer = setTimeout(() => {
    if (!DOWNLOADS.test(basename(s.command!))) return end(() => fail(new Error(t().mcpSilent(Math.round(timeoutMs / 1000)))));
    fail(new Error(t().mcpInstalling(Math.round(timeoutMs / 1000))));
    running.delete(child);
    child.unref();
    for (const pipe of [child.stdin, child.stdout]) (pipe as unknown as { unref?(): void }).unref?.();
    timer = setTimeout(() => end(() => {}), INSTALL_MS).unref();
  }, timeoutMs);
  const send = (m: object) => child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  child.stdin!.on('error', () => {});
  child.on('error', (e: NodeJS.ErrnoException) => end(() => fail(new Error(e.code === 'ENOENT' ? t().mcpNoCommand(s.command!) : e.message))));
  child.on('close', code => end(() => fail(new Error(why(noise()) || t().mcpClosed(code)))));
  createInterface({ input: child.stdout! }).on('line', line => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.error) return end(() => fail(new Error(m.error.message)));
    if (m.id === 1) { send({ method: 'notifications/initialized' }); send({ id: 2, method: 'tools/list', params: {} }); }
    if (m.id === 2) end(() => ok(m.result?.tools?.length ?? 0));
  });
  send({ id: 1, method: 'initialize', params: HELLO });
});

async function remote(s: Server, timeoutMs: number): Promise<number> {
  const signal = AbortSignal.timeout(timeoutMs);
  let session: string | null = null;
  const post = async (m: any) => {
    const r = await fetch(s.url!, { method: 'POST', signal, body: JSON.stringify({ jsonrpc: '2.0', ...m }), headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'mcp-protocol-version': HELLO.protocolVersion, ...(session && { 'mcp-session-id': session }), ...s.headers } });
    if (r.status === 401 || r.status === 403) throw new Error(t().mcpSignIn(r.status));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    session = r.headers.get('mcp-session-id') ?? session;
    if (!m.id) { await r.body?.cancel(); return null; }
    if (!r.headers.get('content-type')?.includes('event-stream')) return check(await r.json());
    let text = '';
    const decoder = new TextDecoder();
    for await (const chunk of r.body!) {
      text += decoder.decode(chunk, { stream: true });
      for (const line of text.slice(0, text.lastIndexOf('\n') + 1).split('\n')) {
        if (!line.startsWith('data:')) continue;
        try { const d = JSON.parse(line.slice(5)); if (d.id === m.id) return check(d); } catch (e) { if (!(e instanceof SyntaxError)) throw e; }
      }
    }
    throw new Error(t().empty);
  };
  const check = (d: any) => { if (d.error) throw new Error(d.error.message); return d.result; };
  await post({ id: 1, method: 'initialize', params: HELLO });
  await post({ method: 'notifications/initialized' });
  return (await post({ id: 2, method: 'tools/list', params: {} }))?.tools?.length ?? 0;
}

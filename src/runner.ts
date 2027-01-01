/** Lance un agent, suit son flux, l'arrête proprement, et bascule sur le suivant en cas d'échec. */
import { spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'cross-spawn';
import { ADAPTERS, type Mode } from './adapters.js';
import { activePauses, isPaused, pause } from './config.js';
import { t } from './i18n.js';
import { ATTEMPTS, backoff, isTransient, NETWORK, reconnect, type Network } from './resilience.js';
import { forOpencode, mcpPath, RECEIVES, serversFor, type Servers } from './mcp.js';
import { LIVE, type Permission, type Reply } from './live.js';
import { providerEnv } from './providers.js';
import type { AgentEvent, Cli, Route } from './types.js';
import { localName } from './localmodel.js';
import { redact } from './redact.js';

export interface RunOptions extends Mode {
  cwd: string;
  signal: AbortSignal;
  timeoutMs: number;
  /** Silence toléré avant de conclure à un blocage ; raccourci dans les tests. */
  silence?: { start: number; work: number };
  onEvent(event: AgentEvent): void;
  /** Pose la question à l'utilisateur ; absent = la CLI refuse seule ce qui n'est pas permis. `gone` : l'agent n'attend plus. */
  permit?(p: Permission, gone: AbortSignal): Promise<Reply>;
}
export interface RunResult { ok: boolean; output: string; error: string; limit?: { global: boolean; key: string; until: number }; broken?: { key: string; until: number };
  /** Arrêté parce qu'il ne donnait plus signe de vie. */
  stuck?: boolean }
export type Launch = (route: Route, prompt: string, options: RunOptions) => Promise<RunResult>;

const LIMIT = /hit your .*limit|usage limit|rate[ _-]?limit|limit reached|quota|\b429\b|too many requests|insufficient (balance|credits)|credit balance|resource[ _-]?exhausted|out of credits/i;
// Limite du compte entier (plus de crédit, facturation) : tous les modèles de cette CLI échoueraient pareil, on passe à une autre CLI.
/** Serveur surchargé (souvent renvoyé en 429, comme un quota) : réessayer dans quelques minutes, pas dans une heure.
 *  Idée reprise de T3 Code (provider-opencode/requestFailure.ts, MIT) : seul un message sans « quota » ni « limit » est une surcharge. */
export const OVERLOADED = /overloaded|server_is_overloaded|temporarily (?:busy|unavailable|overloaded)|\b529\b|\b503\b|service unavailable|capacity/i;
const REAL_LIMIT = /quota|usage limit|limit reached|hit your|rate[ _-]?limit|credit|billing|balance|exhausted/i;
export const overloaded = (text: string) => OVERLOADED.test(text) && !REAL_LIMIT.test(text);
export const GLOBAL_LIMIT = /(session|weekly|monthly) limit|credit balance|insufficient[ _](balance|credits|quota)|out of credits|plan and billing|billing details|billing_hard_limit/i;
/** Clé refusée (tout le provider) ou modèle inconnu : inutile de réessayer tout de suite. */
const BAD_KEY = /\b401\b|unauthori[sz]ed|invalid.{0,20}(api )?key|incorrect api key/i;
const BROKEN = /\b40[34]\b|model.{0,40}(not found|not exist|unavailable|not supported)|no endpoints/i;
const HOUR = 3_600_000, COOL_DOWN = 10 * 60_000;
/** Silence toléré : au démarrage, puis en travail (une compilation ou des tests peuvent rester muets longtemps). */
const SILENCE = { start: 3 * 60_000, work: 10 * 60_000 };

export const running = new Set<ChildProcess>();
export function kill(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
  else try { process.kill(-child.pid, signal); } catch { /* déjà terminé */ }
}
// Les agents ont leur propre groupe de processus : sans ceci, ils survivraient à orch.
process.on('exit', () => running.forEach(child => kill(child, 'SIGKILL')));

/** OpenCode recopie sinon la description de tous les skills à chaque message (131 000 tokens mesurés pour « OK ») ; orch donne déjà les bons. */
/** OpenCode donne aussi un titre à chaque conversation, avec un autre modèle parfois en ligne : avec un modèle local, le titre reste local. */
const lean = (servers: Servers, model: string) => ({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...(localName(model) && { small_model: model }), permission: { skill: 'deny' }, ...(Object.keys(servers).length && { mcp: forOpencode(servers) }) }) });

/** Certains fournisseurs recopient la clé refusée dans leur message : elle ne doit ni s'afficher ni entrer dans l'historique. */
export const hideKeys = (text: string) => redact(text);

/** La ligne qui dit pourquoi ; une CLI en texte simple la noie souvent au milieu de son accueil. */
export function reason(noise: string, search = false): string {
  const lines = noise.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').map(l => l.trim()).filter(Boolean);
  return ((search && lines.find(l => /sign(ed)?[ -]?in|log(ged)?[ -]?in|authenticat|api key|unauthori[sz]ed|not configured|quota|error/i.test(l))) || lines.at(-1) || '').slice(0, 300);
}

/** Claude lit le fichier lui-même : aucune clé n'apparaît dans la liste des programmes. */
const shared = (servers: Servers, cli: string) => cli === 'claude' && Object.keys(servers).length ? ['--mcp-config', mcpPath()] : [];

export const launch: Launch = (route, prompt, options) => new Promise(resolve => {
  const adapter = ADAPTERS[route.cli];
  let text = '', final: string | undefined, error = '', limitUntil: number | undefined, noise = '', settled = false;
  const { permit } = options, live = permit && !options.readonly && !options.auto && !options.light ? LIVE[route.cli] : undefined;
  // Un relecteur ou un simple essai n'a pas besoin d'outils qui agissent ailleurs.
  const servers = options.light || options.readonly || !RECEIVES.includes(route.cli) ? {} : serversFor(route.cli);
  const child = spawn(adapter.command ?? route.cli, live ? [...live.args(route.model, options), ...shared(servers, route.cli)] : [...adapter.args(route.model, options, prompt), ...shared(servers, route.cli)], {
    cwd: options.cwd, detached: process.platform !== 'win32',
    // ORCH_DEPTH évite qu'un agent qui connaît orch se délègue la tâche à lui-même.
    env: { ...process.env, ...(route.cli === 'opencode' && { ...lean(servers, route.model), ...providerEnv() }),
      // Une CLI non connectée ne doit pas ouvrir une page de connexion chez l'utilisateur.
      ...(adapter.text && { NO_BROWSER: 'true', BROWSER: 'false' }), ORCH_DEPTH: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  running.add(child);
  const provider = route.cli === 'opencode' ? `opencode:${route.model.split('/')[0]}/*` : undefined;
  const stop = () => { kill(child, 'SIGTERM'); setTimeout(() => kill(child, 'SIGKILL'), 3000).unref(); };
  // Le temps passé à attendre l'utilisateur ne compte pas dans la durée accordée à l'agent.
  let timer: NodeJS.Timeout | undefined, left = options.timeoutMs, since = 0, asking = 0;
  const count = () => { since = Date.now(); timer = setTimeout(() => { error = t().timeout; stop(); }, left); };
  count();
  let quiet: NodeJS.Timeout | undefined, stuck = false;
  const { start: first, work } = options.silence ?? SILENCE;
  const alive = (ms = work) => { clearTimeout(quiet); if (!settled && !asking) quiet = setTimeout(() => { stuck = true; error = t().silent(Math.round(ms / 60_000)); stop(); }, ms); };
  alive(first);
  const gone = new AbortController();
  const ask = async (p: Permission): Promise<Reply> => {
    if (!asking++) { clearTimeout(timer); clearTimeout(quiet); left -= Date.now() - since; }
    try { return await permit!(p, gone.signal); } catch { return { allow: false }; } finally { if (!--asking && !settled) { count(); alive(); } }
  };
  options.signal.addEventListener('abort', stop, { once: true });
  if (options.signal.aborted) stop();

  const finish = (code: number | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(quiet);
    gone.abort();
    options.signal.removeEventListener('abort', stop);
    running.delete(child);
    const output = (final || text).trim();
    const ok = code === 0 && !error && output !== '';
    if (!ok && !error) error = reason(adapter.text ? `${text}\n${noise}` : noise, adapter.text) || (code === 0 ? t().empty : `exit ${code}`);
    error = hideKeys(error);
    const busy = !ok && limitUntil === undefined && overloaded(`${error}\n${noise}`);
    const limited = !ok && (busy || limitUntil !== undefined || LIMIT.test(`${error}\n${noise}`));
    const global = !busy && (limitUntil !== undefined || GLOBAL_LIMIT.test(`${error}\n${noise}`));
    const node = `${route.cli}:${route.model}`;
    resolve({
      ok, output, error, ...(stuck && { stuck }),
      // Le solde d'un provider ne concerne pas les autres providers d'OpenCode.
      ...(limited ? { limit: { global, key: global ? provider ?? route.cli : node, until: busy ? Date.now() + 2 * 60_000 : Math.max(limitUntil ?? 0, Date.now() + (limitUntil ? 60_000 : HOUR)) } }
        : !ok && !options.signal.aborted && (BAD_KEY.test(error) || BROKEN.test(error)) ? { broken: { key: provider && BAD_KEY.test(error) ? provider : node, until: Date.now() + 6 * HOUR } } : {}),
    });
  };

  const receive = (data: unknown) => {
    if (!data || typeof data !== 'object') return;
    for (const event of adapter.parse(data)) {
      if (event.type === 'text') text += event.text;
      else if (event.type === 'final') final = event.text;
      else if (event.type === 'error') { error = event.text; limitUntil = event.limitUntil ?? limitUntil; }
      options.onEvent(event);
    }
  };
  const talk = live?.open({ cwd: options.cwd, model: route.model, prompt, mode: options, servers, ask, emit: receive,
    send: message => { if (child.stdin!.writable) child.stdin!.write(`${JSON.stringify(message)}\n`); },
    end: () => { child.stdin!.end(); setTimeout(() => { if (!settled) { kill(child, 'SIGTERM'); finish(0); } }, 1500).unref(); } });
  createInterface({ input: child.stdout! }).on('line', line => {
    alive();
    if (adapter.text) { const plain = line.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, ''); text += `${plain}\n`; return options.onEvent({ type: 'text', text: `${plain}\n` }); }
    let data: unknown;
    try { data = JSON.parse(line); } catch { noise = `${noise}\n${line}`.slice(-4000); return; }
    if (data && typeof data === 'object') receive(talk ? talk(data) : data);
  });
  child.stderr!.on('data', (chunk: Buffer) => { noise = (noise + chunk).slice(-4000); });
  child.stdin!.on('error', () => { /* la CLI s'est arrêtée sans lire la consigne */ });
  if (!live) child.stdin!.end(adapter.stdin ? prompt : '');
  child.on('error', (e: Error) => { error = e.message; finish(1); });
  child.on('close', finish);
  // Un processus de fond laissé par la CLI peut garder la sortie ouverte : on n'attend pas plus de 2 s.
  child.on('exit', (code: number | null) => setTimeout(() => finish(code), 2000).unref());
});

export interface FallbackHooks { onRoute(route: Route): void; onFailure(route: Route, reason: string): void; onResult?(route: Route, ok: boolean, limited: boolean): void;
  /** Panne passagère : on attend ou on réessaie. */
  onWait?(text: string): void }

/** Essaie les routes dans l'ordre jusqu'au premier succès. */
export async function runWithFallback(routes: Route[], prompt: string, options: RunOptions & FallbackHooks, start: Launch = launch, net: Network = NETWORK):
  Promise<{ route: Route; output: string }> {
  const failures: string[] = [], trace: string[] = [];
  const stopped = () => { if (options.signal.aborted) throw new Error(t().stoppedShort); };
  for (const route of routes) {
    if (isPaused(route, activePauses())) continue; // mis en pause entre-temps par un autre agent
    options.onRoute(route);
    for (let attempt = 1, cuts = 0; ; attempt++) {
      // Le travail déjà fait est dans les fichiers : la tentative suivante reprend, elle ne recommence pas.
      const retry = (failures.length || attempt > 1 || cuts) && !options.readonly
        ? `\n\nAn agent already started this task, then stopped. Continue from there after checking the state of the files; do not redo or duplicate what is done.\nWhat it did:\n${trace.slice(-40).join('\n').slice(-6000) || '(nothing visible)'}` : '';
      const result = await start(route, prompt + retry, { ...options, onEvent: e => {
        if (e.type === 'activity') trace.push(`- ${e.text}`);
        else if (e.type === 'text' && e.text.trim()) trace.push(e.text.trim());
        options.onEvent(e);
      } });
      stopped();
      if (result.ok) { options.onResult?.(route, true, false); return { route, output: result.output }; }
      const passing = !result.limit && !result.broken && (result.stuck || isTransient(result.error));
      if (passing && !(await net.online())) {
        // Plus d'internet : aucune IA n'est en cause, changer d'IA n'aiderait pas.
        options.onWait?.(t().offline);
        const back = await reconnect(net, options.signal);
        stopped();
        if (!back) throw new Error(t().stillOffline);
        options.onWait?.(t().backOnline);
        if (++cuts <= 5) { attempt--; continue; }
      } else if (passing && !result.stuck && attempt < ATTEMPTS) {
        const ms = backoff(attempt - 1);
        options.onWait?.(t().retrying(`${route.cli} (${route.model})`, result.error.slice(0, 120), Math.ceil(ms / 1000), attempt + 1, ATTEMPTS));
        await net.sleep(ms, options.signal);
        stopped();
        continue;
      }
      // Disjoncteur : une IA qui vient d'échouer plusieurs fois est laissée tranquille, puis le battement de cœur la reteste.
      const taint = result.limit ?? result.broken ?? (passing ? { key: `${route.cli}:${route.model}`, until: Date.now() + COOL_DOWN } : undefined);
      if (taint) pause(taint.key, taint.until);
      // Une panne du service n'est pas un mauvais travail : elle ne baisse pas la note.
      options.onResult?.(route, false, Boolean(result.limit) || passing);
      const reason = result.limit ? t().quota : result.error;
      failures.push(`${route.cli} (${route.model}): ${reason}`);
      options.onFailure(route, reason);
      break;
    }
  }
  throw new Error(failures.length ? t().allFailed(failures.join('; ')) : t().noCliAvailable);
}

/** Vrai test d'un modèle, comme une « readiness probe » : une clé présente ne prouve pas qu'elle marche. */
export async function probe(route: Route, start: Launch = launch): Promise<{ ok: boolean; error: string }> {
  const cwd = mkdtempSync(join(tmpdir(), 'orch-probe-'));
  try {
    const r = await start(route, 'Reply only: ok', { cwd, readonly: false, auto: false, light: true, signal: new AbortController().signal, timeoutMs: 90_000, onEvent() {} });
    const taint = r.limit ?? r.broken ?? (r.ok ? undefined : { key: `${route.cli}:${route.model}`, until: Date.now() + HOUR });
    if (taint) pause(taint.key, taint.until);
    return { ok: r.ok, error: r.limit ? t().quota : r.error };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

export const onPath = (command: string): boolean => spawnSync(process.platform === 'win32' ? 'where' : 'which', [command], { stdio: 'ignore' }).status === 0;
export const installed = (cli: Cli): boolean => onPath(ADAPTERS[cli]?.command ?? cli);

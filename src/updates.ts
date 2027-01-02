/** Nouvelle version d'une CLI : cherchée une fois par jour, proposée, jamais installée sans accord. */
import { spawn } from 'cross-spawn';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { ADAPTERS } from './adapters.js';
import { HOME, readJson, writeJson } from './config.js';
import type { Cli } from './types.js';
import { sync as which } from './which.js';

/** orch lui-même, suivi comme une CLI. Sa version se lit sur le disque : juste après une mise à jour, c'est déjà la nouvelle. */
export const SELF = 'orch' as Cli;
const home = new URL('../../', import.meta.url), REPO = 'babaissandiaye20/orch';
const own = () => versionIn(JSON.parse(readFileSync(new URL('package.json', home), 'utf8')).version);
/** Une copie de travail (git clone) se met à jour avec git : npm la remplacerait. */
export const followsReleases = () => !existsSync(new URL('.git', home));

export interface Update { cli: Cli; from: string; to: string; run: string[] }
const DAY = 86_400_000, path = () => join(HOME, 'updates.json');

const out = (command: string, args: string[], ms = 15_000) => new Promise<string>(resolve => {
  let text = '';
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: ms });
  for (const s of [child.stdout!, child.stderr!]) s.on('data', d => { text += d; });
  child.on('error', () => resolve(''));
  child.on('close', () => resolve(text));
});
export const versionIn = (text: string) => /\d+\.\d+\.\d+/.exec(text)?.[0];
/** Vrai si `b` est plus récente ; une version locale en avance sur l'annonce officielle n'est pas « à mettre à jour ». */
export const newer = (a: string, b: string) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i]! > x[i]!;
  return false;
};

const get = (url: string, init: RequestInit = {}) => fetch(url, { signal: AbortSignal.timeout(10_000), ...init });
const npm = async (name: string) => (await (await get(`https://registry.npmjs.org/${name}/latest`)).json() as { version?: string }).version;
const SOURCES: Record<string, { latest(): Promise<string | undefined>; run: string[] }> = {
  // Le numéro de package.json sur GitHub : il ne change que pour une version à proposer, pas à chaque commit.
  orch: { latest: async () => { const r = await get(`https://raw.githubusercontent.com/${REPO}/main/package.json`); return r.ok ? versionIn(String((await r.json() as { version?: string }).version)) : undefined; },
    run: ['npm', 'install', '-g', `github:${REPO}`] },
  claude: { latest: () => npm('@anthropic-ai/claude-code'), run: ['claude', 'update'] },
  opencode: { latest: async () => versionIn((await get('https://github.com/anomalyco/opencode/releases/latest', { redirect: 'manual' })).headers.get('location') ?? ''), run: ['opencode', 'upgrade'] },
  // Kiro donne lui-même la réponse : la plus haute version qu'il cite.
  'kiro-cli': { latest: async () => [...(await out('kiro-cli', ['update', '--check'])).matchAll(/\d+\.\d+\.\d+/g)].map(m => m[0]).reduce<string | undefined>((a, b) => a && !newer(a, b) ? a : b, undefined), run: ['kiro-cli', 'update'] },
  agy: { latest: async () => (await (await get('https://antigravity.google/api/releases.json')).json() as any).latest?.cli?.version, run: ['agy', 'update'] },
};
/** CLI ajoutée et installée par npm : son paquet se lit dans son vrai chemin. */
function source(cli: Cli) {
  if (SOURCES[cli]) return SOURCES[cli];
  try {
    const name = /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(realpathSync(which(ADAPTERS[cli]?.command ?? cli)!))?.[1]?.replace('\\', '/');
    return name && { latest: () => npm(name), run: ['npm', 'install', '-g', `${name}@latest`] };
  } catch { return undefined; }
}

export const version = async (cli: Cli) => cli === SELF ? own() : versionIn(await out(ADAPTERS[cli]?.command ?? cli, ['--version']));

/** `force` : redemande même si la dernière recherche date de moins d'un jour. */
export async function findUpdates(clis: readonly Cli[], force = false, look = { version, latest: async (cli: Cli) => (source(cli) || undefined)?.latest() }): Promise<Update[]> {
  const saved = readJson<Record<string, { at: number; to?: string }>>(path(), {});
  const found = await Promise.all(clis.map(async (cli): Promise<Update | null> => {
    let known = saved[cli];
    if (force || !known || Date.now() - known.at > DAY) {
      const to = await look.latest(cli).catch(() => undefined);
      if (!to) return null; // pas de réponse : on redemandera
      saved[cli] = known = { at: Date.now(), to };
    }
    const from = known.to && await look.version(cli);
    return from && newer(from, known.to!) ? { cli, from, to: known.to!, run: (source(cli) || undefined)?.run ?? [] } : null;
  }));
  writeJson(path(), saved);
  return found.filter(u => u !== null);
}

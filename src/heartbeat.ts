/**
 * Battement de cœur, comme le kubelet d'un nœud Kubernetes : qui répond, et avec quels modèles ?
 * Une IA en forme est vérifiée sans tokens (connexion, liste des modèles) ; une IA en pause reçoit une vraie question.
 */
import { spawn } from 'cross-spawn';
import { ADAPTERS } from './adapters.js';
import { activePauses, lift, pause, type Config } from './config.js';
import { fetchModels, keepFree } from './models.js';
import { probe } from './runner.js';
import { online } from './resilience.js';
import type { Cli } from './types.js';

export const EVERY = 5 * 60_000;
/** Assez long pour tenir jusqu'au battement suivant, qui reposera la question. */
const SILENT = EVERY + 60_000;

export interface Beat { back: string[]; lost: string[] }
export interface Probes {
  /** Sans tokens : null si la CLI ne répond pas, sinon ses modèles (vide = liste inconnue). */
  free(cli: Cli): Promise<string[] | null>;
  real: typeof probe;
  online?(): Promise<boolean>;
}

const signedIn = () => new Promise<string[] | null>(resolve => {
  const child = spawn('claude', ['auth', 'status'], { stdio: 'ignore', timeout: 20_000 });
  child.on('error', () => resolve(null));
  child.on('close', code => resolve(code === 0 ? [] : null));
});
const listed = async (cli: Cli) => { const models = await fetchModels(cli); return models.length ? models : null; };
export const free = async (cli: Cli): Promise<string[] | null> => {
  const once = async () => cli === 'claude' ? signedIn() : ADAPTERS[cli].models ? listed(cli) : [];
  return await once() ?? once(); // un raté isolé ne met personne en pause
};

let current: Promise<Beat> | null = null, last = 0;
export const lastBeat = () => last;

/** Un seul battement à la fois : une demande lancée pendant ce temps attend le même. */
export function heartbeat(config: Config, available: Cli[], probes: Probes = { free, real: probe, online }): Promise<Beat> {
  return current ??= beat(config, available, probes).finally(() => { current = null; last = Date.now(); });
}

async function beat(config: Config, available: Cli[], { free, real, online: net }: Probes): Promise<Beat> {
  const result: Beat = { back: [], lost: [] };
  if (net && !(await net())) return result; // sans internet, aucune réponse ne dit rien sur les IA
  const lose = (key: string, until: number) => { if (!(key in activePauses())) result.lost.push(key); pause(key, until); };
  await Promise.all(available.map(async cli => {
    const mine = Object.keys(activePauses()).filter(k => k === cli || (k.startsWith(`${cli}:`) && !k.endsWith('/*')));
    const models = [...new Set(config.models[cli])];
    if (mine.includes(cli)) {
      // La CLI entière est en pause : son modèle le plus simple suffit à savoir si elle est revenue.
      if (!(await real({ cli, model: models[0]! })).ok) return;
      lift(cli);
      result.back.push(cli);
    }
    for (const key of mine.filter(k => k !== cli && models.includes(k.slice(cli.length + 1)))) {
      if ((await real({ cli, model: key.slice(cli.length + 1) })).ok) { lift(key); result.back.push(key); }
    }
    if (mine.includes(cli)) return;
    const known = await free(cli);
    if (!known) return lose(cli, Date.now() + SILENT);
    if (cli === 'opencode' && known.length) keepFree(known);
    // Un modèle retiré de l'offre ne sera plus choisi.
    if (known.length) for (const m of models) if (m !== 'default' && !known.includes(m)) lose(`${cli}:${m}`, Date.now() + SILENT);
  }));
  return result;
}

export interface Checked { cli: Cli; model: string; ok: boolean; error: string; ms: number }
/** Contrôle complet demandé par l'utilisateur : une vraie question à chaque modèle configuré. */
export async function checkAll(config: Config, available: Cli[], real: typeof probe = probe): Promise<Checked[]> {
  const all = await Promise.all(available.map(async cli => {
    const done: Checked[] = [];
    for (const model of new Set(config.models[cli])) {
      const start = Date.now(), r = await real({ cli, model });
      if (r.ok) { lift(cli); lift(`${cli}:${model}`); }
      done.push({ cli, model, ...r, ms: Date.now() - start });
    }
    return done;
  }));
  return all.flat();
}

import { spawn } from 'cross-spawn';
import { join } from 'node:path';
import { ADAPTERS } from './adapters.js';
import { HOME, readJson, writeJson } from './config.js';
import type { Cli } from './types.js';

import { providerEnv } from './providers.js';

const cache = new Map<Cli, Promise<string[]>>();
/** Demande la liste à la CLI, sans tokens ; vide si elle ne répond pas. */
export const fetchModels = (cli: Cli): Promise<string[]> => new Promise(resolve => {
  const { models, knownModels } = ADAPTERS[cli];
  if (!models) return resolve(knownModels);
  let out = '';
  const child = spawn(cli, models.args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, ...(cli === 'opencode' && { env: { ...process.env, ...providerEnv() } }) });
  child.stdout!.on('data', (d: Buffer) => { out += d; });
  child.on('error', () => resolve([]));
  child.on('close', () => resolve(models.parse(out)));
});
/** Modèles proposés par une CLI, gardés pour la session. */
export function listModels(cli: Cli): Promise<string[]> {
  let list = cache.get(cli);
  if (!list) cache.set(cli, list = fetchModels(cli));
  return list;
}
/** Modèles gratuits d'OpenCode, retenus d'une session à l'autre. */
const freePath = () => join(HOME, 'free-models.json');
export const freeModels = (): string[] => { try { return readJson<string[]>(freePath(), []); } catch { return []; } };
export const keepFree = (all: string[]): void => writeJson(freePath(), all.filter(m => /^opencode\/.*-free$/.test(m)));
/** À appeler quand une clé change : la liste d'OpenCode en dépend. */
export const clearModels = () => cache.clear();

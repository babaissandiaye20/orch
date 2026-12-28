/**
 * Commandes de l'utilisateur à des moments précis, dans ~/.config/orch/hooks.json :
 *   { "beforeApproval": ["npm run lint"], "applied": [{ "run": "npm run format", "project": "/chemin" }] }
 * Jamais lues dans le projet : un dépôt téléchargé pourrait sinon lancer ce qu'il veut.
 */
import { join, sep } from 'node:path';
import { check, type Check } from './checks.js';
import { HOME, readJson } from './config.js';

export const EVENTS = ['start', 'beforeApproval', 'waiting', 'applied', 'done'] as const;
export type HookEvent = (typeof EVENTS)[number];
type Entry = string | { run: string; project?: string };

/** Lance les commandes l'une après l'autre ; `project` est le vrai projet, `cwd` l'endroit où elles s'exécutent. */
export async function runHooks(event: HookEvent, project: string, cwd: string, signal: AbortSignal, vars: Record<string, string> = {},
  all: Partial<Record<HookEvent, Entry[]>> = readJson(join(HOME, 'hooks.json'), {})): Promise<Check[]> {
  const results: Check[] = [];
  for (const entry of Array.isArray(all[event]) ? all[event]! : []) {
    const { run, project: only } = typeof entry === 'string' ? { run: entry, project: undefined } : entry;
    if (typeof run !== 'string' || (only && project !== only && !project.startsWith(only + sep))) continue;
    if (signal.aborted) break;
    results.push(await check(run, cwd, signal, 180_000, { ORCH_EVENT: event, ORCH_PROJECT: project, ...vars }));
  }
  return results;
}

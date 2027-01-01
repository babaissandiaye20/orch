/** Providers (OpenRouter, Groq…) : leurs modèles travaillent à travers OpenCode, qui leur donne les outils. */
import { spawn } from 'cross-spawn';
import { join } from 'node:path';
import { HOME, readJson, writeJson } from './config.js';
import type { Ask, Question } from './jev.js';
import { ROLES, type Role } from './types.js';

export interface ModelInfo {
  /** Nom complet pour OpenCode : "openrouter/z-ai/glm". */
  id: string; name: string; description: string; free: boolean; input: number | null; output: number | null;
  context: number; reasoning: boolean; released: string;
}
interface Directory { at: number; providers: Record<string, { name: string; env: string[]; models: ModelInfo[] }> }
/** Rôle de chaque modèle : aptitude par type de tâche (0 à 1) et niveau de difficulté (1 à 3). */
export interface RatedModel extends ModelInfo { roles: Record<Role, number>; power: number }
type Store = Record<string, RatedModel[]>;

const DAY = 86_400_000;
const directoryPath = () => join(HOME, 'models-dev.json'), storePath = () => join(HOME, 'provider-models.json'), keysPath = () => join(HOME, 'keys.json');

// ─── Clés ───
export const savedKeys = () => readJson<Record<string, string>>(keysPath(), {});
export function saveKey(variable: string, key: string | null): void {
  const { [variable]: _, ...rest } = savedKeys();
  writeJson(keysPath(), key ? { ...rest, [variable]: key } : rest); // lisible par l'utilisateur seul (0600)
}
/** Clés transmises à OpenCode par l'environnement : un argument serait visible des autres utilisateurs. */
export const providerEnv = () => { const { TYPESAFE_API_KEY: _, ...keys } = savedKeys(); return keys; };

/** Variable qui reçoit la clé ; null si le provider demande plusieurs réglages (Azure, Bedrock…). */
export function keyVariable(env: string[]): string | null {
  return env.length && env.every(v => /KEY|TOKEN/.test(v)) ? env[0]! : null;
}

// ─── Annuaire des modèles ───
export async function directory(): Promise<Directory> {
  const cached = readJson<Directory | null>(directoryPath(), null);
  if (cached && Date.now() - cached.at < DAY) return cached;
  try {
    const response = await fetch('https://models.dev/api.json', { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`models.dev ${response.status}`);
    const raw = (await response.json()) as Record<string, any>;
    const fresh: Directory = { at: Date.now(), providers: Object.fromEntries(Object.entries(raw).map(([id, p]) => [id, {
      name: p.name ?? id, env: p.env ?? [],
      // Sans outils, un modèle ne peut ni lire ni modifier les fichiers.
      models: Object.values<any>(p.models ?? {}).filter(m => m.tool_call).map(m => ({
        id: `${id}/${m.id}`, name: m.name ?? m.id, description: String(m.description ?? '').slice(0, 200),
        free: m.cost?.input === 0 && m.cost?.output === 0, input: m.cost?.input ?? null, output: m.cost?.output ?? null,
        context: m.limit?.context ?? 0, reasoning: Boolean(m.reasoning), released: m.release_date ?? '',
      })),
    }])) };
    writeJson(directoryPath(), fresh);
    return fresh;
  } catch (e) {
    if (cached) return cached;
    throw e;
  }
}

function opencode(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let out = '';
    const child = spawn('opencode', args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 40_000, env: { ...process.env, ...providerEnv() } });
    child.stdout!.on('data', (d: Buffer) => { out += d; });
    child.on('error', reject);
    child.on('close', () => resolve(out));
  });
}
/** Providers déjà connectés dans OpenCode, ou dont la clé est enregistrée ici. */
export async function connectedProviders(): Promise<string[]> {
  const [out, dir] = await Promise.all([opencode(['auth', 'list', '--format', 'json']), directory()]);
  let ids: string[] = [];
  try { ids = (JSON.parse(out) as { id: string }[]).map(p => p.id); } catch { /* format inattendu : il reste les clés d'orch */ }
  const keys = Object.keys(savedKeys());
  const own = Object.entries(dir.providers).filter(([, p]) => p.env.some(v => keys.includes(v))).map(([id]) => id);
  return [...new Set([...own, ...ids])].filter(id => dir.providers[id]?.models.length);
}
/** Modèles que ce compte peut réellement appeler. --standalone : le service de fond ne verrait pas une clé ajoutée après son démarrage. */
export async function usableModels(provider: string): Promise<ModelInfo[]> {
  const [out, dir] = await Promise.all([opencode(['models', '--standalone']), directory()]);
  const present = new Set(out.split('\n').map(l => l.trim())), all = dir.providers[provider]?.models ?? [];
  // Liste entièrement vide = OpenCode n'a pas répondu (ordinateur surchargé), pas « aucun modèle » : on garde l'annuaire.
  return [...present].some(l => l.includes('/')) ? all.filter(m => present.has(m.id)) : all;
}

// ─── Rôles ───
const POWER = ['Small or fast model: fine for trivial edits', 'Solid model: ordinary coding tasks', 'Frontier model: hard debugging, architecture, security'];

/** Fiche models.dev en cache (sans réseau) : sert à estimer les modèles des CLI. */
export function cachedModels(): ModelInfo[] {
  const dir = readJson<Directory | null>(directoryPath(), null);
  return dir ? Object.values(dir.providers).flatMap(p => p.models) : [];
}

/** Puissance (1 à 3) et aptitudes estimées d'après le nom et la fiche, sans Jev. */
export function estimate(m: ModelInfo): RatedModel {
  const roles = Object.keys(ROLES) as Role[];
  const text = `${m.id} ${m.name}`.toLowerCase();
  const small = /(^|[-_/ .])mini(\b|-)|nano|lite|flash|lightning|small|tiny|haiku|instant|-low\b|\b[1-9](\.\d)?b\b/.test(text), coder = /cod(e|er|ex|ing)|dev/.test(`${text} ${m.description.toLowerCase()}`);
  const frontier = /opus|fable|xhigh|ultra|\bpro\b|-max\b/.test(text) && !small;
  // « -high » d'un modèle à niveaux (agy) : fort sans être le plus fort. Gratuit ne veut pas dire puissant : seul le prix payant compte comme indice.
  const high = /-high\b/.test(text) && !small;
  const power = frontier ? 3 : small ? 1.4 : high || (m.reasoning && m.context >= 200_000 && (m.output ?? 0) >= 8) ? 2.6 : 2;
  const fit = (r: Role) => r === 'quick' ? (small ? 0.8 : 0.6) : coder && (r === 'logic' || r === 'review') ? 0.75 : small ? 0.45 : 0.6;
  return { ...m, power, roles: Object.fromEntries(roles.map(r => [r, fit(r)])) as Record<Role, number> };
}

export async function rate(models: ModelInfo[], ask: Ask | null): Promise<RatedModel[]> {
  const roles = Object.keys(ROLES) as Role[];
  if (!ask) return models.map(estimate); // sans Jev : estimé d'après la fiche, puis corrigé par les résultats réels
  const result: RatedModel[] = [], batches: ModelInfo[][] = [];
  for (let i = 0; i < models.length; i += 12) batches.push(models.slice(i, i + 12));
  const worker = async () => {
    for (let batch = batches.shift(); batch; batch = batches.shift()) {
      const card = (m: ModelInfo) => `${m.name} (${m.id}). ${m.description} Context ${m.context}, reasoning: ${m.reasoning}, released ${m.released}.`;
      const answers = await ask('Models available to a coding agent.', Object.fromEntries(batch.flatMap((m, i): [string, Question][] => [
        [`p${i}`, { type: 'score', instructions: `How capable is this model at software work? ${card(m)}`, criteria: POWER }],
        ...roles.map((r): [string, Question] => [`${r}${i}`, { type: 'noul', instructions: `Is this model a good choice for this work: ${ROLES[r]}? Model: ${card(m)}` }]),
      ])));
      batch.forEach((m, i) => result.push({ ...m, power: 1 + (answers[`p${i}`]?.score ?? 1),
        roles: Object.fromEntries(roles.map(r => [r, answers[`${r}${i}`]?.noul ?? 0])) as Record<Role, number> }));
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  return result;
}

export const allowed = (models: ModelInfo[], paid: boolean, maxPrice: number) =>
  models.filter(m => m.free || (paid && m.output !== null && m.output <= maxPrice));

/** Charge les modèles du provider et donne un rôle à ceux qui n'en ont pas encore. */
export async function refreshProvider(provider: string, ask: Ask | null): Promise<RatedModel[]> {
  const models = await usableModels(provider);
  const known = new Map((readJson<Store>(storePath(), {})[provider] ?? []).map(m => [m.id, m]));
  const isNew = (m: ModelInfo) => known.get(m.id)?.description !== m.description;
  const rated = [...models.filter(m => !isNew(m)).map(m => ({ ...known.get(m.id)!, ...m })), ...await rate(models.filter(isNew), ask)];
  writeJson(storePath(), { ...readJson<Store>(storePath(), {}), [provider]: rated });
  return rated;
}
export const providerModels = (): Store => readJson<Store>(storePath(), {});

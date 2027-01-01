/**
 * Notes de départ des modèles : data/scores.json, refait chaque nuit sur GitHub (Arena + nos statistiques partagées).
 * Téléchargé au lancement s'il a plus de 24 h ; sinon la copie locale ; sans copie, l'estimation par le nom reste.
 * Vos propres essais passent ensuite devant (journal.success).
 */
import { join } from 'node:path';
import { HOME, readJson, writeJson } from './config.js';
import type { Role } from './types.js';

export interface ModelScore { power: number; roles: Partial<Record<Role, number>>; source: 'arena' | 'orch'; runs?: number;
  /** Tokens médians (entrée + sortie) pour réussir chaque type de tâche, mesurés par les utilisateurs d'orch. */
  tokens?: Partial<Record<Role, number>>;
  /** Nombre de tableaux Arena qui mesurent ce modèle : plus il y en a, plus la note est sûre. */
  signals?: number;
  /** Médianes par tâche d'agent, mesurées par Agent Arena sur de vraies sessions : tokens écrits, coût en dollars. */
  perTask?: { outputTokens: number; cost?: number } }
export interface Scores {
  generated: string;
  sources: { name: string; url?: string; license?: string; published?: string | null; models?: number }[];
  aliases: Record<string, string | null>;
  models: Record<string, ModelScore>;
}

export const SCORES_URL = process.env.ORCH_SCORES_URL ?? 'https://raw.githubusercontent.com/babaissandiaye20/orch/main/data/scores.json';
const DAY = 86_400_000, file = () => join(HOME, 'scores.json');

/** Même règle que scripts/build_scores.py : « Claude Sonnet 5.6 » et « claude-sonnet-5.6 » donnent « claude-sonnet-5-6 ». */
export const norm = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

let loaded: Scores | null | undefined;
/** Copie locale, lue une fois. */
export function scores(): Scores | null {
  if (loaded === undefined) loaded = readJson<Scores | null>(file(), null);
  return loaded;
}
/** Pour les tests. */
export function useScores(s: Scores | null): void { loaded = s; }

/** Âge des notes en jours, ou null sans copie. Au-delà de 7, /status le signale. */
export function scoresAge(s = scores()): number | null {
  const at = s && Date.parse(s.generated);
  return at ? Math.floor((Date.now() - at) / DAY) : null;
}

/** Télécharge les notes si la copie a plus de 24 h. Sans réseau, on garde ce qu'on a : jamais d'erreur au lancement. */
export async function refreshScores(force = false): Promise<boolean> {
  const current = scores(), age = current ? Date.now() - Date.parse(current.generated) : Infinity;
  if (!force && age < DAY) return false;
  try {
    const response = await fetch(SCORES_URL, { signal: AbortSignal.timeout(15_000), redirect: 'error' });
    if (!response.ok) return false;
    const fresh = await response.json() as Scores;
    if (valid(fresh)) dropBadTokens(fresh);
    if (!valid(fresh) || (current && Date.parse(fresh.generated) <= Date.parse(current.generated))) return false;
    writeJson(file(), fresh);
    loaded = fresh;
    return true;
  } catch { return false; }
}

/** Forme minimale, et des nombres raisonnables : un fichier abîmé ne doit rien casser. */
function valid(s: any): s is Scores {
  if (!s || typeof s.generated !== 'string' || Number.isNaN(Date.parse(s.generated)) || typeof s.models !== 'object' || typeof s.aliases !== 'object') return false;
  return Object.values<any>(s.models).every(m => typeof m?.power === 'number' && m.power >= 1 && m.power <= 3 && typeof m.roles === 'object'
    && Object.values<any>(m.roles).every(r => typeof r === 'number' && r >= 0 && r <= 1));
}

/** Tokens facultatifs : une valeur aberrante est retirée, sans rejeter tout le fichier (et donc la mise à jour). */
function dropBadTokens(s: Scores): void {
  for (const m of Object.values(s.models)) {
    if (m.tokens === undefined) continue;
    if (typeof m.tokens !== 'object' || m.tokens === null) { delete m.tokens; continue; }
    for (const [r, v] of Object.entries(m.tokens)) if (!(Number.isInteger(v) && v! >= 100 && v! < 1e9)) delete m.tokens[r as Role];
  }
  for (const m of Object.values(s.models)) {
    const p = m.perTask as any;
    if (p !== undefined && !(p && Number.isInteger(p.outputTokens) && p.outputTokens >= 100 && p.outputTokens < 1e9
      && (p.cost === undefined || (typeof p.cost === 'number' && p.cost >= 0 && p.cost < 1e4)))) delete m.perTask;
    if (m.signals !== undefined && !(Number.isInteger(m.signals) && m.signals >= 0 && m.signals < 100)) delete m.signals;
  }
}

/** Note d'un modèle : son nom dans la table des alias, sinon son nom complet, sinon sans le réglage final (-high, -max…). */
export function scoreFor(model: string, s = scores()): ModelScore | null {
  if (!s) return null;
  const short = model.replace(/^.*\//, '');
  const key = norm(short);
  // « :free » est le même modèle que la version payante ; « -latest » change de modèle avec le temps : seul un alias peut dire lequel.
  const plain = key.replace(/-(free|preview)$/, '');
  for (const name of [short, short.replace(/:free$/, ''), plain]) if (name in s.aliases) { const to = s.aliases[name]; return to ? s.models[to] ?? null : null; }
  if (/-latest$/.test(key)) return null;
  // Arena ne classe souvent qu'un réglage (« xhigh ») : -high ou -medium prennent la note du modèle ; -low reste estimé.
  // NVIDIA répète sa marque dans les noms d'Arena, Mistral met « zai- » devant les modèles de Z.ai qu'il héberge.
  return s.models[key] ?? s.models[plain] ?? s.models[`nvidia-${plain}`] ?? s.models[plain.replace(/^zai-/, '')] ?? (/-(xhigh|high|medium|max)$/.test(plain) ? s.models[plain.replace(/-(xhigh|high|medium|max)$/, '')] ?? null : null);
}

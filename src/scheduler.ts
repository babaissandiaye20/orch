/**
 * Ordonnanceur, sur le modèle de kube-scheduler : filtrer les nœuds capables, noter ceux qui restent, prendre le meilleur.
 * Nœud = une CLI avec un modèle. Tâche = un pod. Pause après un quota ou une panne = un taint qui expire.
 */
import { isPaused, type Config } from './config.js';
import { allowed, cachedModels, estimate, type ModelInfo, type RatedModel } from './providers.js';
import type { Cli, Level, Role, Route, Skill } from './types.js';
import { rate, type Rated } from './journal.js';
import { scoreFor, type ModelScore } from './scores.js';

export interface Choice { cli?: Cli; model?: string }
export interface Node extends Route {
  /** Niveaux de difficulté que ce modèle couvre. */
  levels: Level[];
  /** Aptitude par type de tâche, de 0 à 1. */
  fit: Record<Role, number>;
  /** $ par million de tokens en sortie ; 0 = gratuit ou compris dans l'abonnement. */
  price: number;
  /** Choisi par l'utilisateur pour passer avant les autres. */
  priority: boolean;
  /** Puissance estimée du modèle, de 1 (petit) à 3 (le plus fort). */
  power?: number;
}
export interface Task { role: Role; level: Level; skills: Skill[] }
export interface State {
  available: Cli[];
  pauses: Record<string, number>;
  /** Agents déjà au travail, par CLI. */
  running: Map<string, number>;
  /** Réussite observée par nœud pour ce type de tâche (0 à 1), et sur combien d'essais. Un nombre seul = taux sans compte. */
  success: Map<string, Rated | number>;
  /** Réussite de chaque « nœud|skill » : ce qu'un skill apporte vraiment à une CLI. */
  skills?: Map<string, Rated>;
  /** Tokens médians pour réussir ce type de tâche, par nœud. */
  tokens?: Map<string, { median: number; runs: number }>;
  /** Part du travail des dernières 24 h faite par chaque CLI, de 0 à 1. */
  used?: Map<string, number>;
}
export interface Ranked { node: Node; score: number; details: Record<string, number> }

export const key = (r: Route) => `${r.cli}:${r.model}`;

/** Fiche d'un modèle de CLI : celle de models.dev si son nom y figure, sinon son seul nom. */
/** Noms courts acceptés par la CLI de Claude : on lit la fiche du modèle qu'ils désignent. */
const ALIASES: Record<string, string> = { haiku: 'claude-haiku-5-5', sonnet: 'claude-sonnet-5-6', opus: 'claude-opus-5-6', fable: 'claude-fable-5-2' };
export function card(model: string, known: ModelInfo[] = cachedModels()): ModelInfo {
  const short = model.toLowerCase().replace(/^.*\//, ''), name = ALIASES[short] ?? short;
  return known.find(m => m.id.toLowerCase().endsWith(`/${name}`))
    ?? { id: model, name: model, description: '', free: false, input: null, output: null, context: 0, reasoning: false, released: '' };
}
/** Niveau qu'un modèle peut vraiment tenir d'après sa puissance. */
export const reach = (power: number): Level => power >= 2.5 ? 3 : power >= 1.8 ? 2 : 1;
/** L'aptitude d'une CLI (son rang choisi par l'utilisateur) corrigée par la puissance du modèle. */
const scaled = (fit: Record<Role, number>, power: number, score?: ModelScore | null) =>
  Object.fromEntries(Object.entries(fit).map(([r, f]) => {
    const mine = Math.min(1, f * (0.55 + 0.15 * power)), bench = score?.roles[r as Role];
    // Classement mesuré pour ce type de tâche (Arena ou nos données) : moitié votre ordre, moitié la mesure.
    return [r, bench === undefined ? mine : (mine + bench) / 2];
  })) as Record<Role, number>;
/** Puissance d'un modèle : mesurée (scores.json) si on la connaît, sinon estimée d'après son nom et sa fiche. */
export const powerOf = (model: string, known: ModelInfo[] = cachedModels()) => scoreFor(model)?.power ?? estimate(card(model, known)).power;

/** Inventaire du cluster : les modèles des CLI, puis ceux des providers activés. */
export function nodes(config: Config, store: Record<string, RatedModel[]>, free: string[] = [], known: ModelInfo[] = cachedModels()): Node[] {
  const found = new Map<string, Node>();
  for (const cli of config.enabled) {
    const rankFit = Object.fromEntries(Object.entries(config.order).map(([role, order]) => {
      const rank = order.indexOf(cli);
      return [role, rank < 0 ? 0 : Math.max(0.35, 1 - rank * 0.15)];
    })) as Record<Role, number>;
    config.models[cli].forEach((model, i) => {
      // « default » : la CLI choisit elle-même, on garde la case donnée par l'utilisateur.
      const power = model === 'default' ? 2 : powerOf(model, known), score = model === 'default' ? null : scoreFor(model);
      const slot = (i + 1) as Level, level = model === 'default' ? slot : Math.min(slot, reach(power)) as Level;
      const node = found.get(key({ cli, model })) ?? { cli, model, levels: [], fit: scaled(rankFit, power, score), price: 0, priority: false, power };
      if (!node.levels.includes(level)) node.levels.push(level);
      found.set(key(node), node);
    });
  }
  // Modèles gratuits d'OpenCode découverts par le battement de cœur : quand le quota de l'un est vide, un autre prend la suite.
  const base = config.enabled.includes('opencode') ? found.get(key({ cli: 'opencode', model: config.models.opencode[0]! })) : undefined;
  for (const model of base ? free : []) {
    const power = powerOf(model, known);
    const node: Node = { cli: 'opencode', model, levels: [Math.min(2, reach(power)) as Level], price: 0, priority: false, power,
      fit: Object.fromEntries(Object.entries(base!.fit).map(([r, f]) => [r, f * 0.9])) as Record<Role, number> };
    if (!found.has(key(node))) found.set(key(node), node);
  }
  for (const [id, { paid, first }] of Object.entries(config.providers)) {
    for (const m of allowed(store[id] ?? [], paid, config.maxPrice) as RatedModel[]) {
      // La mesure passe devant l'estimation ; type de tâche non mesuré : l'estimation reste.
      const score = scoreFor(m.id), power = score?.power ?? m.power;
      const fit = Object.fromEntries(Object.entries(m.roles).map(([r, f]) => [r, score?.roles[r as Role] ?? f])) as Record<Role, number>;
      const node: Node = { cli: 'opencode', model: m.id, levels: [reach(power)], fit, price: m.output ?? 0, priority: first, power };
      if (!found.has(key(node))) found.set(key(node), node);
    }
  }
  return [...found.values()];
}

/** Pour un projet confidentiel, un modèle d'OpenCode n'est permis que s'il a un prix connu et positif : gratuit, inconnu ou « default »
 *  sont refusés (leurs fournisseurs peuvent garder les prompts pour s'entraîner). Refus par défaut. */
export function freeNode(n: Route & { price?: number }, free: string[] = [], known: ModelInfo[] = cachedModels()): boolean {
  if (n.cli !== 'opencode') return false;
  if (free.includes(n.model) || /(-|\b)free\b|big-pickle/i.test(n.model) || n.model === 'default') return true;
  if ((n.price ?? 0) > 0) return false;
  // Nom complet exact seulement : un modèle gratuit ne doit pas hériter du prix d'un payant qui a le même nom court.
  const info = known.find(m => m.id.toLowerCase() === n.model.toLowerCase());
  return !info || info.free || !((info.output ?? 0) > 0);
}

/** Filtres : un seul refus suffit à écarter le nœud. */
const FILTERS: Record<string, (n: Node, t: Task, s: State) => boolean> = {
  installed: (n, _t, s) => s.available.includes(n.cli),
  taint: (n, _t, s) => !isPaused(n, s.pauses),
  capable: (n, t) => n.fit[t.role] >= 0.25,
};

/** Notes de 0 à 1, puis multipliées par leur poids. */
const SCORES: Record<string, { weight: number; score(n: Node, t: Task, s: State): number }> = {
  // Trop faible coûte plus cher que trop puissant : il faudra recommencer.
  level: { weight: 40, score: (n, t) => Math.max(0, 1 - Math.min(...n.levels.map(l => l >= t.level ? (l - t.level) * 0.5 : (t.level - l) * 0.6))) },
  fit: { weight: 30, score: (n, t) => n.fit[t.role] },
  // Sans essai, un modèle part de 70 % (journal.rate) : ni parfait ni condamné ; avec peu d'essais, il reste près de ce point de départ.
  success: { weight: 30, score: (n, _t, s) => { const r = s.success.get(key(n)); return r === undefined ? rate(0, 0) : typeof r === 'number' ? r : r.rate; } },
  // Exploration : un peu de place pour un modèle peu essayé, sinon il n'aurait jamais de données. Disparaît après une dizaine d'essais.
  explore: { weight: 6, score: (n, _t, s) => { const r = s.success.get(key(n)); return 1 / (1 + (typeof r === 'object' ? r.runs : r === undefined ? 0 : 10)); } },
  // Répartit les agents simultanés entre les CLI : un quota s'épuise moins vite.
  // Assez lourd pour que le 2e agent aille à une autre CLI, pas assez pour choisir un modèle trop faible.
  load: { weight: 25, score: (n, _t, s) => 1 / (1 + (s.running.get(n.cli) ?? 0)) },
  // Fait tourner les IA : celle qui a le plus travaillé laisse la place. Peu d'effet sur une tâche difficile, où la qualité passe avant.
  share: { weight: 40, score: (n, t, s) => 1 - (s.used?.get(n.cli) ?? 0) * (t.level === 3 ? 0.25 : 1) },
  // Par skill : la réussite apprise de ce modèle avec ce skill (à partir de 3 essais), sinon 1 s'il est natif à la CLI, 0,8 sinon.
  skills: { weight: 15, score: (n, t, s) => !t.skills.length ? 1 : t.skills.reduce((sum, k) => {
    const learned = s.skills?.get(`${key(n)}|${k.name}`);
    return sum + (learned && learned.runs >= 3 ? learned.rate : k.clis?.includes(n.cli) ? 1 : 0.8);
  }, 0) / t.skills.length },
  price: { weight: 10, score: n => 1 / (1 + n.price / 5) },
  // Efficacité : à travail réussi égal, moins de tokens (entrée + sortie). Le plus sobre vaut 1, deux fois plus gourmand 0,5.
  // Sans 3 essais réussis mesurés, 0,7 : ni récompensé ni puni avant d'avoir des données.
  tokens: { weight: 15, score: (n, _t, s) => {
    const mine = s.tokens?.get(key(n));
    if (!mine || mine.runs < 3) return 0.7;
    const best = Math.min(...[...s.tokens!.values()].filter(x => x.runs >= 3).map(x => x.median));
    return Math.max(0.1, Math.min(1, best / mine.median));
  } },
};

/** Compétence pour la tâche : niveau et aptitude, sans ce qui ne dit rien de la qualité. */
const COMPETENCE = ['level', 'fit'] as const;
/** Part de la compétence du meilleur qu'il faut atteindre pour entrer dans la rotation, selon la difficulté.
 *  Facile : presque toutes les IA se partagent le travail (modèles gratuits d'OpenCode, agy…). Difficile : seuls les plus forts. */
const CLOSE: Record<Level, number> = { 1: 0.6, 2: 0.8, 3: 0.95 };

/** Du meilleur nœud au moins bon. Les suivants servent de secours si le premier échoue. */
export function schedule(all: Node[], task: Task, state: State): Ranked[] {
  const rated = all.filter(n => Object.values(FILTERS).every(ok => ok(n, task, state))).map(node => {
    const details = Object.fromEntries(Object.entries(SCORES).map(([name, { weight, score }]) => [name, Math.round(weight * score(node, task, state) * 10) / 10]));
    return { node, details, competence: COMPETENCE.reduce((a, k) => a + (details[k] ?? 0), 0) };
  });
  const best = Math.max(0, ...rated.map(r => r.competence));
  return rated.map(({ node, details, competence }) => {
    if (competence < best * CLOSE[task.level]) details.share = 0;
    return { node, details, score: Math.round(Object.values(details).reduce((a, b) => a + b, 0) * 10) / 10 };
  }).sort((a, b) => Number(b.node.priority) - Number(a.node.priority) || b.score - a.score);
}

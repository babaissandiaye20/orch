export const ROLES = {
  architecture: 'Software architecture, project structure, technology or database choice, large refactoring, diagrams',
  logic: 'Backend code, algorithms, business rules, APIs, tests, or finding why something crashes',
  design: 'Visual work: UI, landing page, styling, animation, 3D, colors, layout',
  quick: 'Small mechanical task: rename, short doc, README, commit, config, simple factual question',
  review: 'Read-only check of existing code or a delivery: code review, audit, verification',
  research: 'Gathering information: watch, comparison, documentation lookup, market study',
} as const;
export type Role = keyof typeof ROLES;

export const CLIS = ['claude', 'opencode', 'kiro-cli', 'agy'] as const;
/** Liste ouverte : les CLI ajoutées par une fiche (clis.ts) prennent aussi ce type, une fois vérifiées. */
export type Cli = (typeof CLIS)[number];

/** 1 simple, 2 moyenne, 3 difficile. */
export type Level = 1 | 2 | 3;

export interface Route { cli: Cli; model: string }

/** Tokens lus (dont repris du cache) et écrits. */
export interface Spent { input: number; cached: number; output: number; credits: number }

/** Vocabulaire commun : chaque adaptateur y traduit le flux JSON de sa CLI. */
export type AgentEvent =
  | { type: 'activity'; text: string }
  | { type: 'text'; text: string }
  | { type: 'final'; text: string }
  /** S'ajoute aux précédents. Kiro ne donne que des crédits. */
  | { type: 'usage'; spent: Spent }
  | { type: 'error'; text: string; limitUntil?: number };

export interface Decision { role: Role; level: Level; skills: Skill[]; parallel: boolean; source: 'jev' | 'ai' | 'local' }

export interface Skill { name: string; description: string; path: string; /** CLI qui voient ce skill d'elles-mêmes. */ clis?: Cli[] }

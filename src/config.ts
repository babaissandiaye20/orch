import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import type { Language } from './i18n.js';
import type { Cli, Level, Role, Route } from './types.js';

export const HOME = process.env.ORCH_HOME ?? join(homedir(), '.config', 'orch');

export interface Config {
  /** CLI utilisables ; les autres ne sont jamais lancées. */
  enabled: Cli[];
  /** Par rôle, de la plus pertinente à la moins pertinente. */
  order: Record<Role, Cli[]>;
  /** Par CLI : modèle pour une tâche simple, moyenne, difficile. */
  models: Record<Cli, [string, string, string]>;
  /** Skills toujours chargés pour un rôle. */
  requiredSkills: Partial<Record<Role, string[]>>;
  /** Dossiers de skills en plus de ceux des CLI. */
  skillDirs: string[];
  language: Language;
  /** Sans Jev : « ai » demande à l'IA la moins chère de l'utilisateur, « local » n'attend personne. */
  understanding: 'ai' | 'local';
  /** Providers utilisés à travers OpenCode. Absent = désactivé. */
  providers: Record<string, { paid: boolean; first: boolean }>;
  /** Prix de sortie maximum d'un modèle payant, en $ par million de tokens. */
  maxPrice: number;
  maxParallel: number;
  timeoutMinutes: number;
  /** CLI que l'utilisateur ne veut pas : elles ne sont plus proposées. */
  declined: Cli[];
  /** Fournisseurs (et conseils) déjà proposés au démarrage : la question n'est posée qu'une fois. */
  asked: string[];
  /** Regarder les pages modifiées dans Chromium. */
  browser: boolean;
  /** Serveurs MCP de Claude Code partagés avec les autres IA. */
  mcp: string[];
  /** Fichier audio joué quand un agent attend ta réponse (sinon le bip du terminal). */
  sound?: string;
}

export const DEFAULTS: Config = {
  enabled: ['claude', 'opencode', 'kiro-cli', 'agy'],
  order: {
    architecture: ['claude', 'agy', 'kiro-cli', 'opencode'],
    logic: ['claude', 'kiro-cli', 'agy', 'opencode'],
    design: ['claude', 'agy', 'kiro-cli', 'opencode'],
    quick: ['claude', 'kiro-cli', 'opencode', 'agy'],
    review: ['claude', 'kiro-cli', 'agy', 'opencode'],
    research: ['claude', 'agy', 'kiro-cli', 'opencode'],
  },
  models: {
    claude: ['haiku', 'sonnet', 'opus'],
    opencode: ['opencode/flint-v1.1-free', 'opencode/deepseek-v4.1-flash-free', 'opencode/deepseek-v4.1-flash-free'],
    'kiro-cli': ['qwen3-coder-next', 'claude-sonnet-4.5', 'claude-sonnet-4.5'],
    agy: ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-high', 'gemini-helium-xhigh'],
  },
  requiredSkills: {},
  skillDirs: [],
  language: 'en',
  understanding: 'ai',
  providers: {},
  maxPrice: 15,
  maxParallel: 4,
  timeoutMinutes: 30,
  declined: [], asked: [],
  browser: true,
  mcp: [],
};

export const configPath = () => join(HOME, 'config.json');
export const hasConfig = () => existsSync(configPath());

export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (e) {
    throw new Error(`Unreadable file: ${path} (${(e as Error).message})`);
  }
}

/** Écrit puis renomme : une coupure ne laisse jamais un fichier à moitié écrit. */
export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

export function loadConfig(): Config {
  const saved = readJson<Partial<Config>>(configPath(), {});
  return {
    ...DEFAULTS, ...saved,
    order: { ...DEFAULTS.order, ...saved.order },
    models: { ...DEFAULTS.models, ...saved.models },
  };
}
export const saveConfig = (config: Config) => writeJson(configPath(), config);

/** Projets confidentiels, dans leur propre fichier relu à chaque fois : un autre enregistrement de la configuration ne peut pas les effacer. */
const privatePath = () => join(HOME, 'private.json');
const realOrSame = (dir: string) => { try { return realpathSync.native(dir); } catch { return dir; } };
const privateList = () => { const l = readJson<unknown>(privatePath(), []); return Array.isArray(l) ? l.filter((p): p is string => typeof p === 'string') : []; };
/** Un projet confidentiel l'est aussi pour ses sous-dossiers. */
export function isPrivate(config: Config, dir: string): boolean {
  const here = realOrSame(dir);
  // Avec l'ancienne liste de config.json (versions précédentes), pour ne perdre aucun projet confidentiel.
  return [...privateList(), ...legacyPrivate(config)].some(p => here === p || here.startsWith(p.endsWith(sep) ? p : p + sep));
}
/** Bascule le projet confidentiel (lecture, changement, écriture du fichier) ; renvoie le nouvel état. */
export function togglePrivate(config: Config, dir: string): boolean {
  const old = legacyPrivate(config), here = realOrSame(dir), list = [...new Set([...privateList(), ...old])], on = !list.includes(here);
  writeJson(privatePath(), on ? [...list, here] : list.filter(p => p !== here));
  if (old.length) { delete (config as { private?: unknown }).private; saveConfig(config); } // migré dans private.json
  return on;
}
const legacyPrivate = (config: Config) => { const l = (config as { private?: unknown }).private; return Array.isArray(l) ? l.filter((p): p is string => typeof p === 'string') : []; };

/** Nœuds en pause (quota, clé refusée…). Clé : "cli", "cli:modèle" ou "opencode:provider/*". */
const pausesPath = () => join(HOME, 'pauses.json');
export function activePauses(now = Date.now()): Record<string, number> {
  const all = readJson<Record<string, number>>(pausesPath(), {});
  return Object.fromEntries(Object.entries(all).filter(([, until]) => until > now));
}
export function pause(key: string, until: number): void {
  writeJson(pausesPath(), { ...activePauses(), [key]: until });
}
/** Lève les pauses d'un provider dont la clé vient de changer. */
export function unpause(prefix: string): void {
  writeJson(pausesPath(), Object.fromEntries(Object.entries(activePauses()).filter(([k]) => !k.startsWith(prefix))));
}
/** Lève une pause précise : cette IA vient de répondre. */
export function lift(key: string): void {
  const { [key]: was, ...rest } = activePauses();
  if (was !== undefined) writeJson(pausesPath(), rest);
}
export const isPaused = (route: Route, pauses: Record<string, number>) =>
  route.cli in pauses || `${route.cli}:${route.model}` in pauses || `${route.cli}:${route.model.split('/')[0]}/*` in pauses;

export const modelFor = (config: Config, cli: Cli, level: Level) => config.models[cli][level - 1]!;

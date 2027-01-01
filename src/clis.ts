/**
 * CLI ajoutables. Une CLI = une fiche : comment la lancer, comment la mettre en lecture seule. Aucun code à écrire.
 * Fiches fournies ci-dessous ; l'utilisateur ajoute ou remplace les siennes dans ~/.config/orch/clis.json.
 */
import { join } from 'node:path';
import { ADAPTERS, type Adapter } from './adapters.js';
import { HOME, readJson, saveConfig, type Config } from './config.js';
import { installed, probe } from './runner.js';
import { CLIS, ROLES, type Cli, type Role } from './types.js';

export interface Sheet {
  command?: string;
  /** Arguments communs ; « {prompt} » si la consigne n'est pas lue sur l'entrée standard. */
  args: string[];
  model?: string[];
  write?: string[];
  /** Absent = cette CLI ne sait pas se limiter à la lecture : elle ne relira ni ne planifiera rien. */
  readonly?: string[];
  auto?: string[];
  login?: string;
  install?: string;
}

/** Fiches des CLI. Un drapeau qui approuve tout (yolo, force) va dans `auto`, jamais dans `write`. */
const SHEETS: Record<string, Sheet> = {
  codex: { args: ['exec', '--skip-git-repo-check'], write: ['-s', 'workspace-write', '-'], readonly: ['-s', 'read-only', '-'], model: ['-m', '{model}'], login: 'codex login', install: 'npm install -g @openai/codex' },
  gemini: { args: ['--skip-trust', '-o', 'text', '-p', 'Do the task given above.'], write: ['--approval-mode', 'auto_edit'], auto: ['--approval-mode', 'yolo'], readonly: ['--approval-mode', 'plan'], model: ['-m', '{model}'], login: 'gemini' },
  qwen: { args: ['-p', 'Do the task given above.'], write: ['--approval-mode', 'auto-edit'], auto: ['--approval-mode', 'yolo'], readonly: ['--approval-mode', 'plan'], model: ['-m', '{model}'], login: 'qwen' },
  kimi: { args: ['-p', '--stdin', '--output-format', 'text'], write: [], auto: ['--yolo'], readonly: ['--plan'], model: ['-m', '{model}'], login: 'kimi login' },
  mimo: { args: ['run'], readonly: ['--agent', 'plan'], model: ['-m', '{model}'], login: 'mimo auth login' },
  'cursor-agent': { args: ['-p', '--output-format', 'text', '{prompt}'], write: [], auto: ['--force'], model: ['--model', '{model}'], login: 'cursor-agent login' },
  pi: { args: ['-p', '--no-session'], readonly: ['--tools', 'read,grep,find,ls'], model: ['--model', '{model}'], login: 'pi' },
  // L'agent de code de Mistral. La commande « mistral » est autre chose : un outil pour publier des applications.
  // Sans --trust : un projet inconnu ne doit pas pouvoir charger ses propres réglages.
  vibe: { args: ['-p'], write: ['--approval-policy', 'accept-edits'], auto: ['--auto-approve'], readonly: ['--enabled-tools', 'read_file'], model: ['--model', '{model}'], login: 'vibe --setup', install: 'curl -LsSf https://mistral.ai/vibe/install.sh | bash' },
  goose: { args: ['run', '--no-session', '-q', '-i', '-'], model: ['--model', '{model}'], login: 'goose configure' },
};

export function adapterFrom(sheet: Sheet): Adapter {
  const inline = sheet.args.includes('{prompt}');
  return {
    text: true, stdin: !inline, ...(sheet.command && { command: sheet.command }), ...(!sheet.readonly && { alwaysWrites: true }),
    args: (model, { readonly, auto }, prompt) => {
      const fill = (list: string[] = []) => list.map(a => a.replace('{model}', () => model).replace('{prompt}', () => prompt));
      // Les options passent avant la consigne : certaines CLI prennent tout ce qui la suit pour du texte.
      const extra = [...fill(readonly ? sheet.readonly : auto ? sheet.auto ?? sheet.write : sheet.write), ...(model === 'default' ? [] : fill(sheet.model))];
      const at = inline ? sheet.args.indexOf('{prompt}') : sheet.args.length, dash = extra.indexOf('-');
      if (dash >= 0) extra.push(...extra.splice(dash, 1));
      return [...fill(sheet.args.slice(0, at)), ...extra, ...fill(sheet.args.slice(at))];
    },
    parse: () => [], knownModels: ['default'],
    install: { unix: sheet.install ?? '', windows: sheet.install ?? '' }, login: sheet.login ?? '',
  };
}

const valid = (s: any): s is Sheet => Array.isArray(s?.args) && [s.args, s.model, s.write, s.readonly, s.auto].every(l => l === undefined || (Array.isArray(l) && l.every((a: unknown) => typeof a === 'string')));
/** À appeler au démarrage. Rend les fiches refusées. */
export function registerClis(own: Record<string, unknown> = readJson(join(HOME, 'clis.json'), {})): string[] {
  const bad: string[] = [];
  for (const [name, sheet] of Object.entries({ ...SHEETS, ...own })) {
    if ((CLIS as readonly string[]).includes(name)) continue; // les quatre d'origine ont leur propre adaptateur
    if (/^[\w.-]+$/.test(name) && valid(sheet)) ADAPTERS[name as Cli] = adapterFrom(sheet); else bad.push(name);
  }
  return bad;
}
export const knownClis = () => Object.keys(ADAPTERS) as Cli[];
/** Installées sur cet ordinateur, ni utilisées ni refusées. */
export const newcomers = (config: Config, present: (cli: Cli) => boolean = installed): Cli[] =>
  knownClis().filter(c => !config.enabled.includes(c) && !config.declined.includes(c) && present(c));

/** Entre dans l'équipe après une vraie question ; dernière de chaque classement, elle monte ou descend avec ses résultats. */
export async function join1(config: Config, cli: Cli, test: typeof probe = probe): Promise<{ ok: boolean; error: string }> {
  config.models[cli] ??= ['default', 'default', 'default'];
  const result = await test({ cli, model: config.models[cli][0] });
  if (!result.ok) return result;
  for (const role of Object.keys(ROLES) as Role[]) if (!config.order[role].includes(cli)) config.order[role] = [...config.order[role], cli];
  config.enabled = [...new Set([...config.enabled, cli])];
  config.declined = config.declined.filter(c => c !== cli);
  saveConfig(config);
  return result;
}
export function dismiss(config: Config, cli: Cli): void {
  config.enabled = config.enabled.filter(c => c !== cli);
  config.declined = [...new Set([...config.declined, cli])];
  saveConfig(config);
}

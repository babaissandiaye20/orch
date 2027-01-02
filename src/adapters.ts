/** Un adaptateur par CLI : comment la lancer, et comment traduire son flux JSON en événements communs. */
import { basename } from 'node:path';
import { t } from './i18n.js';
import type { AgentEvent, Cli } from './types.js';

export interface Mode {
  readonly: boolean;
  auto: boolean;
  /** Dossiers des skills à lire, souvent hors du projet. */
  readable?: string[];
  /** Fichiers précis, nommés par l'utilisateur, lisibles sans demander. */
  documents?: string[];
  /** Simple question : sans outils, sans plugins ni réglages de l'utilisateur, donc bien moins de tokens. */
  light?: boolean;
  /** Permissions déjà données par l'utilisateur pendant cette session. */
  rules?: Set<string>;
}
export interface Adapter {
  /** Arguments ; si `stdin`, la consigne passe par l'entrée standard (pas de limite de longueur). */
  args(model: string, mode: Mode, prompt: string): string[];
  stdin: boolean;
  /** Commande à lancer, si elle diffère du nom. */
  command?: string;
  /** Répond en texte simple, sans flux JSON. */
  text?: boolean;
  /** Ne sait pas se limiter à la lecture. */
  alwaysWrites?: boolean;
  parse(line: any): AgentEvent[];
  install: { unix: string; windows: string };
  login: string;
  /** Commande qui liste les modèles, et sa lecture. */
  models?: { args: string[]; parse(out: string): string[] };
  knownModels: string[];
}

const spent = (input = 0, cached = 0, output = 0, credits = 0): AgentEvent => ({ type: 'usage', spent: { input: input + cached, cached, output, credits } });
const activity = (text: string): AgentEvent => ({ type: 'activity', text });

/** « Read » + {file_path: "/a/b.ts"} → « Read b.ts » */
export function describeTool(name: string, input: unknown): string {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const lower = Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase().replace(/_/g, ''), v]));
  const file = lower.filepath ?? lower.path ?? lower.absolutepath ?? lower.targetfile;
  const other = lower.command ?? lower.commandline ?? lower.pattern ?? lower.query ?? lower.url ?? lower.description;
  const detail = typeof file === 'string' ? basename(file) : typeof other === 'string' ? other : '';
  return `${name} ${detail}`.replace(/\s+/g, ' ').trim().slice(0, 160);
}

/** Compiler et tester sans demander : un agent qui ne peut pas vérifier son travail ne peut pas le finir. */
const TESTS = ['node --test', 'npm test', 'npm run test', 'npm run build', 'npm run lint', 'npm run typecheck', 'npx tsc', 'mvn compile', 'mvn test-compile', './mvnw compile', './mvnw test-compile', 'pytest', 'python3 -m pytest', 'go build', 'go test', 'go vet', 'cargo check', 'cargo test'];
const rulePath = (path: string) => `/${path.replace(/^([A-Za-z]):/, '/$1').replace(/\\/g, '/')}`;
/** Un nom avec un caractère spécial des règles ouvrirait d'autres fichiers : la question sera posée. */
const plainName = (path: string) => !/[*?[\]{}(),!]/.test(path);
const allow = (rules: string[]) => rules.length ? ['--allowedTools', rules.join(',')] : [];

export const ADAPTERS: Record<Cli, Adapter> = {
  claude: {
    stdin: true,
    args: (model, { readonly, auto, readable = [], documents = [], light, rules }) => ['-p', '--output-format', 'stream-json', '--verbose',
      ...(light ? ['--tools', '', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'] : []),
      // Lecture seule de ces dossiers ; « // » = chemin absolu dans les règles de Claude Code.
      ...(light ? [] : allow([...readable.map(d => `Read(${rulePath(d)}/**)`), ...documents.filter(plainName).map(f => `Read(${rulePath(f)})`), ...(readonly || auto ? [] : [...TESTS.map(c => `Bash(${c}:*)`), ...[...rules ?? []].filter(r => !r.startsWith('kiro ') && !r.includes(','))])])),
      '--permission-mode', readonly ? 'plan' : auto ? 'auto' : 'acceptEdits',
      ...(model === 'default' ? [] : ['--model', model])],
    parse(d) {
      if (d.type === 'assistant') {
        return (d.message?.content ?? []).flatMap((c: any): AgentEvent[] =>
          c.type === 'tool_use' ? [activity(describeTool(c.name, c.input))] : c.type === 'text' ? [{ type: 'text', text: c.text }] : []);
      }
      if (d.type === 'rate_limit_event' && d.rate_limit_info?.status === 'rejected') {
        return [{ type: 'error', text: t().limitHit, limitUntil: (d.rate_limit_info.resetsAt ?? 0) * 1000 }];
      }
      if (d.type === 'result') {
        const u = d.usage ?? {};
        return [spent((u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), u.cache_read_input_tokens, u.output_tokens), d.is_error ? { type: 'error', text: String(d.result ?? d.subtype) } : { type: 'final', text: d.result ?? '' }];
      }
      return [];
    },
    install: { unix: 'curl -fsSL https://claude.ai/install.sh | bash', windows: 'irm https://claude.ai/install.ps1 | iex' },
    login: 'claude auth login',
    knownModels: ['haiku', 'sonnet', 'opus', 'fable'],
  },
  opencode: {
    stdin: true,
    // --standalone : sans lui, le travail se fait dans un service de fond que l'arrêt n'atteint pas.
    // --auto approuve tout, commandes comprises : seulement si l'utilisateur a choisi le mode auto.
    args: (model, { readonly, auto }) => ['run', '--standalone', '--format', 'json',
      ...(readonly ? ['--agent', 'plan'] : auto ? ['--auto'] : []), ...(model === 'default' ? [] : ['-m', model])],
    parse(d) {
      if (d.type === 'tool_use') return [activity(describeTool(d.part?.tool ?? 'tool', d.part?.state?.input))];
      if (d.type === 'text') return [{ type: 'text', text: d.part?.text ?? '' }];
      if (d.type === 'step_finish' && d.part?.tokens) { const k = d.part.tokens; return [spent((k.input ?? 0) + (k.cache?.write ?? 0), k.cache?.read, (k.output ?? 0) + (k.reasoning ?? 0))]; }
      if (d.type === 'error') return [{ type: 'error', text: d.error?.data?.message ?? d.error?.message ?? JSON.stringify(d.error ?? d) }];
      return [];
    },
    install: { unix: 'curl -fsSL https://opencode.ai/v2/install | bash', windows: 'npm install -g @opencode/cli' },
    login: 'opencode auth login',
    models: { args: ['models', '--standalone'], parse: out => out.split('\n').map(l => l.trim()).filter(l => /^[\w.-]+\/\S+$/.test(l)) },
    knownModels: [],
  },
  'kiro-cli': {
    stdin: true,
    // --v3 explicite : sinon le moteur change selon les options de confiance (doc Kiro, mode headless).
    args: (model, { readonly, auto }) => ['chat', '--v3', '--no-interactive', '--output-format', 'stream-json',
      readonly ? '--trust-tools=fs_read,grep,glob' : auto ? '--trust-all-tools' : '--trust-tools=fs_read,fs_write,grep,glob',
      ...(model === 'default' ? [] : ['--model', model])],
    parse(d) {
      const u = d.data?.update;
      if (u?.sessionUpdate === 'tool_call') return [activity(describeTool(u.title ?? 'tool', u.rawInput))];
      if (u?.sessionUpdate === 'agent_message_chunk') return [{ type: 'text', text: u.content?.text ?? '' }];
      const turn = u?._meta?.kiro;
      if (turn?.kind === 'turn_completion') return [spent(0, 0, 0, (turn.promptTurnSummaries ?? []).reduce((n: number, s: any) => n + (s.unit === 'credit' ? s.usage : 0), 0))];
      if (d.type === 'runFinished') {
        if (d.data?.status !== 'success') return [{ type: 'error', text: d.data?.error?.message ?? d.data?.error ?? `stopped: ${d.data?.stopReason ?? d.data?.status}` }];
        return d.data.finalTextTruncated ? [] : [{ type: 'final', text: d.data.finalText ?? '' }];
      }
      return [];
    },
    install: { unix: 'curl -fsSL https://cli.kiro.dev/install | bash', windows: 'see https://kiro.dev/docs/getting-started/installation' },
    login: 'kiro-cli login',
    models: {
      args: ['chat', '--list-models'],
      parse: out => out.split('\n').map(l => /^[*\s]\s*([\w.-]+)\s+[\d.]+x credits/.exec(l)?.[1]).filter(m => m !== undefined),
    },
    knownModels: [],
  },
  agy: {
    stdin: false,
    args: (model, { readonly, auto }, prompt) => {
      // AGY rejette les noms nus (list_dir, grep_search) : format action(cible) obligatoire.
      // review = lecture seule ; normal = lecture+écriture ; auto = + commandes shell.
      const perms = ['read_file(*)', ...(readonly ? [] : ['write_file(*)']), ...(auto && !readonly ? ['command(*)'] : [])];
      return [`-p=${prompt}`, '--output-format', 'stream-json',
        '--mode', readonly ? 'plan' : auto ? 'auto' : 'accept-edits',
        '--settings', JSON.stringify({ permissions: { allow: perms } }),
        ...(model === 'default' ? [] : ['--model', model])];
    },
    parse(d) {
      const s = d.step_update;
      if (s?.step_type === 'tool' && s.state === 'ACTIVE') return [activity(describeTool(s.tool_name, s.tool_info?.parameters))];
      if (s?.text_delta) return [{ type: 'text', text: s.text_delta }];
      if (d.event === 'result') {
        const k = d.result?.usage ?? {}, cached = k.cache_read_tokens ?? 0;
        return [spent(Math.max(0, (k.input_tokens ?? 0) - cached), cached, k.output_tokens), d.result?.status === 'SUCCESS' ? { type: 'final', text: d.result.response ?? '' }
          : { type: 'error', text: d.result?.error ?? `stopped: ${d.result?.status}` }];
      }
      return [];
    },
    install: { unix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', windows: 'irm https://antigravity.google/cli/install.ps1 | iex' },
    login: 'agy',
    models: { args: ['models'], parse: out => out.split('\n').map(l => l.split('\t')).filter(c => c.length > 1).map(c => c[0]!.trim()) },
    knownModels: [],
  },
};

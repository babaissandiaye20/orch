/** Conversation à double sens avec une CLI : elle demande une permission, l'utilisateur répond, elle continue. */
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ADAPTERS, type Mode } from './adapters.js';
import { forAcp, type Servers } from './mcp.js';
import type { Cli } from './types.js';

export interface Permission {
  tool: string;
  /** Exactement ce qui sera fait : la commande entière, ou les paramètres de l'outil. */
  detail: string;
  /** Règles retenues si l'utilisateur répond « toujours » ; vide = réponse valable une seule fois. */
  rules: string[];
}
export interface Reply { allow: boolean; remember?: boolean; message?: string }

export interface Line {
  cwd: string; model: string; prompt: string; mode: Mode; servers?: Servers;
  send(message: object): void;
  ask(p: Permission): Promise<Reply>;
  /** Message fabriqué ici, à traduire comme s'il venait de la CLI. */
  emit(message: unknown): void;
  /** Le travail est fini : la CLI peut être fermée. */
  end(): void;
}
/** Reçoit chaque message de la CLI ; rend celui que l'adaptateur doit traduire, ou null s'il est traité ici. */
type Talk = (message: any) => unknown;
interface Live { args(model: string, mode: Mode): string[]; open(line: Line): Talk }

const REFUSED = 'The user refused. Do not try to do the same thing another way: continue with the rest of the task, and say what was not done.';
const within = (dir: string, path: string) => { const r = relative(dir, path); return r === '' || (!isAbsolute(r) && r !== '..' && !r.startsWith(`..${sep}`)); };
/** Chemin réel, liens symboliques suivis ; pour un fichier pas encore créé, celui de son plus proche parent existant. Null si un lien est cassé. */
export function real(path: string): string | null {
  let at = path, rest: string[] = [];
  for (;;) {
    try { return join(realpathSync.native(at), ...rest); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      try { lstatSync(at); return null; } catch { /* absent : on remonte */ } // présent mais irrésolu = lien cassé
      const up = dirname(at);
      if (up === at) return null;
      rest = [basename(at), ...rest]; at = up;
    }
  }
}
/** Un lien symbolique dans le projet ne doit pas faire sortir l'agent du dossier autorisé. */
export const inside = (dir: string, path: string) => { const d = real(dir), p = real(path); return Boolean(d && p && within(d, p)); };

const claude: Live = {
  args: (model, mode) => [...ADAPTERS.claude.args(model, mode, ''), '--input-format', 'stream-json', '--permission-prompt-tool', 'stdio'],
  open({ prompt, send, ask, end }) {
    send({ type: 'user', message: { role: 'user', content: prompt } });
    const answer = (id: string, response: object) => send({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
    return d => {
      if (d.type === 'result') { end(); return d; }
      if (d.type !== 'control_request') return d;
      const { subtype, tool_name: tool, input = {}, permission_suggestions: hints = [] } = d.request ?? {};
      if (subtype !== 'can_use_tool') { send({ type: 'control_response', response: { subtype: 'error', request_id: d.request_id, error: 'not supported' } }); return null; }
      if (tool === 'AskUserQuestion') { answer(d.request_id, { behavior: 'deny', message: 'Questions cannot be shown here. Make the safest choice and continue; put any question in your final answer.' }); return null; }
      // « Toujours » n'est proposé que si la CLI le traduit entièrement en règles précises.
      const simple = hints.length > 0 && hints.every((h: any) => h.type === 'addRules' && h.behavior === 'allow');
      const rules: string[] = simple ? hints.flatMap((h: any) => h.rules.map((r: any) => r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)) : [];
      void ask({ tool, detail: typeof input.command === 'string' ? input.command : JSON.stringify(input, null, 2), rules }).then(r => answer(d.request_id, r.allow
        ? { behavior: 'allow', updatedInput: input, ...(r.remember && rules.length && { updatedPermissions: hints.map((h: any) => ({ ...h, destination: 'session' })) }) }
        : { behavior: 'deny', message: r.message ? `${REFUSED}\nThe user says: ${r.message}` : REFUSED }));
      return null;
    };
  },
};

/** Kiro parle ACP (Agent Client Protocol), du JSON-RPC sur l'entrée et la sortie. */
const kiro: Live = {
  args: () => ['acp', '--agent-engine', 'v3', '--workspace-trust', 'untrusted'],
  open({ cwd, model, prompt, mode, servers = {}, send, ask, emit, end }) {
    let id = 0;
    const waiting = new Map<number, { ok(r: any): void; fail(e: Error): void }>();
    const call = (method: string, params: object) => new Promise<any>((ok, fail) => { waiting.set(++id, { ok, fail }); send({ jsonrpc: '2.0', id, method, params }); });
    let arrived = () => {};
    const connected = new Promise<void>(done => { arrived = done; setTimeout(done, 30_000).unref(); });
    const notes: string[] = []; // remarques données avec un refus : le protocole n'a pas de champ pour elles
    void (async () => {
      await call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'orch', version: '0.1.0' } });
      const { sessionId } = await call('session/new', { cwd, mcpServers: forAcp(servers) });
      if (Object.keys(servers).length) await connected; // sinon l'agent commence sans ces outils
      if (model !== 'default') await call('session/set_config_option', { sessionId, configId: 'model', value: model });
      let text = prompt;
      for (;;) {
        const r = await call('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
        if (r.stopReason !== 'end_turn') throw new Error(`stopped: ${r.stopReason}`);
        if (!notes.length) return;
        text = `The user refused an action and says: ${notes.splice(0).join('\n')}\nTake it into account and finish the task.`;
      }
    })().then(() => emit({ type: 'runFinished', data: { status: 'success', finalTextTruncated: true } }),
      (e: Error) => emit({ type: 'runFinished', data: { status: 'error', error: e.message } })).finally(end);
    return d => {
      if (d.method === '_kiro/mcp/status') { const list = d.params?.servers ?? []; if (list.length && list.every((s: any) => s.status !== 'connecting')) arrived(); return null; }
      if (d.method === 'session/update') return { type: 'sessionUpdate', data: d.params };
      if (d.method === 'session/request_permission') {
        const { toolCall, options = [], _meta } = d.params, consent = _meta?.kiro?.consent ?? {}, resource: string | undefined = consent.resource;
        const pick = (kind: string) => options.find((o: any) => o.kind === kind)?.optionId;
        const reply = (allow: boolean) => {
          const optionId = pick(allow ? 'allow_once' : 'reject_once');
          send({ jsonrpc: '2.0', id: d.id, result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
        };
        const path = resource && !/[*?]/.test(resource) ? resolve(cwd, resource) : undefined;
        const files = path && !path.split(sep).includes('node_modules');
        // Écrire dans la copie, lire le projet et les skills : c'est déjà le contrat de l'agent.
        if (files && (consent.capability === 'fs_write' && inside(cwd, path) || consent.capability === 'fs_read' && ([cwd, ...mode.readable ?? []].some(dir => inside(dir, path)) || mode.documents?.includes(real(path) ?? '')))) { reply(true); return null; }
        const rule = resource ? `kiro ${consent.capability}: ${resource}` : undefined;
        if (rule && mode.rules?.has(rule)) { reply(true); return null; }
        void ask({ tool: consent.capability ?? toolCall?.title ?? 'tool', detail: _meta?.kiro?.command ?? resource ?? toolCall?.title ?? JSON.stringify(d.params), rules: rule ? [rule] : [] })
          .then(r => { if (!r.allow && r.message) notes.push(r.message); reply(r.allow); });
        return null;
      }
      if (d.method) { if (d.id !== undefined) send({ jsonrpc: '2.0', id: d.id, error: { code: -32601, message: 'not supported' } }); return null; }
      const call = waiting.get(d.id);
      if (call) { waiting.delete(d.id); if (d.error) call.fail(new Error(`${d.error.message} ${JSON.stringify(d.error.data ?? '')}`.slice(0, 400))); else call.ok(d.result); }
      return null;
    };
  },
};

export const LIVE: Partial<Record<Cli, Live>> = { claude, 'kiro-cli': kiro };

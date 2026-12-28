/** Sessions de chaque CLI, lues dans leurs propres fichiers. Lecture seule : orch n'y écrit jamais. */
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import type { Cli } from './types.js';

export interface Session { cli: Cli; id: string; title: string; cwd: string; at: number; /** Fichier ou base d'où elle vient. */ source: string }
export interface Message { who: 'user' | 'ai'; text: string }

const HEAD = 512 * 1024, TAIL = 128 * 1024, LONG_TAIL = 4 * 1024 * 1024;
/** Lancées par un programme (orch compris) : elles noieraient les vraies conversations. */
const ROBOT = /^(\/plan )?(You are the (worker|supervisor)|Classify (the|this) .*request|Before the work starts|Split this request|Reply only: ok|Réponds uniquement|Tu es (le superviseur|l'exécutant))/;
const clean = (s: string) => s.replace(/<(system-reminder|command-\w+|local-command-\w+)>[\s\S]*?<\/\1>/g, '').replace(/\s+/g, ' ').trim();

/** Début ou fin d'un fichier : certaines sessions dépassent 10 Mo. */
function slice(path: string, bytes: number, end: boolean): any[] {
  const fd = openSync(path, 'r');
  try {
    const { size } = fstatSync(fd), length = Math.min(size, bytes), from = end ? size - length : 0, buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, from);
    const lines = buffer.toString('utf8').split('\n');
    if (from > 0) lines.shift(); // ligne coupée
    return lines.flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
  } finally { closeSync(fd); }
}
const list = (dir: string) => { try { return readdirSync(dir); } catch { return []; } };
function query<T>(file: string, sql: string, ...args: (string | number)[]): T[] {
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
}

const claudeText = (d: any): string => {
  const c = d.message?.content;
  return clean(typeof c === 'string' ? c : Array.isArray(c) ? c.filter(x => x.type === 'text').map(x => x.text).join('\n') : '');
};
const claudeTalk = (lines: any[]): Message[] => lines.filter(d => (d.type === 'user' || d.type === 'assistant') && !d.isMeta && !d.isSidechain && !d.isCompactSummary)
  .map((d): Message => ({ who: d.type === 'user' ? 'user' : 'ai', text: claudeText(d) })).filter(m => m.text);

interface Store { list(home: string): Session[]; read(s: Session): Message[]; resume(id: string): string[] }
const STORES: Record<Cli, Store> = {
  claude: {
    list: home => {
      const root = join(home, '.claude', 'projects');
      return list(root).flatMap(p => list(join(root, p)).filter(f => f.endsWith('.jsonl')).flatMap((f): Session[] => {
        const source = join(root, p, f), head = slice(source, HEAD, false), first = head.find(d => d.cwd);
        if (!first || head.some(d => d.type === 'user' && d.entrypoint?.startsWith('sdk'))) return [];
        const named = [...slice(source, TAIL, true)].reverse().find(d => d.type === 'custom-title' || d.type === 'ai-title');
        const title = named?.customTitle ?? named?.aiTitle ?? claudeTalk(head).find(m => m.who === 'user')?.text;
        return title ? [{ cli: 'claude', id: f.slice(0, -6), title, cwd: first.cwd, at: statSync(source).mtimeMs, source }] : [];
      }));
    },
    read: s => claudeTalk(slice(s.source, LONG_TAIL, true)),
    resume: id => ['--resume', id],
  },
  'kiro-cli': {
    list: home => {
      const root = join(home, '.kiro', 'sessions');
      return list(root).flatMap(w => list(join(root, w)).filter(d => d.startsWith('sess_')).flatMap((d): Session[] => {
        const source = join(root, w, d);
        if (!existsSync(join(source, 'messages.jsonl')) || !existsSync(join(source, 'session.json'))) return []; // jamais utilisée
        const info = JSON.parse(readFileSync(join(source, 'session.json'), 'utf8'));
        const first = STORES['kiro-cli'].read({ source } as Session).find(m => m.who === 'user');
        if (!first) return []; // ouverte puis refermée sans rien demander
        return [{ cli: 'kiro-cli', id: info.id, title: ROBOT.test(first.text) || !info.title || info.title === 'New Session' ? first.text : info.title,
          cwd: info.workspacePaths?.[0] ?? '', at: Date.parse(info.lastModifiedAt), source }];
      }));
    },
    read: s => slice(join(s.source, 'messages.jsonl'), LONG_TAIL, true).map(d => d.payload)
      .filter(p => (p?.type === 'user' || p?.type === 'assistant') && typeof p.content === 'string')
      .map((p): Message => ({ who: p.type === 'user' ? 'user' : 'ai', text: clean(p.content) })).filter(m => m.text),
    resume: id => ['chat', '--resume-id', id],
  },
  opencode: {
    list: home => {
      const source = join(process.env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'opencode', 'opencode.db');
      return query<{ id: string; title: string | null; cwd: string; at: number; first: string | null }>(source,
        `SELECT s.id, s.title, s.directory cwd, s.time_updated at, (SELECT json_extract(m.data, '$.text') FROM session_message m
           WHERE m.session_id = s.id AND m.type = 'user' ORDER BY m.seq LIMIT 1) first
         FROM session_v2 s WHERE s.parent_id IS NULL AND s.time_archived IS NULL`)
        .filter(r => r.first).map((r): Session => ({ cli: 'opencode', id: r.id, cwd: r.cwd, at: r.at, source,
          title: ROBOT.test(r.first!) || !r.title || r.title.startsWith('New session') ? r.first! : r.title }));
    },
    read: s => {
      const parts = new Map<string, string>();
      for (const p of query<{ id: string; text: string | null }>(s.source, `SELECT message_id id, json_extract(data, '$.text') text FROM session_part WHERE session_id = ? AND type = 'text' ORDER BY ordinal`, s.id)) {
        parts.set(p.id, `${parts.get(p.id) ?? ''}\n${p.text ?? ''}`);
      }
      return query<{ id: string; type: string; data: string }>(s.source, `SELECT id, type, data FROM session_message WHERE session_id = ? AND type IN ('user', 'assistant') ORDER BY seq`, s.id)
        .map((m): Message => {
          const d = JSON.parse(m.data);
          const inline = d.text ?? (Array.isArray(d.content) ? d.content.filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n') : '');
          return { who: m.type === 'user' ? 'user' : 'ai', text: clean(inline || parts.get(m.id) || '') };
        }).filter(m => m.text);
    },
    resume: id => ['--session', id],
  },
  agy: {
    list: home => {
      const source = join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db');
      return query<{ id: string; title: string; preview: string; at: string; places: string }>(source,
        `SELECT conversation_id id, title, preview, last_modified_time at, workspace_uris places FROM conversation_summaries WHERE nesting_depth = 0`)
        .filter(r => r.preview || r.title).map((r): Session => {
          let cwd = '';
          try { cwd = fileURLToPath(JSON.parse(r.places)[0]); } catch { /* conversation sans dossier */ }
          return { cli: 'agy', id: r.id, cwd, source, title: ROBOT.test(r.preview) ? r.preview : r.title || r.preview, at: Date.parse(r.at.replace(' ', 'T').replace(/\.(\d{3})\d*/, '.$1')) };
        });
    },
    // Ses messages sont dans un format binaire privé : seul le texte indexé pour sa recherche est lisible.
    read: s => query<{ user: string; ai: string; preview: string }>(s.source,
      // Table interne de l'index (c0 = identifiant, c13 = utilisateur, c14 = agent) : le SQLite de Node n'a pas fts5.
      `SELECT c.preview, f.c13 user, f.c14 ai FROM conversation_summaries c LEFT JOIN conversations_fts_content f ON f.c0 = c.conversation_id WHERE c.conversation_id = ?`, s.id)
      .flatMap((r, i): Message[] => [{ who: 'user', text: clean(r.user || (i ? '' : r.preview)) }, { who: 'ai', text: clean(r.ai ?? '') }]).filter(m => m.text),
    resume: id => ['--conversation', id],
  },
};

/** Toutes les sessions, la plus récente d'abord. Une CLI illisible (format changé) n'empêche pas de voir les autres. */
export function listSessions(clis: readonly Cli[], home = homedir()): { sessions: Session[]; errors: string[] } {
  const errors: string[] = [];
  const sessions = clis.flatMap(cli => {
    try { return STORES[cli]?.list(home) ?? []; } catch (e) { errors.push(`${cli}: ${(e as Error).message}`); return []; }
  });
  return { sessions: sessions.map(s => ({ ...s, title: clean(s.title) })).filter(s => s.title && !ROBOT.test(s.title) && !s.cwd.startsWith(tmpdir() + sep)).sort((a, b) => b.at - a.at), errors };
}
export const readSession = (s: Session): Message[] => STORES[s.cli].read(s);
export const resumeArgs = (s: Session): string[] => STORES[s.cli].resume(s.id);

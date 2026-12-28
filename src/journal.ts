/** Mémoire par projet : ce que chaque agent a fait, pour que n'importe quelle CLI puisse prendre la suite. */
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HOME } from './config.js';
import type { Route, Spent } from './types.js';

export interface Turn { task: string; by: string; output: string; files: string[]; at?: number }

/** Une ligne de la liste de tâches. */
export interface Task { text: string; done: boolean }

const RECENT = 4, OLDER = 12, MAX_OUTPUT = 3000;

export class Journal {
  private db: DatabaseSync;
  private project: string;

  constructor(project: string, file = join(HOME, 'journal.db')) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.project = realpathSync(project);
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS turns(id INTEGER PRIMARY KEY, project TEXT NOT NULL, at INTEGER NOT NULL,
        task TEXT NOT NULL, by TEXT NOT NULL, output TEXT NOT NULL, files TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, role TEXT NOT NULL, route TEXT NOT NULL, ok INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS spending(at INTEGER NOT NULL, cli TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL, credits REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS goals(project TEXT PRIMARY KEY, goal TEXT NOT NULL, tasks TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS turns_project ON turns(project, id);`);
  }
  /** Change de projet sans rouvrir la base. */
  open(project: string): void { this.project = realpathSync(project); }
  add(turn: Turn): void {
    this.db.prepare('INSERT INTO turns(project, at, task, by, output, files) VALUES(?,?,?,?,?,?)')
      .run(this.project, Date.now(), turn.task, turn.by, turn.output, JSON.stringify(turn.files));
  }
  /** Du plus ancien au plus récent. */
  last(n = RECENT + OLDER): Turn[] {
    return (this.db.prepare('SELECT * FROM turns WHERE project = ? ORDER BY id DESC LIMIT ?').all(this.project, n) as any[])
      .reverse().map(r => ({ task: r.task, by: r.by, output: r.output, files: JSON.parse(r.files), at: r.at }));
  }
  /** Dossiers où orch a travaillé. */
  folders(): { dir: string; count: number; at: number }[] {
    return (this.db.prepare('SELECT project dir, COUNT(*) count, MAX(at) at FROM turns GROUP BY project').all() as any[]).map(r => ({ dir: r.dir, count: r.count, at: r.at }));
  }
  /** Demandes récentes d'un dossier, la dernière d'abord. */
  recent(project: string, n = 100): Turn[] {
    return (this.db.prepare('SELECT * FROM turns WHERE project = ? ORDER BY id DESC LIMIT ?').all(project, n) as any[]).map(r => ({ task: r.task, by: r.by, output: r.output, files: JSON.parse(r.files), at: r.at }));
  }
  /** Résultats réels, tous projets confondus : ils corrigent le classement de départ. */
  record(role: string, route: string, ok: boolean): void {
    this.db.prepare('INSERT INTO runs(at, role, route, ok) VALUES(?,?,?,?)').run(Date.now(), role, route, ok ? 1 : 0);
  }
  /** Taux de réussite sur les 10 derniers essais. Sans historique, un nœud part de 1 ; un seul échec pèse peu. */
  success(role: string): Map<string, number> {
    const rows = this.db.prepare(`SELECT route, COUNT(*) n, SUM(ok) good FROM (
      SELECT route, ok, ROW_NUMBER() OVER (PARTITION BY route ORDER BY id DESC) r FROM runs WHERE role = ? AND at > ?)
      WHERE r <= 10 GROUP BY route`).all(role, Date.now() - 30 * 86_400_000) as { route: string; n: number; good: number }[];
    return new Map(rows.map(r => [r.route, (r.good + 3) / (r.n + 3)]));
  }
  /** Part de chaque CLI dans les essais des dernières 24 h ; lissée, pour qu'un seul essai ne compte pas pour 100 %. */
  used(): Map<string, number> {
    const rows = this.db.prepare('SELECT route FROM runs WHERE at > ?').all(Date.now() - 86_400_000) as { route: string }[], count = new Map<string, number>();
    for (const { route } of rows) { const cli = route.split(':')[0]!; count.set(cli, (count.get(cli) ?? 0) + 1); }
    return new Map([...count].map(([cli, n]) => [cli, n / (rows.length + 3)]));
  }
  spend(route: Route, s: Spent): void {
    this.db.prepare('INSERT INTO spending VALUES(?,?,?,?,?,?,?)').run(Date.now(), route.cli, route.model, s.input, s.cached, s.output, s.credits);
  }
  /** Consommation par modèle depuis une date. */
  spending(since: number): (Route & Spent & { runs: number })[] {
    return (this.db.prepare(`SELECT cli, model, COUNT(*) runs, SUM(input) input, SUM(cached) cached, SUM(output) output, SUM(credits) credits
      FROM spending WHERE at > ? GROUP BY cli, model ORDER BY input DESC`).all(since) as any[]).map(r => ({ ...r }));
  }
  /** But en cours, gardé dès le départ : il survit à une coupure de courant. */
  keepGoal(goal: string, tasks: Task[]): void { this.db.prepare('INSERT OR REPLACE INTO goals VALUES(?,?,?,?)').run(this.project, goal, JSON.stringify(tasks), Date.now()); }
  dropGoal(): void { this.db.prepare('DELETE FROM goals WHERE project = ?').run(this.project); }
  goal(): { goal: string; tasks: Task[] } | null {
    const r = this.db.prepare('SELECT * FROM goals WHERE project = ?').get(this.project) as any;
    return r ? { goal: r.goal, tasks: JSON.parse(r.tasks) } : null;
  }
  clear(): void { this.dropGoal(); this.db.prepare('DELETE FROM turns WHERE project = ?').run(this.project); }
  close(): void { this.db.close(); }
}

const cut = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max / 2)}\n[…]\n${text.slice(-max / 2)}`;

/** Résumé pour un agent : les derniers échanges en détail, les plus anciens en une ligne. */
export function contextFrom(turns: Turn[]): string {
  if (!turns.length) return '';
  const older = turns.slice(0, -RECENT), recent = turns.slice(-RECENT);
  const files = (t: Turn) => t.files.length ? ` [files: ${t.files.slice(0, 15).join(', ')}]` : '';
  return [
    'History of this project (work done by you or by other AIs; the actual files are the truth):',
    ...older.map(t => `- ${cut(t.task.replace(/\s+/g, ' '), 160)} → ${t.by}${files(t)}`),
    ...recent.map(t => `\nUser: ${cut(t.task, 2000)}\n${t.by}${files(t)}: ${cut(t.output, MAX_OUTPUT)}`),
  ].join('\n');
}

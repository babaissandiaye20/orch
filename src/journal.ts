/** Mémoire par projet : ce que chaque agent a fait, pour que n'importe quelle CLI puisse prendre la suite. */
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HOME } from './config.js';
import type { Route, Spent } from './types.js';
import { redact } from './redact.js';

export interface Turn { task: string; by: string; output: string; files: string[]; at?: number }

/** Une ligne de la liste de tâches. */
export interface Task { text: string; done: boolean }

const RECENT = 4, OLDER = 12, MAX_OUTPUT = 3000;
/** Détails d'un essai. review, check, accepted : 1 oui, 0 non, NULL pas encore su ou sans objet. */
const RUN_COLUMNS = [['level', 'INTEGER'], ['skills', 'TEXT'], ['ms', 'INTEGER'], ['tokens', 'INTEGER'], ['tokens_in', 'INTEGER'], ['tokens_out', 'INTEGER'],
  ['review', 'INTEGER'], ['checked', 'INTEGER'], ['accepted', 'INTEGER']] as const;
/** Un essai réussi pour de bon : l'agent a fini, et ni la revue, ni la vérification, ni l'utilisateur ne l'ont refusé. */
const GOOD = 'ok = 1 AND COALESCE(review, 1) = 1 AND COALESCE(checked, 1) = 1 AND COALESCE(accepted, 1) = 1';
/** Ce qu'on sait d'un modèle avant tout essai : 70 %, avec le poids de 3 essais. Un modèle inconnu n'est ni parfait ni condamné. */
const PRIOR = 0.7, WEIGHT = 3;
export const rate = (good: number, n: number) => (good + PRIOR * WEIGHT) / (n + WEIGHT);

/** Apport d'un skill : `lift` en points de réussite (-1 à 1), `tokens` le rapport avec/sans, `net` le bilan. */
export interface SkillGain { lift: number; tokens: number; net: number; runs: number }
export interface RunDetails { level?: number; skills?: string[]; ms?: number; tokens?: number; tokensIn?: number; tokensOut?: number }
/** Tokens médians d'un modèle sur ses essais réussis, et sur combien d'essais. */
export interface Spend { median: number; runs: number }
export type Verdict = 'review' | 'checked' | 'accepted';
export interface Rated { rate: number; runs: number }

export class Journal {
  private db: DatabaseSync;
  private project: string;

  constructor(project: string, file = join(HOME, 'journal.db')) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.project = realpathSync.native(project);
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS turns(id INTEGER PRIMARY KEY, project TEXT NOT NULL, at INTEGER NOT NULL,
        task TEXT NOT NULL, by TEXT NOT NULL, output TEXT NOT NULL, files TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS runs(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, role TEXT NOT NULL, route TEXT NOT NULL, ok INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS spending(at INTEGER NOT NULL, cli TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL, credits REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS goals(project TEXT PRIMARY KEY, goal TEXT NOT NULL, tasks TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS turns_project ON turns(project, id);`);
    // Colonnes ajoutées après coup : les anciennes lignes restent, sans ces détails.
    const have = new Set((this.db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]).map(c => c.name));
    for (const [name, type] of RUN_COLUMNS) if (!have.has(name)) this.db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${type}`);
  }
  /** Change de projet sans rouvrir la base. */
  open(project: string): void { this.project = realpathSync.native(project); }
  add(turn: Turn): void {
    this.db.prepare('INSERT INTO turns(project, at, task, by, output, files) VALUES(?,?,?,?,?,?)')
      .run(this.project, Date.now(), redact(turn.task), turn.by, redact(turn.output), JSON.stringify(turn.files)); // une clé collée ne reste pas dans l'historique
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
  /** Un essai terminé ; renvoie son numéro pour y ajouter ensuite le verdict de la revue, de la vérification et de l'utilisateur. */
  record(role: string, route: string, ok: boolean, d: RunDetails = {}): number {
    return Number(this.db.prepare('INSERT INTO runs(at, role, route, ok, level, skills, ms, tokens, tokens_in, tokens_out) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(Date.now(), role, route, ok ? 1 : 0, d.level ?? null, d.skills?.length ? d.skills.join(',') : null, d.ms ?? null, d.tokens ?? null, d.tokensIn ?? null, d.tokensOut ?? null).lastInsertRowid);
  }
  /** Tokens dépensés (entrée + sortie) par modèle pour réussir ce type de tâche : médiane des 20 derniers essais réussis (30 jours),
   *  à la difficulté demandée quand il y en a assez. Un essai raté ne compte pas : peu de tokens pour rien n'est pas de l'efficacité. */
  efficiency(role: string, level?: number): Map<string, Spend> {
    const rows = this.db.prepare(`SELECT route, level, tokens FROM (
      SELECT route, level, tokens, ROW_NUMBER() OVER (PARTITION BY route ORDER BY id DESC) r FROM runs WHERE role = ? AND at > ? AND tokens > 0 AND ${GOOD})
      WHERE r <= 20`).all(role, Date.now() - 30 * 86_400_000) as { route: string; level: number | null; tokens: number }[];
    const by = new Map<string, { all: number[]; same: number[] }>();
    for (const r of rows) {
      const e = by.get(r.route) ?? { all: [], same: [] };
      e.all.push(r.tokens); if (level !== undefined && r.level === level) e.same.push(r.tokens);
      by.set(r.route, e);
    }
    const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
    return new Map([...by].map(([route, { all, same }]) => { const pick = same.length >= 3 ? same : all; return [route, { median: median(pick), runs: pick.length }]; }));
  }
  /** Verdict arrivé après coup sur un essai : revue, vérification automatique, accepté ou refusé par l'utilisateur. */
  judge(run: number, what: Verdict, ok: boolean): void {
    this.db.prepare(`UPDATE runs SET ${what} = ? WHERE id = ?`).run(ok ? 1 : 0, run);
  }
  /** Réussite par modèle sur les 20 derniers essais de ce type (30 jours), comptée à la difficulté demandée quand il y a assez d'essais à ce niveau. */
  success(role: string, level?: number): Map<string, Rated> {
    const rows = this.db.prepare(`SELECT route, level, good FROM (
      SELECT route, level, (${GOOD}) good, ROW_NUMBER() OVER (PARTITION BY route ORDER BY id DESC) r FROM runs WHERE role = ? AND at > ?)
      WHERE r <= 20`).all(role, Date.now() - 30 * 86_400_000) as { route: string; level: number | null; good: number }[];
    const by = new Map<string, { all: number[]; same: number[] }>();
    for (const r of rows) {
      const e = by.get(r.route) ?? { all: [], same: [] };
      e.all.push(r.good); if (level !== undefined && r.level === level) e.same.push(r.good);
      by.set(r.route, e);
    }
    const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
    return new Map([...by].map(([route, { all, same }]) => {
      const pick = same.length >= 3 ? same : all;
      return [route, { rate: rate(sum(pick), pick.length), runs: pick.length }];
    }));
  }
  /** Réussite de chaque couple modèle + skill : quel skill aide vraiment quelle CLI. */
  skillSuccess(role: string): Map<string, Rated> {
    const rows = this.db.prepare(`SELECT route, skills, (${GOOD}) good FROM runs WHERE role = ? AND skills IS NOT NULL AND at > ?`)
      .all(role, Date.now() - 60 * 86_400_000) as { route: string; skills: string; good: number }[];
    const count = new Map<string, [number, number]>();
    for (const r of rows) for (const skill of r.skills.split(',')) {
      const k = `${r.route}|${skill}`, [g, n] = count.get(k) ?? [0, 0];
      count.set(k, [g + r.good, n + 1]);
    }
    return new Map([...count].map(([k, [g, n]]) => [k, { rate: rate(g, n), runs: n }]));
  }
  /** Apport net de chaque skill pour ce type de tâche : réussite avec le skill moins réussite sans, pour le même modèle,
   *  moins son coût en tokens. Comparer à modèle égal évite qu'un skill paraisse bon parce qu'il a servi au meilleur modèle.
   *  `runs` : la taille de la comparaison (le plus petit des deux groupes, additionné sur les modèles). */
  skillGain(role: string): Map<string, SkillGain> {
    const rows = this.db.prepare(`SELECT route, skills, tokens, (${GOOD}) good FROM runs WHERE role = ? AND at > ?`)
      .all(role, Date.now() - 60 * 86_400_000) as { route: string; skills: string | null; tokens: number | null; good: number }[];
    const byRoute = new Map<string, typeof rows>();
    for (const r of rows) byRoute.set(r.route, [...(byRoute.get(r.route) ?? []), r]);
    const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)]! : undefined; };
    const acc = new Map<string, { lift: number; cost: number; weight: number; costWeight: number }>();
    for (const runs of byRoute.values()) {
      const names = new Set(runs.flatMap(r => r.skills?.split(',') ?? []));
      for (const skill of names) {
        const has = (r: (typeof rows)[number]) => r.skills?.split(',').includes(skill) ?? false;
        const on = runs.filter(has), off = runs.filter(r => !has(r)), w = Math.min(on.length, off.length);
        if (!w) continue;
        const ok = (g: typeof rows) => g.reduce((n, r) => n + r.good, 0);
        const e = acc.get(skill) ?? { lift: 0, cost: 0, weight: 0, costWeight: 0 };
        e.lift += (rate(ok(on), on.length) - rate(ok(off), off.length)) * w; e.weight += w;
        const tOn = median(on.filter(r => r.good && r.tokens).map(r => r.tokens!)), tOff = median(off.filter(r => r.good && r.tokens).map(r => r.tokens!));
        if (tOn && tOff) { e.cost += Math.log2(tOn / tOff) * w; e.costWeight += w; }
        acc.set(skill, e);
      }
    }
    return new Map([...acc].map(([skill, e]) => {
      const lift = e.lift / e.weight, tokens = e.costWeight ? 2 ** (e.cost / e.costWeight) : 1;
      // Deux fois plus de tokens pour le même résultat coûtent 10 points de réussite ; un skill qui en fait économiser n'est pas récompensé au-delà.
      return [skill, { lift, tokens, net: lift - 0.1 * Math.max(0, Math.log2(tokens)), runs: e.weight }];
    }));
  }
  /** Statistiques anonymes à partager : ni texte des tâches, ni fichiers, ni chemins, ni noms de projet. */
  export(): Record<string, unknown>[] {
    return this.db.prepare(`SELECT at, role, route, level, ok, review, checked, accepted, ms, tokens, tokens_in, tokens_out, skills FROM runs ORDER BY id`).all() as Record<string, unknown>[];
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
  keepGoal(goal: string, tasks: Task[]): void { this.db.prepare('INSERT OR REPLACE INTO goals VALUES(?,?,?,?)').run(this.project, redact(goal), JSON.stringify(tasks, (_k, v: unknown) => typeof v === 'string' ? redact(v) : v), Date.now()); }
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

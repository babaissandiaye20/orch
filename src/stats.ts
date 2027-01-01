/**
 * Statistiques partagées : un endpoint qui collecte les essais anonymes, un autre qui les analyse.
 * Stockage SQLite pour tester en local ; la même table pourra vivre dans Postgres (Neon) plus tard.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HOME, readJson, writeJson } from './config.js';
import { ROLES } from './types.js';

/** Un essai tel qu'il voyage : des chiffres et des noms de modèles ou de skills, rien sur les projets. */
export interface SharedRun {
  at: number; role: string; route: string; level: number | null; ok: number;
  review: number | null; checked: number | null; accepted: number | null;
  ms: number | null; tokens: number | null; tokens_in: number | null; tokens_out: number | null; skills: string | null;
}

const NAME = /^[\w.:/@+-]{1,120}$/, SKILL = /^[\w.:@+-]{1,80}$/;
const flag = (v: unknown) => v === null || v === undefined ? null : v === 0 || v === 1 ? v : undefined;
const count = (v: unknown, max: number) => v === null || v === undefined ? null : Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? v as number : undefined;

/** Garde un essai seulement s'il a exactement la forme attendue ; sinon null. Rien d'autre n'entre en base. */
export function clean(r: any): SharedRun | null {
  if (!r || typeof r !== 'object') return null;
  const at = count(r.at, 4_102_444_800_000), level = r.level === null || r.level === undefined ? null : [1, 2, 3].includes(r.level) ? r.level : undefined;
  const ms = count(r.ms, 86_400_000), tokens = count(r.tokens, 1e9), ok = flag(r.ok);
  const tokensIn = count(r.tokens_in, 1e9), tokensOut = count(r.tokens_out, 1e9);
  const review = flag(r.review), checked = flag(r.checked), accepted = flag(r.accepted);
  const skills = r.skills === null || r.skills === undefined ? null
    : typeof r.skills === 'string' && r.skills.split(',').length <= 20 && r.skills.split(',').every((s: string) => SKILL.test(s)) ? r.skills : undefined;
  if (!at || !(r.role in ROLES) || typeof r.route !== 'string' || !NAME.test(r.route) || ok === null || [level, ms, tokens, tokensIn, tokensOut, ok, review, checked, accepted, skills].includes(undefined)) return null;
  // Entrée et sortie doivent faire le total annoncé : sinon l'essai est incohérent, donc refusé.
  if (typeof tokensIn === 'number' && typeof tokensOut === 'number' && typeof tokens === 'number' && tokensIn + tokensOut !== tokens) return null;
  return { at, role: r.role, route: r.route, level, ok: ok!, review: review!, checked: checked!, accepted: accepted!, ms: ms!, tokens: tokens!, tokens_in: tokensIn!, tokens_out: tokensOut!, skills: skills! };
}

/** Numéro d'installation tiré au hasard : il évite de compter deux fois le même envoi, sans dire qui l'envoie. */
export function installId(file = join(HOME, 'install.json')): string {
  const saved = readJson<{ id?: string }>(file, {});
  if (saved.id) return saved.id;
  const id = randomUUID();
  writeJson(file, { id });
  return id;
}

/** Réussi pour de bon : fini, et ni la revue, ni la vérification, ni l'utilisateur n'ont dit non. */
const good = (r: SharedRun) => r.ok === 1 && r.review !== 0 && r.checked !== 0 && r.accepted !== 0 ? 1 : 0;
/** Borne basse de Wilson à 90 % : ce qu'on peut affirmer sans se tromper, petite si les essais sont peu nombreux. */
export function sure(goodRuns: number, n: number, z = 1.645): number {
  if (!n) return 0;
  const p = goodRuns / n, d = 1 + z * z / n;
  return Math.max(0, (p + z * z / (2 * n) - z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d);
}
const median = (values: number[]) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};
const round = (x: number) => Math.round(x * 1000) / 1000;

export interface ModelLine { route: string; role: string; level: number | null; runs: number; quality: number; sure: number; ms: number | null; tokens: number | null;
  /** Médianes des tokens d'entrée (contexte lu) et de sortie (texte écrit), sur les essais réussis : l'efficacité. */
  tokensIn: number | null; tokensOut: number | null }
export interface SkillLine { route: string; skill: string; runs: number; quality: number; without: number; lift: number }
export interface Report { runs: number; installs: number; models: ModelLine[]; skills: SkillLine[] }

/** Le pipeline d'analyse : qualité et rapidité par modèle, type de tâche et difficulté ; apport de chaque skill à chaque modèle. */
export function analyse(runs: SharedRun[], installs = 0): Report {
  const groups = new Map<string, SharedRun[]>();
  for (const r of runs) {
    const k = `${r.route}\t${r.role}\t${r.level ?? ''}`, list = groups.get(k);
    if (list) list.push(r); else groups.set(k, [r]);
  }
  const models = [...groups].map(([k, list]): ModelLine => {
    const [route, role, level] = k.split('\t') as [string, string, string], g = list.reduce((a, r) => a + good(r), 0);
    return { route, role, level: level ? Number(level) : null, runs: list.length, quality: round(g / list.length), sure: round(sure(g, list.length)),
      ms: median(list.flatMap(r => r.ms === null ? [] : [r.ms])), tokens: median(list.flatMap(r => r.tokens === null ? [] : [r.tokens])),
      tokensIn: median(list.flatMap(r => good(r) && r.tokens_in !== null ? [r.tokens_in] : [])), tokensOut: median(list.flatMap(r => good(r) && r.tokens_out !== null ? [r.tokens_out] : [])) };
  }).sort((a, b) => b.sure - a.sure || b.runs - a.runs);

  // Apport d'un skill, en un seul passage : totaux par modèle et par couple modèle + skill ; « sans » = total moins « avec ».
  const total = new Map<string, [number, number]>(), pair = new Map<string, [number, number]>();
  for (const r of runs) {
    const g = good(r), t = total.get(r.route) ?? [0, 0];
    t[0] += g; t[1]++; total.set(r.route, t);
    for (const skill of new Set(r.skills?.split(',') ?? [])) {
      const k = `${r.route}\t${skill}`, p = pair.get(k) ?? [0, 0];
      p[0] += g; p[1]++; pair.set(k, p);
    }
  }
  const skills: SkillLine[] = [];
  for (const [k, [g, n]] of pair) {
    const [route, skill] = k.split('\t') as [string, string], [tg, tn] = total.get(route)!;
    const q = g / n, w = tn > n ? (tg - g) / (tn - n) : q;
    skills.push({ route, skill, runs: n, quality: round(q), without: round(w), lift: round(q - w) });
  }
  skills.sort((a, b) => b.lift - a.lift || b.runs - a.runs);
  return { runs: runs.length, installs, models, skills };
}

/** Une mesure confirmée : `quality` et `tokens` sont des médianes entre installations. */
export interface Vetted { route: string; role: string; installs: number; runs: number; quality: number; tokens: number | null }
const MIN_INSTALLS = 3, MIN_OWN = 3;
/** Zone d'attente → ce qui mérite d'être relu : au moins 3 installations, avec 3 essais chacune.
 *  Une installation = une voix, et la médiane : envoyer mille essais, ou des essais truqués, ne déplace pas le résultat à soi seul.
 *  Un numéro d'installation se fabrique pourtant : c'est pourquoi un humain valide ensuite la pull request. */
export function vet(runs: (SharedRun & { install: string })[]): Vetted[] {
  const groups = new Map<string, Map<string, SharedRun[]>>();
  for (const r of runs) {
    const k = `${r.route}\t${r.role}`, by = groups.get(k) ?? new Map<string, SharedRun[]>();
    const own = by.get(r.install);
    if (own) own.push(r); else by.set(r.install, [r]);
    groups.set(k, by);
  }
  const middle = (v: number[]) => { const s = [...v].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };
  return [...groups].flatMap(([k, by]) => {
    const [route, role] = k.split('\t') as [string, string], voices = [...by.values()].filter(v => v.length >= MIN_OWN);
    if (voices.length < MIN_INSTALLS) return [];
    const spent = voices.flatMap(v => median(v.flatMap(r => good(r) && r.tokens ? [r.tokens] : [])) ?? []);
    return [{ route, role, installs: voices.length, runs: voices.reduce((n, v) => n + v.length, 0),
      quality: round(middle(voices.map(v => v.reduce((n, r) => n + good(r), 0) / v.length))), tokens: spent.length >= MIN_INSTALLS ? median(spent) : null }];
  }).sort((a, b) => a.route.localeCompare(b.route) || a.role.localeCompare(b.role));
}

export class StatsStore {
  private db: DatabaseSync;
  constructor(file = join(HOME, 'stats-server.db')) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS shared(install TEXT NOT NULL, at INTEGER NOT NULL, role TEXT NOT NULL, route TEXT NOT NULL, level INTEGER,
        ok INTEGER NOT NULL, review INTEGER, checked INTEGER, accepted INTEGER, ms INTEGER, tokens INTEGER, skills TEXT, received INTEGER NOT NULL,
        PRIMARY KEY(install, at, route));`);
    // Ajoutées ensuite : une base existante les reçoit sans perdre ses essais.
    const have = new Set((this.db.prepare('PRAGMA table_info(shared)').all() as { name: string }[]).map(c => c.name));
    for (const c of ['tokens_in', 'tokens_out']) if (!have.has(c)) this.db.exec(`ALTER TABLE shared ADD COLUMN ${c} INTEGER`);
  }
  /** Ajoute les essais valides ; un essai déjà reçu est ignoré. */
  add(install: string, runs: unknown[]): { kept: number; refused: number } {
    if (runs.length > MAX_BATCH) throw new Error('too many runs');
    const { n } = this.db.prepare('SELECT COUNT(*) n FROM shared WHERE install = ?').get(install) as { n: number };
    if (n + runs.length > MAX_PER_INSTALL) throw new Error('too many runs');
    const insert = this.db.prepare('INSERT OR IGNORE INTO shared(install, at, role, route, level, ok, review, checked, accepted, ms, tokens, skills, received, tokens_in, tokens_out) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    let kept = 0, refused = 0;
    // Tout ou rien : d'abord vérifier et ajouter, puis seulement retirer l'excédent ; une erreur annule l'ensemble.
    this.started = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const raw of runs) {
        const r = clean(raw);
        if (!r) { refused++; continue; }
        kept += Number(insert.run(install, r.at, r.role, r.route, r.level, r.ok, r.review, r.checked, r.accepted, r.ms, r.tokens, r.skills, Date.now(), r.tokens_in, r.tokens_out).changes);
      }
      this.evict(install);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    // Pas de remise à zéro du cache : le rapport se rafraîchit au plus une fois par minute, quoi qu'on envoie.
    return { kept, refused };
  }
  /** Au-delà du plafond global, l'envoyeur ne peut remplacer que ses propres essais, les plus anciens d'abord ; sinon son envoi est refusé.
   *  Les données des autres ne sont jamais effacées. (En ligne, un jeton donné par le serveur et une limite par adresse compléteront.) */
  private evict(install: string): void {
    // Durée de garde : au-delà de 6 mois, un essai ne dit plus grand-chose des modèles d'aujourd'hui ; un serveur plein se libère ainsi seul.
    this.db.prepare('DELETE FROM shared WHERE received < ?').run(Date.now() - KEEP_MS);
    const { total } = this.db.prepare('SELECT COUNT(*) total FROM shared').get() as { total: number };
    if (total <= MAX_ROWS) return;
    const { own } = this.db.prepare("SELECT COUNT(*) own FROM shared WHERE install = ? AND received < ?").get(install, this.started) as { own: number };
    if (own < total - MAX_ROWS) throw new Error('server full');
    this.db.prepare('DELETE FROM shared WHERE rowid IN (SELECT rowid FROM shared WHERE install = ? AND received < ? ORDER BY received, at LIMIT ?)').run(install, this.started, total - MAX_ROWS);
  }
  private started = 0;
  private cached: { at: number; report: Report } | null = null;
  /** Analyse gardée une minute : appeler le rapport en boucle ne recalcule rien. */
  report(): Report {
    if (this.cached && Date.now() - this.cached.at < 60_000) return this.cached.report;
    const report = this.compute();
    this.cached = { at: Date.now(), report };
    return report;
  }
  private vettedAt = 0;
  private vettedLines: Vetted[] = [];
  /** Gardé une minute, comme le rapport. */
  vetted(): Vetted[] {
    if (Date.now() - this.vettedAt >= 60_000) {
      this.vettedLines = vet(this.db.prepare('SELECT install, at, role, route, level, ok, review, checked, accepted, ms, tokens, tokens_in, tokens_out, skills FROM shared').all() as never);
      this.vettedAt = Date.now();
    }
    return this.vettedLines;
  }
  private compute(): Report {
    const runs = this.db.prepare('SELECT at, role, route, level, ok, review, checked, accepted, ms, tokens, tokens_in, tokens_out, skills FROM shared').all() as unknown as SharedRun[];
    const { n } = this.db.prepare('SELECT COUNT(DISTINCT install) n FROM shared').get() as { n: number };
    return analyse(runs, n);
  }
  close(): void { this.db.close(); }
}

const MAX_BATCH = 20_000, MAX_PER_INSTALL = 200_000, KEEP_MS = 183 * 86_400_000;
/** Plafond global ; une variable d'environnement permet de le régler (et de le tester). */
const MAX_ROWS = Number(process.env.ORCH_STATS_MAX_ROWS ?? 2_000_000);
const LIMIT = 2_000_000; // octets ; un export de plusieurs milliers d'essais tient largement
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function body(req: IncomingMessage): Promise<string> {
  return new Promise((done, fail) => {
    let size = 0; const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => { size += c.length; if (size > LIMIT) { fail(new Error('too large')); req.destroy(); } else parts.push(c); });
    req.on('end', () => done(Buffer.concat(parts).toString('utf8')));
    req.on('error', fail);
  });
}
const send = (res: ServerResponse, status: number, data: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(data, null, 1));
};

/** POST /v1/runs : collecte (zone d'attente). GET /v1/report : analyse brute. GET /v1/vetted : mesures confirmées, à relire. */
export function statsServer(store: StatsStore): Server {
  return createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (req.method === 'POST' && path === '/v1/runs') {
        if (!String(req.headers['content-type']).startsWith('application/json')) return send(res, 415, { error: 'json only' });
        const data = JSON.parse(await body(req));
        if (typeof data?.install !== 'string' || !UUID.test(data.install) || !Array.isArray(data.runs)) return send(res, 400, { error: 'expected {install, runs[]}' });
        return send(res, 200, store.add(data.install, data.runs));
      }
      if (req.method === 'GET' && path === '/v1/report') return send(res, 200, store.report());
      if (req.method === 'GET' && path === '/v1/vetted') return send(res, 200, { models: store.vetted() });
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      const m = (e as Error).message, big = m === 'too large' || m === 'too many runs' || m === 'server full';
      return send(res, big ? 413 : 400, { error: big ? m : 'bad request' });
    }
  });
}

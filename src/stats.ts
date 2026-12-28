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
  ms: number | null; tokens: number | null; skills: string | null;
}

const NAME = /^[\w.:/@+-]{1,120}$/, SKILL = /^[\w.:@+-]{1,80}$/;
const flag = (v: unknown) => v === null || v === undefined ? null : v === 0 || v === 1 ? v : undefined;
const count = (v: unknown, max: number) => v === null || v === undefined ? null : Number.isInteger(v) && (v as number) >= 0 && (v as number) <= max ? v as number : undefined;

/** Garde un essai seulement s'il a exactement la forme attendue ; sinon null. Rien d'autre n'entre en base. */
export function clean(r: any): SharedRun | null {
  if (!r || typeof r !== 'object') return null;
  const at = count(r.at, 4_102_444_800_000), level = r.level === null || r.level === undefined ? null : [1, 2, 3].includes(r.level) ? r.level : undefined;
  const ms = count(r.ms, 86_400_000), tokens = count(r.tokens, 1e9), ok = flag(r.ok);
  const review = flag(r.review), checked = flag(r.checked), accepted = flag(r.accepted);
  const skills = r.skills === null || r.skills === undefined ? null
    : typeof r.skills === 'string' && r.skills.split(',').length <= 20 && r.skills.split(',').every((s: string) => SKILL.test(s)) ? r.skills : undefined;
  if (!at || !(r.role in ROLES) || typeof r.route !== 'string' || !NAME.test(r.route) || ok === null || [level, ms, tokens, ok, review, checked, accepted, skills].includes(undefined)) return null;
  return { at, role: r.role, route: r.route, level, ok: ok!, review: review!, checked: checked!, accepted: accepted!, ms: ms!, tokens: tokens!, skills: skills! };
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

export interface ModelLine { route: string; role: string; level: number | null; runs: number; quality: number; sure: number; ms: number | null; tokens: number | null }
export interface SkillLine { route: string; skill: string; runs: number; quality: number; without: number; lift: number }
export interface Report { runs: number; installs: number; models: ModelLine[]; skills: SkillLine[] }

/** Le pipeline d'analyse : qualité et rapidité par modèle, type de tâche et difficulté ; apport de chaque skill à chaque modèle. */
export function analyse(runs: SharedRun[], installs = 0): Report {
  const groups = new Map<string, SharedRun[]>();
  for (const r of runs) {
    const k = `${r.route}\t${r.role}\t${r.level ?? ''}`;
    groups.set(k, [...groups.get(k) ?? [], r]);
  }
  const models = [...groups].map(([k, list]): ModelLine => {
    const [route, role, level] = k.split('\t') as [string, string, string], g = list.reduce((a, r) => a + good(r), 0);
    return { route, role, level: level ? Number(level) : null, runs: list.length, quality: round(g / list.length), sure: round(sure(g, list.length)),
      ms: median(list.flatMap(r => r.ms === null ? [] : [r.ms])), tokens: median(list.flatMap(r => r.tokens === null ? [] : [r.tokens])) };
  }).sort((a, b) => b.sure - a.sure || b.runs - a.runs);

  // Apport d'un skill : réussite du modèle avec ce skill, comparée à sa réussite sans lui.
  const byRoute = new Map<string, SharedRun[]>();
  for (const r of runs) byRoute.set(r.route, [...byRoute.get(r.route) ?? [], r]);
  const skills: SkillLine[] = [];
  for (const [route, list] of byRoute) {
    const names = new Set(list.flatMap(r => r.skills?.split(',') ?? []));
    for (const skill of names) {
      const withIt = list.filter(r => r.skills?.split(',').includes(skill)), without = list.filter(r => !r.skills?.split(',').includes(skill));
      const q = withIt.reduce((a, r) => a + good(r), 0) / withIt.length;
      const w = without.length ? without.reduce((a, r) => a + good(r), 0) / without.length : q;
      skills.push({ route, skill, runs: withIt.length, quality: round(q), without: round(w), lift: round(q - w) });
    }
  }
  skills.sort((a, b) => b.lift - a.lift || b.runs - a.runs);
  return { runs: runs.length, installs, models, skills };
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
  }
  /** Ajoute les essais valides ; un essai déjà reçu est ignoré. */
  add(install: string, runs: unknown[]): { kept: number; refused: number } {
    const insert = this.db.prepare('INSERT OR IGNORE INTO shared VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    let kept = 0, refused = 0;
    for (const raw of runs) {
      const r = clean(raw);
      if (!r) { refused++; continue; }
      kept += Number(insert.run(install, r.at, r.role, r.route, r.level, r.ok, r.review, r.checked, r.accepted, r.ms, r.tokens, r.skills, Date.now()).changes);
    }
    return { kept, refused };
  }
  report(): Report {
    const runs = this.db.prepare('SELECT at, role, route, level, ok, review, checked, accepted, ms, tokens, skills FROM shared').all() as unknown as SharedRun[];
    const { n } = this.db.prepare('SELECT COUNT(DISTINCT install) n FROM shared').get() as { n: number };
    return analyse(runs, n);
  }
  close(): void { this.db.close(); }
}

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

/** POST /v1/runs : collecte. GET /v1/report : analyse. Rien d'autre n'est servi. */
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
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      return send(res, (e as Error).message === 'too large' ? 413 : 400, { error: (e as Error).message === 'too large' ? 'too large' : 'bad request' });
    }
  });
}

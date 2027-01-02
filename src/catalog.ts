/** Catalogue des skills : une base SQLite tenue à jour depuis les dossiers de toutes les CLI. */
import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HOME } from './config.js';
import type { Ask } from './jev.js';
import type { Cli, Skill } from './types.js';
import { fingerprint, inspectSkill } from './skillcheck.js';

export const DOMAINS = {
  frontend: 'Building web interfaces: components, CSS, React, Vue, accessibility',
  visual: 'Visual style and motion: design styles, animation, 3D, shaders, typography, colors',
  backend: 'Server code: APIs, authentication, business logic, backend frameworks',
  data: 'Databases, SQL, data pipelines, analytics, machine learning',
  ai: 'Building with LLMs: agents, prompts, RAG, MCP, AI SDKs',
  architecture: 'Software architecture, design patterns, technical decisions, diagrams',
  quality: 'Testing, debugging, code review, refactoring, performance',
  security: 'Security audits, vulnerabilities, penetration testing, compliance',
  devops: 'Cloud, deployment, CI/CD, containers, monitoring, shell, git',
  mobile: 'Mobile, desktop and game development',
  marketing: 'Marketing, SEO, sales, growth, advertising, social media',
  documents: 'Documents, slides, spreadsheets, PDF, writing, translation',
  business: 'Product, strategy, finance, legal, HR, project management',
  research: 'Web search, scraping, market and documentation research',
  automation: 'Automating third-party apps and services through their integrations',
  other: 'Anything that fits none of the other domains',
};

export function skillDirs(cwd: string, extra: string[] = []): string[] {
  const home = homedir();
  const roots = ['.agents/skills', '.claude/skills', '.kiro/skills', '.config/opencode/skills', '.gemini/skills', '.gemini/config/skills', '.gemini/antigravity/skills'];
  const project = ['.agents/skills', '.claude/skills', '.kiro/skills', '.opencode/skills'];
  return [...new Set([...extra, ...roots.map(r => join(home, r)), ...project.map(r => join(cwd, r)), ...claudePlugins().map(p => p.dir)])];
}

/** Dossiers de skills des plugins Claude Code installés et activés. */
function claudePlugins(): { dir: string; plugin: string }[] {
  const root = join(homedir(), '.claude');
  try {
    const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
    const enabled = read(join(root, 'settings.json')).enabledPlugins ?? {};
    return Object.entries<any>(read(join(root, 'plugins', 'installed_plugins.json')).plugins).filter(([id]) => enabled[id]).flatMap(([id, installs]) => {
      const path = installs.at(-1).installPath as string;
      let custom: unknown;
      try { custom = read(join(path, '.claude-plugin', 'plugin.json')).skills; } catch { /* manifeste facultatif */ }
      const dirs = ['skills', ...[custom ?? []].flat().filter(d => typeof d === 'string')];
      return [...new Set(dirs.map(d => join(path, d)))].map(dir => ({ dir, plugin: id.split('@')[0]! }));
    });
  } catch { return []; } // Claude Code absent, ou sans plugin
}

/** CLI qui lisent ce dossier d'elles-mêmes. OpenCode lit aussi ceux de Claude et .agents (sa doc, « Discovery »). */
export function readers(dir: string): Cli[] {
  const d = dir.replace(/\\/g, '/');
  if (d.includes('/.claude/plugins/')) return ['claude'];
  if (d.endsWith('/.claude/skills')) return ['claude', 'opencode'];
  if (d.endsWith('/.agents/skills') || /opencode\/skills$/.test(d)) return ['opencode'];
  if (d.endsWith('/.kiro/skills')) return ['kiro-cli'];
  return d.includes('/.gemini/') ? ['agy'] : [];
}

export function parseSkill(path: string): { name: string; description: string } {
  const head = readFileSync(path, 'utf8').slice(0, 4000);
  const raw = /^description:[ \t]*(.*(?:\r?\n[ \t]+.*)*)/m.exec(head)?.[1] ?? '';
  const description = raw.replace(/^[>|][+-]?\s/, '').replace(/\s+/g, ' ').trim().replace(/^["']|["']$/g, '');
  const name = basename(dirname(path));
  return { name, description: description || name };
}

export class Catalog {
  private db: DatabaseSync;

  constructor(file = join(HOME, 'skills.db')) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS skills(
        path TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL,
        dir TEXT NOT NULL, mtime REAL NOT NULL, domain TEXT);
      CREATE INDEX IF NOT EXISTS skills_domain ON skills(domain);
      CREATE TABLE IF NOT EXISTS places(dir TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(dir, path));`);
    // Contrôle de sécurité, ajouté après coup : les skills déjà rangés sont relus une fois (mtime remis à 0).
    const have = new Set((this.db.prepare('PRAGMA table_info(skills)').all() as { name: string }[]).map(c => c.name));
    if (!have.has('blocked')) this.db.exec('ALTER TABLE skills ADD COLUMN blocked TEXT; ALTER TABLE skills ADD COLUMN warned TEXT;');
    if (!have.has('fingerprint')) this.db.exec('ALTER TABLE skills ADD COLUMN fingerprint TEXT;');
    if (!have.has('held')) this.db.exec('ALTER TABLE skills ADD COLUMN held TEXT; UPDATE skills SET mtime = 0;');
    // Votre accord pour un skill en attente, lié à son empreinte : s'il change, il faut le redonner.
    this.db.exec('CREATE TABLE IF NOT EXISTS approvals(path TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, at INTEGER NOT NULL);');
  }

  /** Mise à jour en cours : une demande l'attend avant de chercher des skills. */
  pending: Promise<unknown> = Promise.resolve();

  /** Lit les dossiers puis range les nouveaux skills ; les appels se suivent sans se chevaucher. */
  refresh(dirs: string[], ask: Ask | null): Promise<{ added: number; removed: number }> {
    const next = this.pending.catch(() => {}).then(async () => {
      const result = this.sync(dirs);
      if (ask) await this.classify(ask);
      return result;
    });
    this.pending = next;
    return next;
  }

  /** Compare les dossiers à la base ; ne relit que les fichiers nouveaux ou modifiés. */
  sync(dirs: string[]): { added: number; removed: number } {
    const plugins = new Map(claudePlugins().map(p => [p.dir, p.plugin]));
    const place = this.db.prepare('INSERT OR IGNORE INTO places(dir, path) VALUES(?,?)');
    const known = new Map((this.db.prepare('SELECT path, dir, mtime, fingerprint FROM skills').all() as
      { path: string; dir: string; mtime: number; fingerprint: string | null }[]).map(r => [r.path, r]));
    const upsert = this.db.prepare(`INSERT INTO skills(path, name, description, dir, mtime, domain, blocked, warned, fingerprint, held) VALUES(?,?,?,?,?,NULL,?,?,?,?)
      ON CONFLICT(path) DO UPDATE SET name=excluded.name, mtime=excluded.mtime, dir=excluded.dir, blocked=excluded.blocked, warned=excluded.warned, fingerprint=excluded.fingerprint, held=excluded.held,
        domain=CASE WHEN description=excluded.description THEN domain END, description=excluded.description`);
    const seen = new Set<string>();
    let added = 0, removed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const dir of dirs) {
        this.db.prepare('DELETE FROM places WHERE dir = ?').run(dir);
        let entries: string[];
        try { entries = readdirSync(dir); } catch { continue; } // dossier absent : CLI non installée
        for (const entry of entries) {
          try {
            // Un même skill est souvent lié dans plusieurs CLI : le vrai chemin évite les doublons.
            const path = realpathSync.native(join(dir, entry, 'SKILL.md'));
            place.run(dir, path);
            if (seen.has(path)) continue;
            const { mtimeMs } = statSync(path);
            seen.add(path);
            // Relu si SKILL.md ou n'importe quel fichier du dossier a changé : le verdict de sécurité suit le contenu.
            const print = fingerprint(dirname(path)), was = known.get(path);
            if (was?.mtime === mtimeMs && was.fingerprint === print) continue;
            const { name, description } = parseSkill(path), plugin = plugins.get(dir);
            const risk = inspectSkill(dirname(path), path);
            upsert.run(path, plugin ? `${plugin}:${name}` : name, description, dir, mtimeMs, risk.block.join('; ') || null, risk.warn.join('; ') || null, print, risk.held.join('; ') || null);
            if (!known.has(path)) added++;
          } catch { /* pas un skill, ou lien cassé */ }
        }
      }
      // Un skill encore rangé dans le dossier d'un autre projet reste en base.
      removed = Number(this.db.prepare('DELETE FROM skills WHERE path NOT IN (SELECT path FROM places)').run().changes);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return { added, removed };
  }

  /** Range par domaine les skills qui ne le sont pas encore. Renvoie combien il en reste. */
  async classify(ask: Ask, onProgress?: (left: number) => void): Promise<number> {
    const rows = this.db.prepare('SELECT path, name, description FROM skills WHERE domain IS NULL').all() as unknown as Skill[];
    const save = this.db.prepare('UPDATE skills SET domain = ? WHERE path = ? AND description = ?');
    const batches: Skill[][] = [];
    for (let i = 0; i < rows.length; i += 50) batches.push(rows.slice(i, i + 50));
    let left = rows.length;
    const worker = async () => {
      for (let batch = batches.shift(); batch; batch = batches.shift()) {
        const answers = await ask('Catalog of skills for coding agents.', Object.fromEntries(batch.map((s, i) => [`q${i}`, {
          type: 'choice' as const, instructions: `Which domain does this skill belong to? ${s.name}: ${s.description.slice(0, 400)}`, criteria: DOMAINS,
        }])));
        batch.forEach((s, i) => { const d = answers[`q${i}`]?.choice; if (d) { save.run(d, s.path, s.description); left--; } });
        onProgress?.(left);
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    return left;
  }

  /** Skills visibles depuis ces dossiers ; un nom présent deux fois n'est gardé qu'une fois. */
  list(dirs: string[], domains?: string[]): Skill[] {
    const marks = (n: number) => Array(n).fill('?').join(',');
    const filter = domains ? ` AND domain IN (${marks(domains.length)})` : '';
    const rows = this.db.prepare(`SELECT name, description, path, group_concat(places.dir, char(10)) dirs FROM skills JOIN places USING(path)
      WHERE places.dir IN (${marks(dirs.length)}) AND blocked IS NULL
        AND (held IS NULL OR EXISTS (SELECT 1 FROM approvals a WHERE a.path = skills.path AND a.fingerprint = skills.fingerprint))${filter} GROUP BY path ORDER BY instr(name, ':') > 0, name`)
      .all(...dirs, ...(domains ?? [])) as unknown as (Skill & { dirs: string })[];
    // Le même skill peut exister en copie dans un plugin : même nom ou même description.
    const names = new Map<string, Skill>(), texts = new Map<string, Skill>();
    for (const { dirs: from, ...row } of rows) {
      const clis = [...new Set(from.split('\n').flatMap(readers))], twin = names.get(row.name) ?? (row.name.includes(':') ? texts.get(row.description) : undefined);
      if (twin) { twin.clis = [...new Set([...twin.clis!, ...clis])]; continue; }
      const skill = { ...row, clis };
      names.set(row.name, skill); texts.set(row.description, skill);
    }
    return [...names.values()];
  }

  /** Skills écartés par le contrôle de sécurité, et ceux signalés : pour /skills et orch doctor. */
  risks(): { name: string; path: string; blocked: string | null; held: string | null; approved: number; warned: string | null }[] {
    return this.db.prepare(`SELECT name, path, blocked, held, warned,
        EXISTS (SELECT 1 FROM approvals a WHERE a.path = skills.path AND a.fingerprint = skills.fingerprint) approved
      FROM skills WHERE blocked IS NOT NULL OR held IS NOT NULL OR warned IS NOT NULL ORDER BY blocked IS NULL, held IS NULL, name`).all() as never;
  }

  /** Votre accord pour UN skill en attente, vu d'ici ; par son nom, ou son chemin si plusieurs portent ce nom.
   *  Un skill bloqué ne peut pas être accepté. */
  allow(nameOrPath: string, dirs: string[]): { state: 'allowed' | 'blocked' | 'unknown' | 'several'; paths: string[] } {
    const rows = this.db.prepare(`SELECT DISTINCT skills.path, fingerprint, blocked FROM skills JOIN places USING(path)
      WHERE (name = ? OR skills.path = ?) AND held IS NOT NULL AND places.dir IN (${dirs.map(() => '?').join(',')})`).all(nameOrPath, nameOrPath, ...dirs) as { path: string; fingerprint: string; blocked: string | null }[];
    const free = rows.filter(r => !r.blocked), paths = (free.length ? free : rows).map(r => r.path);
    if (!rows.length) return { state: 'unknown', paths };
    if (!free.length) return { state: 'blocked', paths };
    if (free.length > 1) return { state: 'several', paths };
    this.db.prepare('INSERT OR REPLACE INTO approvals VALUES(?,?,?)').run(free[0]!.path, free[0]!.fingerprint, Date.now());
    return { state: 'allowed', paths };
  }

  search(dirs: string[], text: string): Skill[] {
    const words = text.toLowerCase().split(/\s+/).filter(Boolean);
    return this.list(dirs).filter(s => words.every(w => `${s.name} ${s.description}`.toLowerCase().includes(w)));
  }

  /** Prévient quand un skill est ajouté ou retiré par n'importe quelle CLI. */
  watch(dirs: string[], onChange: () => void): () => void {
    let timer: NodeJS.Timeout | undefined;
    const watchers: FSWatcher[] = [];
    for (const dir of dirs) {
      try {
        const w = watch(dir, () => { clearTimeout(timer); timer = setTimeout(onChange, 1000); });
        w.on('error', () => w.close());
        watchers.push(w);
      } catch { /* dossier absent */ }
    }
    return () => { clearTimeout(timer); watchers.forEach(w => w.close()); };
  }

  close() { this.db.close(); }
}

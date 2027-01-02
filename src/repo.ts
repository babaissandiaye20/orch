/**
 * Un dossier sans git est protégé comme les autres : orch tient son propre dépôt à côté, dans ~/.config/orch/shadow.
 * Rien n'est créé dans le dossier de l'utilisateur, et un vrai « git init » prend le relais dès qu'il existe.
 */
import { GIT } from './which.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse, sep } from 'node:path';
import { HOME } from './config.js';

/** Racine du dépôt git qui contient ce dossier. */
export function repository(dir: string): string | null {
  for (let d = dir; ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d;
    if (dirname(d) === d) return null;
  }
}

/** Ni copiés ni rapportés : refaits par les outils, ou secrets. Un .gitignore du dossier s'ajoute. */
const HEAVY = ['node_modules', '.venv', 'venv', '__pycache__', '.next', '.gradle', 'target'];
const EXCLUDED = [...HEAVY.map(d => `${d}/`), '.env', '.env.*', '!.env.example'];
const MAX_FILES = 20_000, MAX_BYTES = 500 * 1024 * 1024;

const known = new Map<string, { at: number; ok: boolean }>();
/** Faux pour un dossier personnel, trop gros, ou qui contient plusieurs projets : le copier serait lent ou incomplet. */
export function protectable(dir: string): boolean {
  const last = known.get(dir);
  if (last && Date.now() - last.at < 30_000) return last.ok;
  const ok = fits(dir);
  known.set(dir, { at: Date.now(), ok });
  return ok;
}
function fits(dir: string): boolean {
  let real: string;
  try { real = realpathSync.native(dir); } catch { return false; }
  const inside = (parent: string, child: string) => child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  if (real === parse(real).root || real === realpathSync.native(tmpdir()) || inside(real, realpathSync.native(homedir())) || inside(real, HOME) || inside(HOME, real)) return false;
  let files = 0, bytes = 0;
  const folders = [real];
  while (folders.length) {
    const folder = folders.pop()!;
    let entries;
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return false; } // illisible : la copie serait incomplète
    for (const e of entries) {
      if (e.name === '.git') return false;
      if (e.isDirectory()) { if (!HEAVY.includes(e.name)) folders.push(join(folder, e.name)); continue; }
      if (e.isFile()) try { bytes += statSync(join(folder, e.name)).size; } catch { /* disparu entre-temps */ }
      if (++files > MAX_FILES || bytes > MAX_BYTES) return false;
    }
  }
  return true;
}

const shadow = (dir: string) => join(HOME, 'shadow', `${createHash('sha256').update(realpathSync.native(dir)).digest('hex').slice(0, 16)}.git`);

/** Variables à donner à git pour travailler dans ce dossier ; vide dans un vrai dépôt. */
export function gitEnv(dir: string): Record<string, string> {
  if (repository(dir) || !protectable(dir)) return {};
  const store = shadow(dir);
  if (!existsSync(join(store, 'HEAD'))) {
    mkdirSync(dirname(store), { recursive: true, mode: 0o700 });
    execFileSync(GIT, ['init', '--quiet', '--bare', store], { stdio: 'ignore' });
    execFileSync(GIT, ['--git-dir', store, 'config', 'core.bare', 'false'], { stdio: 'ignore' });
    mkdirSync(join(store, 'info'), { recursive: true });
    writeFileSync(join(store, 'info', 'exclude'), `${EXCLUDED.join('\n')}\n`);
  }
  return { GIT_DIR: store, GIT_WORK_TREE: realpathSync.native(dir) };
}

/** Oublie les copies gardées pour ce dossier ; ses fichiers ne sont pas touchés. */
export const forgetShadow = (dir: string) => rmSync(shadow(dir), { recursive: true, force: true });

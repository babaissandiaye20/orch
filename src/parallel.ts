/** Travail à plusieurs : découpage, une copie git par agent, puis réunion des changements. */
import { GIT } from './which.js';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { HOME } from './config.js';
import { gitEnv } from './repo.js';

const exec = promisify(execFile);
const git = async (cwd: string, ...args: string[]) =>
  (await exec(GIT, args, { cwd, env: { ...process.env, ...gitEnv(cwd) }, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' })).stdout;

/** node_modules est un lien dans les copies : il ne doit jamais entrer dans un changement. */
const ALL = ['--', ':/', ':(top,exclude,glob)**/node_modules'];

export interface SubTask { title: string; task: string; files: string[] }

export const splitPrompt = (task: string, max: number) => `You are the planner of a team of agents. Share this request into pieces of work.
Look at the project if needed, without changing anything. Rules:
- "now": the work that different agents can do AT THE SAME TIME, at most ${max} pieces, each one substantial and understandable on its own. A big single goal usually has several: different modules, layers, pages, or code and its documentation;
- two pieces of "now" never change the same file and never depend on each other;
- "later": what must wait for "now", in order, one line each. Nothing of the request may be lost, and nothing may be added to it;
- if only one agent can work now, "now" is [].
Write titles and tasks in the language of the request, with correct spelling even if the request has typos.
Answer only with JSON: {"now": [{"title": "3 to 6 words", "task": "complete instructions", "files": ["files or folders changed"]}], "later": ["..."]}

Request:
${task}`;

/** Lit le découpage ; aucune partie s'il est absent, invalide ou si deux parties se chevauchent. */
export function parsePlan(output: string, max: number): { parts: SubTask[]; later: string[] } {
  const none = { parts: [], later: [] };
  let plan: any;
  for (const json of [/\{[\s\S]*\}/, /\[[\s\S]*\]/].map(rx => rx.exec(output)?.[0])) {
    try { plan = JSON.parse(json ?? ''); break; } catch { /* autre forme */ }
  }
  const items: unknown = Array.isArray(plan) ? plan : plan?.now;
  if (!Array.isArray(items) || items.length < 2) return none;
  const parts: (SubTask & { claimed: string[] })[] = [];
  for (const item of items) {
    if (typeof item?.title !== 'string' || typeof item?.task !== 'string') continue; // une ligne mal formée ne fait pas tomber le plan
    const files = (Array.isArray(item.files) ? item.files : []).filter((f: unknown) => typeof f === 'string')
      .map((f: string) => f.replace(/^\.\//, '').replace(/[/*]+$/, ''));
    const same = (f: string, c: string) => c === f || c.startsWith(`${f}/`) || f.startsWith(`${c}/`);
    // Deux parties sur les mêmes fichiers : on les confie au même agent au lieu d'abandonner tout le partage.
    const owner = parts.find(p => files.some((f: string) => p.claimed.some(c => same(f, c))));
    if (owner) { owner.task += `\n\nAlso: ${item.task}`; owner.claimed.push(...files); owner.files = owner.claimed; continue; }
    parts.push({ title: item.title.slice(0, 60), task: item.task, files, claimed: [...files] });
  }
  if (parts.length < 2) return none;
  // Plus de parties que d'agents permis : les premières maintenant, les autres ensuite (au lieu de tout refuser).
  const extra = parts.splice(max).map(p => `${p.title}: ${p.task}`);
  const later0 = extra;
  return { parts: parts.map(({ claimed: _, ...p }) => p), later: [...later0, ...(Array.isArray(plan?.later) ? plan.later : []).filter((x: unknown) => typeof x === 'string' && x.trim())].slice(0, 12) };
}

/** Demandé à chaque agent qui écrit : sans cette liste, orch ne saurait pas qu'il reste du travail. */
export const REMAINING = `When you stop, look again at the request. If part of it is still not done and an agent can do it without the user, end your answer with exactly this block, most useful step first:
REMAINING:
- one concrete step per line
Only work that the request asks for: no ideas, no extras, nothing the user refused, nothing that needs their decision (ask that in your answer instead). If nothing remains, do not write the block.`;

/** Sépare la réponse de la liste de ce qui reste. */
export function parseRemaining(output: string): { text: string; steps: string[] } {
  const found = /\n?[ \t*#]*REMAINING\s*:[ \t*]*\n((?:[ \t]*(?:[-*•]|\d+[.)])[ \t]+.*(?:\n|$)|[ \t]*\n)+)/.exec(output);
  if (!found) return { text: output, steps: [] };
  const steps = found[1]!.split('\n').map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim()).filter(s => s && !/^(none|nothing|rien|aucune?)\b/i.test(s)).slice(0, 12);
  return { text: (output.slice(0, found.index) + '\n' + output.slice(found.index + found[0].length)).trim(), steps };
}

/** Fichiers ajoutés (+), modifiés (~) ou supprimés (−) dans une copie, sans relire tout le projet. */
export async function touched(cwd: string): Promise<string[]> {
  const out = await git(cwd, 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', ...ALL).catch(() => '');
  return out.split('\0').filter(Boolean).map(l => `${/[?A]/.test(l.slice(0, 2)) ? '+' : l.slice(0, 2).includes('D') ? '−' : '~'} ${l.slice(3)}`);
}

/** Photo du projet (fichiers non commités compris) sans toucher à l'index de l'utilisateur. null hors dépôt git. */
export async function snapshot(cwd: string): Promise<string | null> {
  const dir = mkdtempSync(join(tmpdir(), 'orch-index-'));
  try {
    const root = (await git(cwd, 'rev-parse', '--show-toplevel')).trim();
    const env = { ...process.env, ...gitEnv(cwd), GIT_INDEX_FILE: join(dir, 'index') };
    const run = async (...args: string[]) => (await exec(GIT, args, { cwd: root, env, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
    await run('read-tree', 'HEAD').catch(() => {}); // dépôt sans commit
    await run('add', '-A', ...ALL);
    return await run('write-tree');
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Liste des fichiers (ou des dossiers d'un gros projet) : une CLI privée de shell ne peut pas la demander elle-même. */
export async function projectMap(cwd: string): Promise<string> {
  const files = (await git(cwd, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.', ':(exclude,glob)**/node_modules').catch(() => '')).split('\0').filter(Boolean);
  if (!files.length) return '';
  const list = files.length <= 120 ? files : [...new Set(files.map(f => `${dirname(f)}/`))].slice(0, 120);
  return `Files of the project${files.length > 120 ? ' (folders only)' : ''}:\n${list.join('\n')}`;
}

/** Ce qui a changé entre deux photos. */
export async function changesBetween(cwd: string, before: string | null, after: string | null, limit = 60_000): Promise<{ files: string[]; diff: string }> {
  if (!before || !after || before === after) return { files: [], diff: '' };
  const files = (await git(cwd, 'diff', '--no-renames', '--name-only', '-z', before, after, ...ALL)).split('\0').filter(Boolean);
  const diff = await git(cwd, 'diff', before, after, ...ALL);
  return { files, diff: diff.length > limit ? `${files.join('\n')}\n${diff.slice(0, limit)}\n[truncated: read the listed files]` : diff };
}

// Un outil de l'agent peut réécrire un journal juste après la suppression : second passage à la sortie.
const leftovers = new Set<string>(), open = new Map<string, string>(); // copie encore ouverte → dépôt
process.on('exit', () => {
  for (const [tree, root] of open) { unlink(tree); spawnSync(GIT, ['worktree', 'remove', '--force', tree], { cwd: root, env: { ...process.env, ...gitEnv(root) }, stdio: 'ignore' }); }
  leftovers.forEach(dir => rmSync(dir, { recursive: true, force: true }));
});

/** Dépendances de chaque copie : liens vers celles du projet, pour pouvoir compiler et tester. */
const links = new Map<string, string[]>();
async function link(root: string, tree: string): Promise<void> {
  const made: string[] = [];
  links.set(tree, made);
  const packages = (await git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'package.json', ':(glob)**/package.json')).split('\0').filter(Boolean);
  for (const dir of packages.map(p => dirname(p))) {
    const from = join(root, dir, 'node_modules'), to = join(tree, dir, 'node_modules');
    // Dans un monorepo, ces liens ramèneraient vers le code du vrai projet : les tests vérifieraient le mauvais.
    try { if (JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')).workspaces) continue; } catch { continue; }
    if (existsSync(join(root, dir, 'pnpm-workspace.yaml')) || !existsSync(from) || existsSync(to) || !existsSync(dirname(to))) continue;
    try { symlinkSync(from, to, 'junction'); made.push(to); } catch { /* sans dépendances, la compilation est simplement sautée */ }
  }
}
/** Retire les liens eux-mêmes, jamais ce qu'ils désignent. */
function unlink(tree: string): void {
  for (const path of links.get(tree) ?? []) try { if (lstatSync(path).isSymbolicLink()) unlinkSync(path); } catch { /* déjà remplacé ou retiré */ }
  links.delete(tree);
}

export interface Workspace {
  cwd: string;
  /** Écrit tous les changements dans un fichier, sans toucher au projet. */
  save(): Promise<{ files: string[]; patch?: string }>;
  /** Applique ce fichier au projet : tout, ou rien si le projet a changé entre-temps. */
  apply(patch: string): Promise<boolean>;
  /** Rapporte les changements dans le projet. Renvoie le chemin du patch s'il n'a pas pu être appliqué. */
  merge(): Promise<{ files: string[]; conflict?: string }>;
  /** Sauvegarde le travail en cours hors de la copie. Fait seul toutes les minutes. */
  checkpoint(): Promise<string | undefined>;
  remove(): Promise<void>;
}

/** Sauvegardes prises pendant le travail : elles survivent à une coupure de courant, contrairement aux copies dans /tmp. */
const patchesDir = () => join(HOME, 'patches');
const AUTO = /^unfinished-(\d+)-[a-z0-9]+\.json$/;
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
/** Travaux interrompus de ce projet (orch tué, ordinateur éteint) : chacun n'est signalé qu'une fois, le fichier reste. */
export async function unfinished(cwd: string): Promise<string[]> {
  const root = (await git(cwd, 'rev-parse', '--show-toplevel').catch(() => '')).trim(), found: string[] = [];
  let names: string[] = [];
  try { names = readdirSync(patchesDir()); } catch { return found; }
  for (const name of names) {
    const pid = Number(AUTO.exec(name)?.[1]), info = join(patchesDir(), name), patch = info.replace(/json$/, 'patch');
    if (!pid) continue;
    try {
      const { project, boot } = JSON.parse(readFileSync(info, 'utf8'));
      // Après un redémarrage, le même numéro peut appartenir à un autre programme.
      if (project !== root || (running(pid) && Math.abs(boot - bootTime()) < 60_000)) continue;
      if (existsSync(patch)) found.push(patch);
      rmSync(info);
    } catch { /* illisible : on n'y touche pas */ }
  }
  return found;
}
const bootTime = () => Date.now() - uptime() * 1000;

export async function isolate(cwd: string, tree0: string, project = cwd): Promise<Workspace> {
  const root = (await git(cwd, 'rev-parse', '--show-toplevel')).trim();
  // Git donne le vrai nom du dossier, pas toujours celui reçu : nom court sous Windows (RUNNER~1), /var lié à /private/var sur Mac.
  const inner = relative(realpathSync.native(root), realpathSync.native(cwd));
  // Commit temporaire, dans aucune branche : la copie contient aussi les changements non commités.
  const base = (await git(root, '-c', 'user.name=orch', '-c', 'user.email=orch@localhost', 'commit-tree', tree0, '-m', 'orch')).trim();
  const parent = mkdtempSync(join(tmpdir(), 'orch-'));
  leftovers.add(parent);
  const tree = join(parent, 'projet');
  await git(root, 'worktree', 'add', '--detach', '--quiet', tree, base);
  open.set(tree, root);
  await link(root, tree);
  mkdirSync(join(tree, inner), { recursive: true }); // dossier encore vide
  const owner = (await git(project, 'rev-parse', '--show-toplevel')).trim();
  const auto = join(patchesDir(), `unfinished-${process.pid}-${Math.random().toString(36).slice(2, 8)}.patch`), info = auto.replace(/patch$/, 'json');
  let last = tree0, busy: Promise<string | undefined> | undefined, closed = false;
  // Index à part (snapshot) : l'agent peut se servir de git dans sa copie pendant ce temps.
  const checkpoint = () => busy ??= (async () => {
    const now = await snapshot(tree);
    if (!now || closed) return undefined;
    if (now === last) return existsSync(auto) ? auto : undefined;
    const diff = await git(tree, 'diff', '--binary', base, now, ...ALL);
    if (closed) return undefined;
    if (!diff) { rmSync(auto, { force: true }); rmSync(info, { force: true }); last = now; return undefined; }
    mkdirSync(patchesDir(), { recursive: true });
    writeFileSync(`${auto}.tmp`, diff, { mode: 0o600 });
    renameSync(`${auto}.tmp`, auto);
    writeFileSync(info, JSON.stringify({ project: owner, boot: bootTime() }), { mode: 0o600 });
    last = now;
    return auto;
  })().catch(() => undefined).finally(() => { busy = undefined; });
  const timer = setInterval(checkpoint, 60_000);
  timer.unref();
  const save = async () => {
    await git(tree, 'add', '-A', ...ALL);
    // Comparé à la base : les commits faits par l'agent dans sa copie sont inclus.
    const files = (await git(tree, 'diff', '--cached', '--no-renames', '--name-only', '-z', base, ...ALL)).split('\0').filter(Boolean);
    if (!files.length) return { files };
    const dir = join(HOME, 'patches');
    mkdirSync(dir, { recursive: true });
    const patch = join(dir, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 6)}.patch`);
    writeFileSync(patch, await git(tree, 'diff', '--cached', '--binary', base, ...ALL), { mode: 0o600 });
    return { files, patch };
  };
  const apply = async (patch: string) => {
    try { await git(root, 'apply', '--whitespace=nowarn', patch); } catch { return false; }
    rmSync(patch);
    return true;
  };
  return {
    cwd: join(tree, inner), save, apply, checkpoint,
    async merge() {
      const { files, patch } = await save();
      return !patch || await apply(patch) ? { files } : { files, conflict: patch };
    },
    async remove() {
      clearInterval(timer);
      closed = true;
      await busy;
      for (const f of [auto, info]) rmSync(f, { force: true }); // fin normale : save() a déjà gardé ce qui devait l'être
      unlink(tree);
      await git(root, 'worktree', 'remove', '--force', tree).catch(() => {});
      open.delete(tree);
      rmSync(parent, { recursive: true, force: true });
    },
  };
}

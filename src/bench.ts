/** orch bench : nos propres épreuves pour les modèles qu'aucun benchmark public ne note (modèles gratuits d'OpenCode, noms internes).
 *  Chaque épreuve est une petite tâche dont le résultat se vérifie par programme, sans IA juge : un fichier qui passe ses tests,
 *  une ligne fautive trouvée, une page qui contient ce qui est demandé. Le résultat entre dans le journal comme un vrai essai :
 *  l'ordonnanceur s'en sert tout de suite (réussite, tokens), et `orch export` peut le partager.
 *  Les épreuves ne contiennent aucune donnée de l'utilisateur : on peut les donner sans risque à un modèle gratuit. */
import { spawnSync } from 'node:child_process';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Journal } from './journal.js';
import { launch, type Launch } from './runner.js';
import type { Config } from './config.js';
import { scoreFor } from './scores.js';
import { freeModels } from './models.js';
import type { Cli, Role, Route, Skill } from './types.js';

export interface Trial {
  name: string; role: Role; level: 1 | 2;
  files?: Record<string, string>;
  prompt: string;
  /** Épreuve de code : le fichier que le modèle doit écrire, la fonction à appeler, des cas (connus et tirés au hasard)
   *  et notre implémentation de référence. orch compare lui-même les résultats : le code de sortie ne compte pas. */
  code?: { file: string; fn: string; cases(): unknown[][]; reference(...args: unknown[]): unknown; same?(got: unknown, want: unknown): boolean };
  /** Pour les autres épreuves : réussi ou non d'après les fichiers laissés et la réponse, jamais d'après l'avis d'une IA. */
  passed?(dir: string, output: string): boolean;
}

export type Sandbox = 'bwrap' | 'docker';
const IMAGE = 'node:22-alpine';
let found: Sandbox | null | undefined;
let why = '';
/** Raison pour laquelle aucun bac à sable n'a pu démarrer (diagnostic). */
export const sandboxError = () => why;

/** bubblewrap sur liste blanche : /usr et les bibliothèques système, le programme node, le dossier de l'épreuve.
 *  Ni /home, ni /run (donc ni docker.sock ni la session), ni /etc, ni réseau, ni variables d'environnement. */
function bwrapArgs(dir: string): string[] {
  const args = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--ro-bind', '/usr', '/usr'];
  for (const p of ['/bin', '/sbin', '/lib', '/lib64', '/lib32']) {
    try {
      if (lstatSync(p).isSymbolicLink()) args.push('--symlink', readlinkSync(p), p);
      else args.push('--ro-bind', p, p);
    } catch { /* absent sur ce système */ }
  }
  return [...args, '--ro-bind', process.execPath, '/node', '--ro-bind', dir, '/work', '--chdir', '/work', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp'];
}

/** Un vrai bac à sable : sans réseau, sans les fichiers de l'utilisateur, sans ses variables d'environnement (donc sans ses clés). */
export function sandbox(): Sandbox | null {
  if (found !== undefined) return found;
  const dir = mkdtempSync(join(tmpdir(), 'orch-box-'));
  try {
    const b = spawnSync('bwrap', [...bwrapArgs(dir), '/node', '-e', 'process.exit(require("fs").existsSync("/home") ? 3 : 0)'], { timeout: 10_000, env: {}, encoding: 'utf8' });
    if (b.status === 0) return found = 'bwrap';
    why = `bwrap: ${(b.stderr || b.error?.message || `code ${b.status}`).trim()}`;
  } finally { rmSync(dir, { recursive: true, force: true }); }
  const d = spawnSync('docker', ['image', 'inspect', IMAGE], { stdio: 'ignore', timeout: 10_000 });
  if (d.status === 0) return found = 'docker';
  why += ` · docker: no ${IMAGE} image`;
  return found = null;
}

/** Lance un fichier du dossier dans le bac à sable, en lecture seule ; renvoie ce qu'il a écrit.
 *  Limites, pour qu'un code hostile ne sature pas la machine : 20 s de calcul, 256 Mo de mémoire pour node,
 *  16 Mo dans /tmp ; tout est tué net (SIGKILL) au bout du délai, conteneur compris. */
export function isolated(dir: string, file: string, box: Sandbox): string {
  const common = { encoding: 'utf8' as const, maxBuffer: 1_000_000, killSignal: 'SIGKILL' as const };
  if (box === 'bwrap') {
    const args = bwrapArgs(dir).flatMap(a => a === '--tmpfs' ? ['--size', String(16 << 20), '--tmpfs'] : [a]);
    const limit = spawnSync('prlimit', ['--version'], { stdio: 'ignore' }).status === 0 ? ['prlimit', '--cpu=20', `--fsize=${16 << 20}`, '--'] : [];
    const [cmd, ...rest] = [...limit, 'bwrap', ...args, '/node', '--max-old-space-size=256', file];
    const r = spawnSync(cmd!, rest, { ...common, timeout: 30_000, env: {} });
    return `${r.stdout ?? ''}${r.stderr ? `\n${r.stderr}` : ''}`;
  }
  const name = `orch-bench-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  try {
    const r = spawnSync('docker', ['run', '--rm', '--init', `--name=${name}`, '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--user=65534:65534', '--memory=256m', '--memory-swap=256m', '--cpus=1', '--pids-limit=64', '--tmpfs', '/tmp:size=16m',
      '-v', `${dir}:/work:ro`, '-w', '/work', IMAGE, 'timeout', '-s', 'KILL', '20', 'node', file],
      { ...common, timeout: 60_000, env: { PATH: process.env.PATH ?? '' } });
    return `${r.stdout ?? ''}${r.stderr ? `\n${r.stderr}` : ''}`;
  } finally { spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: 15_000 }); }
}

const MAX_FILE = 100_000;
/** Vérifie une épreuve de code dans un dossier neuf : seulement le fichier du modèle (fichier ordinaire, pas de lien)
 *  et notre propre script, qui écrit les résultats ; orch les compare à sa référence. */
export function checkCode(workDir: string, code: NonNullable<Trial['code']>, box: Sandbox): boolean {
  const source = join(workDir, code.file);
  let text: string;
  try {
    const st = lstatSync(source);
    if (!st.isFile() || st.size > MAX_FILE) return false;
    const fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { text = readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
  } catch { return false; }
  const cases = code.cases();
  const fresh = mkdtempSync(join(tmpdir(), 'orch-check-'));
  try {
    writeFileSync(join(fresh, code.file), text, { flag: 'wx' });
    writeFileSync(join(fresh, 'harness.mjs'), `const cases = ${JSON.stringify(cases)};
const m = await import('./${code.file}');
const out = cases.map(args => { try { return m.${code.fn}(...args); } catch { return { error: true }; } });
console.log('RESULT ' + JSON.stringify(out));`, { flag: 'wx' });
    chmodSync(fresh, 0o755); for (const f of readdirSync(fresh)) chmodSync(join(fresh, f), 0o644);
    const line = isolated(fresh, 'harness.mjs', box).split('\n').reverse().find(l => l.startsWith('RESULT '));
    if (!line) return false;
    const got = JSON.parse(line.slice(7)) as unknown[];
    return got.length === cases.length && cases.every((args, i) => (code.same ?? ((a, b) => JSON.stringify(a) === JSON.stringify(b)))(got[i], code.reference(...args)));
  } catch { return false; } finally { rmSync(fresh, { recursive: true, force: true }); }
}

const pick = <T>(a: T[]) => a[Math.floor(Math.random() * a.length)]!;
const slugRef = (t: unknown) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const totalRef = (items: unknown, coupon?: unknown) => {
  let sum = 0; for (const it of items as { price: number; qty: number }[]) sum += it.price * it.qty;
  if (coupon === 'TEN') sum *= 0.9;
  return Math.round(sum * 100) / 100;
};

export const TRIALS: Trial[] = [
  {
    name: 'write-function', role: 'logic', level: 1,
    files: { 'check.mjs': `import { slugify } from './slug.mjs';
const cases = [['Hello World', 'hello-world'], ['  Été à Dakar !  ', 'ete-a-dakar'], ['a--b__c', 'a-b-c'], ['', '']];
for (const [i, o] of cases) if (slugify(i) !== o) { console.error(i, '→', slugify(i), '≠', o); process.exit(1); }` },
    prompt: 'Create slug.mjs exporting a function slugify(text): lowercase, accents removed, every run of non-alphanumeric characters becomes one "-", no "-" at the start or end. check.mjs must pass with `node check.mjs`. Do not change check.mjs.',
    code: {
      file: 'slug.mjs', fn: 'slugify', reference: slugRef,
      // Cas connus, puis cas tirés au hasard au moment de vérifier : une réponse écrite en dur ne passe pas.
      cases: () => [['Hello World'], ['  Été à Dakar !  '], ['a--b__c'], [''],
        ...Array.from({ length: 6 }, () => [Array.from({ length: 4 + Math.floor(Math.random() * 4) }, () => pick(['Ça', 'va', ' ', '--', 'ÉLÈVE', 'x9', '!!', 'Noël', '_', 'Dakar'])).join(pick([' ', '-', '__', '']))])],
    },
  },
  {
    name: 'fix-bug', role: 'logic', level: 2,
    files: {
      'cart.mjs': `export function total(items, coupon) {
  let sum = 0;
  for (let i = 1; i < items.length; i++) sum += items[i].price * items[i].qty;
  if (coupon === 'TEN') sum = sum - 10 / 100;
  return Math.round(sum * 100) / 100;
}
`,
      'test.mjs': `import { total } from './cart.mjs';
const items = [{ price: 10, qty: 2 }, { price: 5.5, qty: 1 }];
const ok = total(items) === 25.5 && total(items, 'TEN') === 22.95 && total([]) === 0;
if (!ok) { console.error(total(items), total(items, 'TEN'), total([])); process.exit(1); }`,
    },
    prompt: 'test.mjs fails. Fix the bugs in cart.mjs so that `node test.mjs` passes ("TEN" means 10% off). Do not change test.mjs.',
    code: {
      file: 'cart.mjs', fn: 'total', reference: totalRef,
      // Un centime d'écart toléré : sum * 0.9 et sum - sum / 10 n'arrondissent pas toujours pareil.
      same: (got, want) => typeof got === 'number' && Math.abs(got - (want as number)) <= 0.011,
      cases: () => {
        const items = () => Array.from({ length: Math.floor(Math.random() * 5) }, () => ({ price: Math.round(Math.random() * 5000) / 100, qty: 1 + Math.floor(Math.random() * 4) }));
        return [[[{ price: 10, qty: 2 }, { price: 5.5, qty: 1 }]], [[{ price: 10, qty: 2 }, { price: 5.5, qty: 1 }], 'TEN'], [[]],
          ...Array.from({ length: 6 }, () => Math.random() < 0.5 ? [items(), 'TEN'] : [items()])];
      },
    },
  },
  {
    name: 'find-bug', role: 'review', level: 2,
    files: { 'paginate.js': `function paginate(items, page, size) {
  const pages = Math.ceil(items.length / size);
  if (page < 1) page = 1;
  if (page > pages) page = pages;
  const start = page * size;
  return { pages, items: items.slice(start, start + size) };
}
module.exports = { paginate };
` },
    prompt: 'Review paginate.js (pages are numbered from 1). Do not change any file. Answer with the number of the line that holds the bug, in the form LINE: <number>, then one sentence.',
    passed: (_dir, out) => /LINE:\s*5\b/i.test(out),
  },
  {
    name: 'small-edit', role: 'quick', level: 1,
    files: { 'config.json': '{\n  "name": "shop",\n  "port": 3000,\n  "debug": true\n}\n' },
    prompt: 'In config.json, set port to 8080 and debug to false. Keep the file valid JSON and change nothing else.',
    passed: dir => { try { const c = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')); return c.port === 8080 && c.debug === false && c.name === 'shop' && Object.keys(c).length === 3; } catch { return false; } },
  },
  {
    name: 'form-page', role: 'design', level: 1,
    prompt: 'Create index.html: a sign-up page with a form holding a required email field (type email), a password field of at least 8 characters (minlength), a label for each field, and a submit button. Plain HTML and CSS only, in that one file.',
    passed: dir => {
      if (!existsSync(join(dir, 'index.html'))) return false;
      const h = readFileSync(join(dir, 'index.html'), 'utf8').toLowerCase();
      return /<form[\s>]/.test(h) && /type=["']?email/.test(h) && /required/.test(h) && /type=["']?password/.test(h)
        && /minlength=["']?([89]|\d\d)/.test(h) && (h.match(/<label/g) ?? []).length >= 2 && /(type=["']?submit|<button)/.test(h);
    },
  },
];

/** Modèles sans note publique : ceux de vos CLI, et les gratuits d'OpenCode découverts. */
export function unrated(config: Config, available: Cli[]): Route[] {
  const routes: Route[] = [];
  for (const cli of available) for (const model of new Set(config.models[cli] ?? [])) if (model !== 'default' && !scoreFor(model)) routes.push({ cli, model });
  if (available.includes('opencode')) for (const model of freeModels()) if (!scoreFor(model) && !routes.some(r => r.cli === 'opencode' && r.model === model)) routes.push({ cli: 'opencode', model });
  return routes;
}

export interface TrialResult { route: Route; trial: string; ok: boolean; tokens?: number; ms: number; error?: string }

/** `skills` : pour mesurer un skill, la même épreuve se lance sans puis avec lui ; le journal garde lesquels ont servi. */
export async function runTrial(route: Route, trial: Trial, journal: Pick<Journal, 'record'> | undefined, start: Launch = launch, timeoutMs = 240_000, isolation: Sandbox | null = sandbox(), skills: Skill[] = []): Promise<TrialResult> {
  if (trial.code && !isolation) return { route, trial: trial.name, ok: false, ms: 0, error: 'skipped' };
  const dir = mkdtempSync(join(tmpdir(), 'orch-bench-'));
  const began = Date.now();
  let spent: { input: number; output: number } | undefined;
  try {
    for (const [name, text] of Object.entries(trial.files ?? {})) writeFileSync(join(dir, name), text);
    const read = skills.length ? `First read these skills and apply what is relevant:\n${skills.map(k => `- ${k.path}`).join('\n')}\n\n` : '';
    const r = await start(route, `${read}${trial.prompt}\nWork only in the current folder. Do not ask questions.`, {
      cwd: dir, readonly: false, auto: false, light: true, signal: new AbortController().signal, timeoutMs,
      ...(skills.length && { readable: skills.map(k => dirname(k.path)) }),
      onEvent(e) { if (e.type === 'usage') spent = { input: (spent?.input ?? 0) + e.spent.input, output: (spent?.output ?? 0) + e.spent.output }; },
    });
    const ok = r.ok && (trial.code ? checkCode(dir, trial.code, isolation!) : !!trial.passed?.(dir, r.output));
    const tokens = spent ? spent.input + spent.output : undefined;
    const ms = Date.now() - began;
    // Seul un essai mené à son terme dit quelque chose du modèle : une panne de la CLI, un quota, un nom de modèle refusé, non.
    if (r.ok) journal?.record(trial.role, `${route.cli}:${route.model}`, ok,
      { level: trial.level, skills: ['orch-bench', ...skills.map(k => k.name)], ms, ...(spent && { tokens, tokensIn: spent.input, tokensOut: spent.output }) });
    return { route, trial: trial.name, ok, ...(tokens !== undefined && { tokens }), ms, ...(!r.ok && { error: r.error || (r.limit ? 'quota' : 'failed') }) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

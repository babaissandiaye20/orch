import './setup.js';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ADAPTERS } from '../src/adapters.js';
import { Catalog } from '../src/catalog.js';
import { activePauses, DEFAULTS, pause, lift } from '../src/config.js';
import { interpret } from '../src/interpreter.js';
import type { Ask } from '../src/jev.js';
import { contextFrom, Journal } from '../src/journal.js';
import { adapterFrom, dismiss, join1, newcomers, registerClis } from '../src/clis.js';
import { look as openPage, chrome, target } from '../src/browser.js';
import { forAcp, forOpencode, serversFor, tryServer } from '../src/mcp.js';
import { findUpdates, newer } from '../src/updates.js';
import { doctorText, fileLines, mcpLines } from '../src/doctor.js';
import { loadTeam, parseMember, parseQuestions, runTeam, stages } from '../src/team.js';
import { protectable } from '../src/repo.js';
import { runHooks } from '../src/hooks.js';
import { heartbeat } from '../src/heartbeat.js';
import { analyse, isFollowUp } from '../src/local.js';
import { MAX_ROUNDS, runGoal } from '../src/follow.js';
import { changesBetween, parsePlan, parseRemaining, snapshot, touched } from '../src/parallel.js';
import { allowed, keyVariable, providerEnv, rate, saveKey, type ModelInfo } from '../src/providers.js';
import { backoff, isTransient, type Network } from '../src/resilience.js';
import { key, nodes, schedule, type State } from '../src/scheduler.js';
import { runWithFallback, type Launch, type RunOptions } from '../src/runner.js';
import { runRequest, type Env, type Hooks, type Options } from '../src/session.js';
import { listSessions, readSession, resumeArgs } from '../src/sessions.js';
import { parseDiff, wrap } from '../src/views.js';
import { parseVerdict } from '../src/supervisor.js';
import type { Decision } from '../src/types.js';

/** Git pour Windows écrit « \r\n » quand il copie un fichier : c'est son réglage d'usine, pas un changement d'orch. */
const text = (path: string) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
const folder = () => mkdtempSync(join(tmpdir(), 'orch-t-'));
const repo = () => { const d = folder(); git(d, 'init', '-q'); writeFileSync(join(d, 'a.txt'), 'a\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'init'); return d; };
const skill = (dir: string, name: string, description: string) => { mkdirSync(join(dir, name), { recursive: true }); writeFileSync(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n`); };
const good = (output: string) => ({ ok: true, output, error: '' });

function setup(cwd: string, start: Launch, decision: Partial<Decision>, available: Env['available'] = ['claude', 'kiro-cli', 'agy'], approve: Hooks['approve'] = async () => 'accept') {
  const notes: string[] = [], titles = new Set<string>(), asked: string[] = [];
  const env: Env = { cwd, config: DEFAULTS, catalog: new Catalog(':memory:'), dirs: [], available, start, beat: async () => ({ back: [], lost: [] }), memory: () => Infinity, page: async () => null,
    decide: async () => ({ role: 'logic', level: 2, skills: [], parallel: false, source: 'jev', ...decision }) };
  const run = (options: Options = {}, signal = new AbortController().signal) =>
    runRequest('demande', [], options, env, signal, { onNote: n => notes.push(n), onAgents: a => a.forEach(x => titles.add(x.title)), approve,
      permit: async p => { asked.push(`${p.tool} ${p.detail}`); return { allow: true }; } });
  return { run, notes, titles, env, asked };
}

test('chaque flux JSON est traduit en événements communs', () => {
  assert.deepEqual(ADAPTERS.claude.parse({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/x/a.ts' } }] } }), [{ type: 'activity', text: 'Read a.ts' }]);
  assert.deepEqual(ADAPTERS.agy.parse({ event: 'step_update', step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { parameters: { Path: '/x/a.ts' } } } }), [{ type: 'activity', text: 'read_file a.ts' }]);
  assert.deepEqual(ADAPTERS.opencode.parse({ type: 'tool_use', part: { tool: 'read', state: { input: { path: 'a.ts' } } } }), [{ type: 'activity', text: 'read a.ts' }]);
  assert.deepEqual(ADAPTERS['kiro-cli'].parse({ type: 'runFinished', data: { status: 'success', finalText: '42' } }), [{ type: 'final', text: '42' }]);
  assert.deepEqual(ADAPTERS['kiro-cli'].models!.parse('* auto   1.00x credits  M\n  glm-5   0.50x credits  G'), ['auto', 'glm-5']);
});

const state = (o: Partial<State> = {}): State => ({ available: ['claude', 'agy', 'kiro-cli', 'opencode'], pauses: {}, running: new Map(), success: new Map(), ...o });
const model = (id: string, o: Partial<ModelInfo> = {}): ModelInfo => ({ id, name: id, description: '', free: true, input: 0, output: 0, context: 1e6, reasoning: true, released: '', ...o });
const top = (role: 'quick' | 'logic', level: 1 | 2 | 3, s: State, config = DEFAULTS, store = {}) => { const [r] = schedule(nodes(config, store), { role, level, skills: [] }, s); return `${r!.node.cli}:${r!.node.model}`; };

test('ordonnanceur : difficulté, pauses, réussite observée et répartition', () => {
  assert.equal(top('quick', 1, state()), 'claude:haiku');
  assert.equal(top('logic', 3, state()), 'claude:opus');
  assert.match(top('logic', 3, state({ pauses: { claude: 1 } })), /^(kiro-cli|agy):/);
  assert.match(top('logic', 2, state({ running: new Map([['claude', 1]]) })), /^kiro-cli:/);
  assert.doesNotMatch(top('logic', 2, state({ running: new Map([['claude', 1]]) })), /^claude:/);
  assert.match(top('logic', 2, state({ success: new Map([['claude:sonnet', 0.3]]) })), /^kiro-cli:/);
  assert.deepEqual(schedule(nodes(DEFAULTS, {}), { role: 'logic', level: 2, skills: [] }, state({ available: [] })), []);
});

test('providers : gratuits seulement par défaut, prix plafonné, pause par provider', async () => {
  const models = await rate([model('openrouter/a:free'), model('openrouter/cher', { free: false, output: 90 }), model('openrouter/payant', { free: false, output: 3 })], null);
  assert.deepEqual(allowed(models, false, 15).map(m => m.id), ['openrouter/a:free']);
  assert.deepEqual(allowed(models, true, 15).map(m => m.id), ['openrouter/a:free', 'openrouter/payant']);
  const config = { ...DEFAULTS, providers: { openrouter: { paid: false, first: true } } }, store = { openrouter: models };
  assert.equal(top('logic', 2, state(), config, store), 'opencode:openrouter/a:free');
  assert.equal(top('logic', 2, state({ pauses: { 'opencode:openrouter/*': 1 } }), config, store), 'claude:sonnet');
  assert.equal(top('logic', 2, state(), DEFAULTS, store), 'claude:sonnet');
});

test('clés : gardées dans un fichier privé, transmises par l’environnement, jamais celle de Jev', () => {
  saveKey('GROQ_API_KEY', 'secret'); saveKey('TYPESAFE_API_KEY', 'jev');
  assert.deepEqual(providerEnv(), { GROQ_API_KEY: 'secret' });
  if (process.platform !== 'win32') assert.equal(statSync(join(process.env.ORCH_HOME!, 'keys.json')).mode & 0o777, 0o600);
  saveKey('GROQ_API_KEY', null); saveKey('TYPESAFE_API_KEY', null);
  assert.deepEqual(providerEnv(), {});
  assert.equal(keyVariable(['AZURE_RESOURCE_NAME', 'AZURE_API_KEY']), null);
});

test('un skill lié dans plusieurs CLI garde la liste de celles qui le voient', () => {
  const root = folder(), claude = join(root, '.claude/skills'), kiro = join(root, '.kiro/skills'), c = new Catalog(':memory:');
  skill(claude, 'a', 'x'); skill(kiro, 'a', 'x');
  c.sync([claude, kiro]);
  assert.deepEqual(c.list([claude, kiro]).map(s => [s.name, s.clis!.sort()]), [['a', ['claude', 'kiro-cli', 'opencode']]]);
});

test('sans Jev : l’IA de l’utilisateur comprend, sinon analyse locale ; les skills viennent quand même', async () => {
  const dir = folder(), c = new Catalog(':memory:');
  skill(dir, 'threejs-scenes', 'Build 3D scenes with Three.js and WebGL'); skill(dir, 'sql-design', 'Design SQL database schemas'); skill(dir, 'cooking', 'Recipes and cooking tips');
  await c.refresh([dir], null);
  const ai = await interpret({ task: '3Dシーンのページ', dirs: [dir], think: async () => 'Voici {"role":"design","level":3,"parallel":false,"facets":{"3d":"three.js scene webgl","inconnu":"x"}}' }, c, DEFAULTS, null);
  assert.deepEqual([ai.source, ai.role, ai.level, ai.skills.map(s => s.name)], ['ai', 'design', 3, ['threejs-scenes']]);
  for (const think of [async () => 'je ne sais pas', async () => { throw new Error('panne'); }]) {
    const local = await interpret({ task: 'page avec une scène 3D', dirs: [dir], think }, c, DEFAULTS, null);
    assert.deepEqual([local.source, local.role, local.skills.map(s => s.name)], ['local', 'design', ['threejs-scenes']]);
  }
  skill(dir, 'full-text-search', 'Search text in a vector index'); await c.refresh([dir], null);
  assert.deepEqual((await interpret({ task: 'page 3D avec du text', dirs: [dir] }, c, DEFAULTS, null)).skills.map(s => s.name), ['threejs-scenes']);
  let asked = 0;
  assert.equal((await interpret({ task: 'rename foo to bar', dirs: [dir], think: async () => { asked++; return ''; } }, c, DEFAULTS, null)).level, 1);
  assert.equal(asked, 0);
});

test('une seule CLI installée : contrôle par un autre modèle, et c’est dit', async () => {
  const d = repo(), judges: string[] = [];
  const { run } = setup(d, async (r, p, o) => { if (p.startsWith('You are the supervisor')) { judges.push(r.model); return good('{"ok": true, "problems": []}'); } writeFileSync(join(o.cwd, 'b'), '1'); return good('x'); }, {}, ['claude']);
  assert.match((await run()).output, /✓ Verified by claude[\s\S]*same CLI/);
  assert.notEqual(judges[0], 'sonnet');
});

test('la réussite observée est mesurée par type de tâche', () => {
  const j = new Journal(folder(), join(folder(), 'j.db'));
  for (let i = 0; i < 6; i++) j.record('logic', 'x:y', false);
  assert.ok(j.success('logic').get('x:y')!.rate < 0.4);
  assert.equal(j.success('design').size, 0);
});

test('catalogue : ajout par n’importe quelle CLI, mise à jour, retrait', () => {
  const claude = folder(), kiro = folder(), c = new Catalog(':memory:');
  skill(claude, 'un', 'premier');
  assert.deepEqual(c.sync([claude, kiro]), { added: 1, removed: 0 });
  skill(kiro, 'deux', '"scènes 3D"');
  assert.deepEqual(c.sync([claude, kiro]), { added: 1, removed: 0 });
  assert.equal(c.search([claude, kiro], '3d')[0]!.description, 'scènes 3D');
  rmSync(join(claude, 'un'), { recursive: true });
  assert.deepEqual(c.sync([claude, kiro]), { added: 0, removed: 1 });
  assert.deepEqual(c.list([claude, kiro]).map(s => s.name), ['deux']);
});

test('un skill par aspect de la demande ; sans Jev, repli par mots-clés', async () => {
  const dir = folder(), c = new Catalog(':memory:');
  skill(dir, 'verre', 'style'); skill(dir, 'scene', '3d'); skill(dir, 'autre-3d', '3d');
  // Première utilisation : la demande arrive avant que le catalogue soit rangé.
  void c.refresh([dir], async (_s, q) => { await new Promise(r => setTimeout(r, 50)); return Object.fromEntries(Object.keys(q).map(k => [k, { choice: 'visual' }])); });
  const ask: Ask = async (_s, q) => Object.fromEntries(Object.entries(q).map(([id, x]) => {
    if (id === 'role') return [id, { choice: 'design' }];
    if (x.type === 'score') return [id, { score: 1 }];
    if (x.type === 'noul') return [id, { noul: id === 'need_style' || id === 'need_3d' ? 0.9 : /Aspect: a visual.*Skill verre|Aspect: 3D.*Skill (scene|autre)/.test(x.instructions) ? 0.9 : 0.1 }];
    return [id, { probabilities: { verre: 0.4, scene: 0.35, 'autre-3d': 0.25 } }];
  }));
  const d = await interpret({ task: 'x', dirs: [dir] }, c, DEFAULTS, ask);
  assert.deepEqual(d.skills.map(s => s.name).sort(), ['scene', 'verre']);
  const down = await interpret({ task: 'corrige la faute', dirs: [dir] }, c, DEFAULTS, async () => { throw new Error('réseau'); });
  assert.equal(down.role, 'quick');
  assert.match(down.warning!, /réseau/);
});

test('une demande explicite de travail à plusieurs est comprise, même avec des fautes', () => {
  for (const s of ['fais la page tu peut ce travaille parallement', 'fais ça en parallèle', 'utilise plusieurs ia', 'do both at the same time']) assert.equal(analyse(s).parallel, true, s);
  assert.equal(analyse('corrige le bug de login').parallel, false);
});

test('découpage refusé si deux sous-tâches touchent les mêmes fichiers', () => {
  const s = (...files: string[][]) => 'Voici : ' + JSON.stringify(files.map((f, i) => ({ title: `t${i}`, task: 'x', files: f })));
  assert.equal(parsePlan(s(['web/'], ['api/a.ts']), 4).parts.length, 2);
  assert.equal(parsePlan(s(['src'], ['src/a.ts']), 4).parts.length, 0);
  assert.equal(parsePlan('je ne peux pas', 4).parts.length, 0);
});

test('photo du projet : voit les fichiers non commités sans toucher à l’index', async () => {
  const d = repo();
  writeFileSync(join(d, 'nouveau.txt'), 'x\n');
  const status = git(d, 'status', '--porcelain'), before = await snapshot(d);
  writeFileSync(join(d, 'nouveau.txt'), 'y\n');
  assert.deepEqual((await changesBetween(d, before, await snapshot(d))).files, ['nouveau.txt']);
  assert.equal(git(d, 'status', '--porcelain'), status);
  const several = folder(); mkdirSync(join(several, 'p/.git'), { recursive: true });
  assert.equal(await snapshot(several), null); // plusieurs projets : pas de copie

});

test('bascule : quota mis en pause, la CLI suivante reçoit ce qui a été fait', async () => {
  const prompts: string[] = [];
  const start: Launch = async (r, prompt, o) => {
    prompts.push(prompt);
    if (r.cli === 'claude') { o.onEvent({ type: 'activity', text: 'Edit virement.ts' }); return { ok: false, output: '', error: 'limit', limit: { global: false, key: 'claude:test-m', until: Date.now() + 9999 } }; }
    return good('fait');
  };
  const options: RunOptions = { cwd: '.', readonly: false, auto: false, signal: new AbortController().signal, timeoutMs: 1000, onEvent() {} };
  const r = await runWithFallback([{ cli: 'claude', model: 'test-m' }, { cli: 'agy', model: 'x' }], 'p', { ...options, onRoute() {}, onFailure() {} }, start);
  assert.equal(r.route.cli, 'agy');
  assert.match(prompts[1]!, /Edit virement\.ts/);
  assert.ok(activePauses()['claude:test-m']);
  pause('claude:test-m', 0);
});

test('plusieurs agents : copies séparées, changements réunis, travail non commité gardé', async () => {
  const d = repo();
  writeFileSync(join(d, 'encours.txt'), 'à moi\n');
  let busy = 0, peak = 0;
  const start: Launch = async (_r, prompt, o) => {
    if (prompt.startsWith('You are the planner')) return good('[{"title":"page","task":"PAGE","files":["page.html"]},{"title":"script","task":"SCRIPT","files":["save.sh"]}]');
    if (prompt.startsWith('You are the supervisor')) return good('{"ok": true, "problems": []}');
    assert.notEqual(o.cwd, d);
    assert.ok(existsSync(join(o.cwd, 'encours.txt')));
    peak = Math.max(peak, ++busy);
    // Attend l'autre agent (10 s au plus) : sur une machine chargée, sa copie met plus de 100 ms à être prête.
    for (let i = 0; i < 200 && peak < 2; i++) await new Promise(r => setTimeout(r, 50));
    writeFileSync(join(o.cwd, /Task:\nPAGE/.test(prompt) ? 'page.html' : 'save.sh'), 'ok\n');
    busy--;
    return good('fait');
  };
  const { run } = setup(d, start, { parallel: true });
  const r = await run();
  assert.equal(peak, 2);
  assert.deepEqual(r.files, ['page.html', 'save.sh']);
  assert.equal(text(join(d, 'encours.txt')), 'à moi\n');
  assert.equal(git(d, 'worktree', 'list').trim().split('\n').length, 1);
});

test('peu de mémoire : une réserve est laissée à l’ordinateur, les agents passent un par un', async () => {
  const d = repo();
  let busy = 0, peak = 0;
  const start: Launch = async (_r, prompt, o) => {
    if (prompt.startsWith('You are the planner')) return good('[{"title":"page","task":"PAGE","files":["page.html"]},{"title":"script","task":"SCRIPT","files":["save.sh"]}]');
    if (prompt.startsWith('You are the supervisor')) return good('{"ok": true, "problems": []}');
    peak = Math.max(peak, ++busy);
    await new Promise(r => setTimeout(r, 300));
    writeFileSync(join(o.cwd, /Task:\nPAGE/.test(prompt) ? 'page.html' : 'save.sh'), 'ok\n');
    busy--;
    return good('fait');
  };
  const { run, env } = setup(d, start, { parallel: true });
  env.memory = () => 3 * 2 ** 30;
  const r = await run();
  assert.equal(peak, 1);
  assert.deepEqual(r.files, ['page.html', 'save.sh']);
});

test('superviseur : une autre CLI contrôle, renvoie corriger, puis valide', async () => {
  const d = repo(), judges: string[] = [];
  const start: Launch = async (r, prompt, o) => {
    if (prompt.startsWith('You are the supervisor')) {
      judges.push(r.cli);
      return good(/return 42/.test(prompt) ? '{"ok": false, "problems": ["calc.js:1 — valeur codée en dur"]}' : 'Bien.\n{"ok": true, "problems": []}');
    }
    writeFileSync(join(o.cwd, 'calc.js'), prompt.includes('valeur codée en dur') ? 'return a + b\n' : 'return 42\n');
    return good('fait, tous les tests passent');
  };
  const { run } = setup(d, start, {});
  assert.match((await run()).output, /✓ Verified by kiro-cli .*after a fix/);
  assert.deepEqual(judges, ['kiro-cli', 'kiro-cli']);
});

test('un contrôle sans verdict lisible n’est jamais présenté comme réussi', async () => {
  assert.equal(parseVerdict('Tout va bien !'), null);
  assert.deepEqual(parseVerdict('{"ok": true, "problems": ["un souci"]}'), { ok: false, problems: ['un souci'] });
  const d = repo();
  const { run } = setup(d, async (_r, p, o) => { if (p.startsWith('You are the supervisor')) return good('ok super'); writeFileSync(join(o.cwd, 'b'), '1'); return good('x'); }, {});
  assert.match((await run()).output, /⚠ .*no clear verdict/);
});

test('copie protégée : le projet ne change qu’après l’accord ; refus gardé, correction demandée, plan sans écriture', async () => {
  const d = repo(), seen: string[] = [];
  const writes: Launch = async (_r, p, o) => { assert.notEqual(o.cwd, d); if (p.startsWith('You are the supervisor')) return good('{"ok": true, "problems": []}'); writeFileSync(join(o.cwd, 'a.txt'), p.includes('mets b') ? 'b\n' : 'x\n'); return good('fait'); };
  const refuse = await setup(d, writes, {}, undefined, async c => { seen.push(c.diff); assert.equal(text(join(d, 'a.txt')), 'a\n'); return 'refuse'; }).run();
  assert.match(seen[0]!, /\+x/);
  assert.equal(text(join(d, 'a.txt')), 'a\n');
  assert.deepEqual(refuse.files, []);
  git(d, 'apply', '--check', /git apply "(.+)"/.exec(refuse.output)![1]!);
  let turn = 0;
  await setup(d, writes, {}, undefined, async () => turn++ ? 'accept' : { fix: 'mets b' }).run();
  assert.equal(turn, 2);
  assert.equal(text(join(d, 'a.txt')), 'b\n');
  const outside = setup(d, async (_r, p, o) => { if (!p.startsWith('You are the supervisor')) { writeFileSync(join(d, 'dehors.txt'), '1'); writeFileSync(join(o.cwd, 'c.txt'), '1'); } return good('{"ok": true, "problems": []}'); }, {});
  await outside.run();
  assert.ok(outside.notes.some(n => n.includes('dehors.txt')));
  let readonly = false;
  await setup(d, async (_r, p, o) => { readonly = o.readonly && p.includes('PLAN MODE'); return good('1. …'); }, {}).run({ mode: 'plan' });
  assert.ok(readonly);
  assert.equal(git(d, 'worktree', 'list').trim().split('\n').length, 1);
});

test('battement de cœur : une IA revenue reprend, une IA muette ou un modèle disparu est écarté', async () => {
  for (const k of Object.keys(activePauses())) lift(k);
  pause('claude', Date.now() + 9e6);
  const asked: string[] = [];
  const beat = () => heartbeat(DEFAULTS, ['claude', 'kiro-cli', 'agy'], {
    free: async c => c === 'agy' ? null : ['qwen3-coder-next'],
    real: async r => { asked.push(r.cli); return { ok: r.cli === 'claude', error: '' }; } });
  const first = await beat();
  assert.deepEqual(asked, ['claude']);
  assert.deepEqual(first, { back: ['claude'], lost: first.lost });
  assert.deepEqual(first.lost.sort(), ['agy', 'kiro-cli:claude-sonnet-4.5']);
  assert.equal('claude' in activePauses(), false);
  assert.deepEqual((await beat()).lost.filter(k => !k.startsWith('claude')), []); // déjà signalé
  for (const k of Object.keys(activePauses())) lift(k);
});

test('« continue » reprend la dernière vraie demande, ou le dit quand il n’y en a pas', async () => {
  for (const s of ['voila contiue', 'continue', 'retest claude est disponow', 'ok reprends']) assert.ok(isFollowUp(s), s);
  for (const s of ['continue sigap la page comptable', 'teste le login', 'ok']) assert.ok(!isFollowUp(s), s);
  const seen: string[] = [], prompts: string[] = [];
  const env: Env = { cwd: repo(), config: DEFAULTS, catalog: new Catalog(':memory:'), dirs: [], available: ['claude'], beat: async () => ({ back: [], lost: [] }),
    start: async (_r, p) => { prompts.push(p); return good('ok'); },
    decide: async i => { seen.push(i.task); return { role: 'logic', level: 1, skills: [], parallel: false, source: 'jev' }; } };
  const go = (history: { task: string; by: string; output: string; files: string[] }[]) => runRequest('continue', history, {}, env, new AbortController().signal, { onNote() {}, onAgents() {}, approve: async () => 'accept' });
  await assert.rejects(go([]), /Continue what/);
  await go([{ task: 'ajoute la page login', by: 'x', output: '', files: [] }, { task: 'voila contiue', by: 'x', output: '', files: [] }]);
  assert.match(seen[0]!, /^ajoute la page login/);
  assert.match(prompts[0]!, /Files of the project:\na\.txt/);
});

test('une simple note : ni compilation ni superviseur', async () => {
  let calls = 0;
  const r = await setup(repo(), async (_r, p, o) => { if (p.startsWith('You are the planner')) return good('[]'); calls++; writeFileSync(join(o.cwd, 'note.md'), 'x'); return good('noté'); }, {}).run();
  assert.equal(calls, 1);
  assert.deepEqual(r.files, ['note.md']);
});

test('arrêt en plein travail : projet intact, travail commencé récupérable', async () => {
  const d = repo(), c = new AbortController();
  const s = setup(d, async (_r, _p, o) => { writeFileSync(join(o.cwd, 'n.txt'), '1\n'); c.abort(); return good('x'); }, {});
  await assert.rejects(s.run({}, c.signal));
  assert.equal(existsSync(join(d, 'n.txt')), false);
  assert.ok(s.notes.some(n => n.includes('.patch')));
});

test('compilation réelle : l’erreur de l’agent est renvoyée, node_modules reste hors du changement', async () => {
  const d = repo();
  writeFileSync(join(d, 'package.json'), JSON.stringify({ scripts: { build: 'node --check a.js' } }));
  writeFileSync(join(d, 'a.js'), 'let a = 1\n');
  writeFileSync(join(d, '.gitignore'), 'node_modules/\n');
  mkdirSync(join(d, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(d, 'node_modules', 'dep', 'x'), '1');
  git(d, 'add', '-A'); git(d, 'commit', '-qm', 'js');
  const prompts: string[] = [];
  const s = setup(d, async (_r, p, o) => {
    assert.ok(existsSync(join(o.cwd, 'node_modules', 'dep', 'x')));
    prompts.push(p); writeFileSync(join(o.cwd, 'a.js'), prompts.length > 1 ? 'let a = 2\n' : 'let = = 2\n'); return good('compile parfaitement');
  }, { level: 1 });
  const r = await s.run();
  assert.ok(s.asked.some(a => a.startsWith('check npm run build')), 'on demande avant de lancer le code écrit par l’agent');
  assert.match(prompts[1]!, /Failed: npm run build/);
  assert.deepEqual(r.files, ['a.js']);
  assert.equal(text(join(d, 'a.js')), 'let a = 2\n');
  assert.ok(existsSync(join(d, 'node_modules', 'dep', 'x')));
  // « accepter les changements » demande aussi ; un « toujours » vaut pour le projet, même dans une nouvelle demande.
  writeFileSync(join(d, 'a.js'), 'let a = 1\n'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'reset', '--allow-empty');
  const session = new Set<string>(); // même session d'orch pour les deux demandes
  const edit = (remember: boolean) => { const e = setup(d, async (_r, _p, o) => { writeFileSync(join(o.cwd, 'a.js'), `let a = ${Math.random()}\n`); return good('ok'); }, { level: 1 });
    e.env.cwd = d; e.env.rules = session; const asked: string[] = [];
    return { e, run: () => runRequest('demande', [], { mode: 'edits' }, e.env, new AbortController().signal, { onNote: n => e.notes.push(n), onAgents: () => {}, approve: async () => 'accept',
      permit: async p => { asked.push(p.tool); return { allow: true, remember }; } }), asked }; };
  const first = edit(true); await first.run();
  assert.ok(first.asked.includes('check'), 'mode accepter : on demande avant de lancer le code de l’agent');
  const second = edit(false); await second.run();
  assert.ok(!second.asked.includes('check'), '« toujours » retenu pour la session');
  assert.ok(second.e.notes.some(n => /npm run build/.test(n)), 'la vérification a lieu');
  // L'agent change package.json : l'accord ne vaut plus, on redemande.
  const third = setup(d, async (_r, _p, o) => { writeFileSync(join(o.cwd, 'package.json'), JSON.stringify({ scripts: { build: 'node --check a.js' }, x: Math.random() })); writeFileSync(join(o.cwd, 'a.js'), 'let a = 9\n'); return good('ok'); }, { level: 1 });
  await third.run({ mode: 'edits' });
  assert.ok(third.asked.some(a => a.startsWith('check')), 'package.json modifié : on redemande');
});

test('diff : un bloc par fichier, droits et binaires signalés, séquences du terminal neutralisées', () => {
  const files = parseDiff('diff --git a/a b/a\nindex 1..2 100644\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755\n');
  assert.deepEqual(files.map(f => [f.file, f.added, f.removed, f.lines.length]), [['a', 1, 1, 3], ['run.sh', 0, 0, 2]]);
  assert.deepEqual(wrap([{ text: '\x1b[2Jabcd\x07' }], 2).map(l => l.text), ['ab', 'cd']);
});

test('sessions des CLI : titre, dossier, messages ; les lancements automatiques sont cachés', () => {
  const home = folder(), put = (path: string, ...lines: object[]) => { mkdirSync(join(home, path, '..'), { recursive: true }); writeFileSync(join(home, path), lines.map(l => JSON.stringify(l)).join('\n')); };
  const user = (text: string, entrypoint = 'cli') => ({ type: 'user', cwd: '/p', entrypoint, message: { content: text } });
  put('.claude/projects/p/a.jsonl', user('bonjour <system-reminder>caché</system-reminder>'), { type: 'assistant', message: { content: [{ type: 'text', text: 'salut' }] } }, { type: 'ai-title', aiTitle: 'Premier contact' });
  put('.claude/projects/p/b.jsonl', user('robot', 'sdk-cli'));
  put('.kiro/sessions/w/sess_1/session.json', { id: 'sess_1', title: 'New Session', workspacePaths: ['/k'], lastModifiedAt: '2026-01-01T00:00:00Z' });
  put('.kiro/sessions/w/sess_1/messages.jsonl', { payload: { type: 'user', content: 'aide-moi' } });
  put('.kiro/sessions/w/sess_2/session.json', { id: 'sess_2', title: 'Check', workspacePaths: ['/k'], lastModifiedAt: '2026-01-01T00:00:00Z' });
  put('.kiro/sessions/w/sess_2/messages.jsonl', { payload: { type: 'user', content: 'You are the supervisor: check' } });
  const { sessions, errors } = listSessions(['claude', 'kiro-cli', 'agy'], home);
  assert.deepEqual(errors, []);
  assert.deepEqual(sessions.map(s => [s.cli, s.id, s.title, s.cwd]), [['claude', 'a', 'Premier contact', '/p'], ['kiro-cli', 'sess_1', 'aide-moi', '/k']]);
  assert.deepEqual(readSession(sessions[0]!), [{ who: 'user', text: 'bonjour' }, { who: 'ai', text: 'salut' }]);
  assert.deepEqual(resumeArgs(sessions[1]!), ['chat', '--resume-id', 'sess_1']);
});

test('mémoire séparée par projet et transmise aux agents', () => {
  const file = join(folder(), 'j.db'), a = folder(), b = folder();
  new Journal(a, file).add({ task: 'ajoute le virement', by: 'claude (opus)', output: 'fait', files: ['v.ts'] });
  assert.match(contextFrom(new Journal(a, file).last()), /ajoute le virement[\s\S]*claude \(opus\).*v\.ts/);
  assert.equal(new Journal(b, file).last().length, 0);
});

test('historique : un dossier ne voit que ses demandes, sans git', () => {
  const a = mkdtempSync(join(tmpdir(), 'orch-t-')), b = mkdtempSync(join(tmpdir(), 'orch-t-'));
  const j = new Journal(a, ':memory:'), turn = (task: string) => ({ task, by: 'x', output: '', files: [] });
  j.add(turn('a1')); j.add(turn('a2')); j.open(b); j.add(turn('b1'));
  assert.deepEqual(j.recent(realpathSync.native(a)).map(x => x.task), ['a2', 'a1']);
  assert.deepEqual(j.folders().map(f => [f.dir, f.count]).sort(), [[realpathSync.native(a), 2], [realpathSync.native(b), 1]].sort());
  j.close(); [a, b].forEach(d => rmSync(d, { recursive: true }));
});

test('suite : la liste REMAINING est lue, et rien n’est inventé sans elle', () => {
  assert.deepEqual(parseRemaining('Fait.\n\n**REMAINING:**\n- écran liste\n2. tests'), { text: 'Fait.', steps: ['écran liste', 'tests'] });
  assert.deepEqual(parseRemaining('Fini, rien ne reste.').steps, []);
  assert.deepEqual(parseRemaining('Ok\nREMAINING:\n- none').steps, []);
  assert.deepEqual(parsePlan('{"now":[{"title":"a","task":"a","files":["a"]},{"title":"b","task":"b","files":["b"]}],"later":["c"]}', 4).later, ['c']);
});

test('suite : enchaîne après accord, s’arrête quand il faut', async () => {
  const go = async (rounds: { files?: string[]; next?: string[]; stop?: boolean }[], waiting = false) => {
    const tasks: string[] = [];
    await runGoal('but', () => [], () => ({}), {} as Env, new AbortController().signal, { onAgents() {}, onNote() {}, approve: async () => 'accept', onRound: task => { tasks.push(task); }, waiting: () => waiting },
      async () => ({ output: '', by: 'x', files: ['f'], ...(rounds.shift() ?? {}) }));
    return tasks;
  };
  const done = await go([{ next: ['deux', 'trois'] }, { next: ['trois'] }, {}]);
  assert.equal(done.length, 3);
  assert.match(done[1]!, /^but[\s\S]*1\. deux\n2\. trois$/);
  assert.equal((await go([{ next: ['a'], stop: true }])).length, 1, 'refus');
  assert.equal((await go([{ next: ['a'] }, { next: ['a'] }, {}])).length, 2, 'même liste');
  assert.equal((await go([{ next: ['a'], files: [] }, { next: ['b'], files: [] }, {}])).length, 2, 'rien ne change');
  assert.equal((await go([{ next: ['a'] }], true)).length, 1, 'nouvelle demande écrite');
  assert.equal((await go(Array.from({ length: 20 }, (_, i) => ({ next: [`${i}`] })))).length, MAX_ROUNDS);
});

test('rotation : toutes les IA travaillent, mais le difficile reste à la meilleure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-t-')), j = new Journal(dir, ':memory:'), cluster = nodes(DEFAULTS, {}, ['opencode/x-free']), seen = new Map<string, number>();
  const pick = (level: 2 | 3) => schedule(cluster, { role: 'logic', level, skills: [] }, { available: DEFAULTS.enabled, pauses: {}, running: new Map(), success: new Map(), used: j.used() })[0]!.node;
  for (let i = 0; i < 30; i++) { const n = pick(2); j.record('logic', `${n.cli}:${n.model}`, true); seen.set(n.cli, (seen.get(n.cli) ?? 0) + 1); }
  assert.deepEqual([...seen.keys()].sort(), ['agy', 'claude', 'kiro-cli', 'opencode'], JSON.stringify([...seen]));
  assert.equal(pick(3).cli, 'claude');
  assert.ok(cluster.some(n => n.model === 'opencode/x-free'));
  j.close(); rmSync(dir, { recursive: true });
});

test('tokens et fichiers : lus dans chaque format', async () => {
  const s = (cli: 'claude' | 'opencode' | 'kiro-cli' | 'agy', d: object) => ADAPTERS[cli].parse(d).flatMap(e => e.type === 'usage' ? [e.spent] : [])[0];
  assert.deepEqual(s('claude', { type: 'result', result: 'x', usage: { input_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 5, output_tokens: 4 } }), { input: 10, cached: 5, output: 4, credits: 0 });
  assert.deepEqual(s('opencode', { type: 'step_finish', part: { tokens: { input: 7, output: 1, reasoning: 1, cache: { read: 3, write: 0 } } } }), { input: 10, cached: 3, output: 2, credits: 0 });
  assert.deepEqual(s('agy', { event: 'result', result: { status: 'SUCCESS', usage: { input_tokens: 9, cache_read_tokens: 4, output_tokens: 2 } } }), { input: 9, cached: 4, output: 2, credits: 0 });
  assert.equal(s('kiro-cli', { data: { update: { _meta: { kiro: { kind: 'turn_completion', promptTurnSummaries: [{ unit: 'credit', usage: 0.5 }] } } } } })!.credits, 0.5);
  const dir = mkdtempSync(join(tmpdir(), 'orch-t-')), git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir });
  git('init', '-q'); writeFileSync(join(dir, 'a'), '1'); writeFileSync(join(dir, 'b'), '1'); git('add', '-A'); git('commit', '-qm', 'i');
  writeFileSync(join(dir, 'a'), '2'); rmSync(join(dir, 'b')); writeFileSync(join(dir, 'c d'), '1');
  assert.deepEqual((await touched(dir)).sort(), ['+ c d', '~ a', '− b'].sort());
  rmSync(dir, { recursive: true });
});

test('résilience : réessaie, attend internet, puis change d’IA', async () => {
  const options: RunOptions = { cwd: '.', readonly: false, auto: false, signal: new AbortController().signal, timeoutMs: 1000, onEvent() {} };
  const go = async (errors: string[], up: boolean[] = []) => {
    const used: string[] = [], prompts: string[] = [], waits: number[] = [], notes: string[] = [], graded: boolean[] = [];
    const net: Network = { online: async () => up.shift() ?? true, sleep: async ms => { waits.push(ms); } };
    const r = await runWithFallback([{ cli: 'claude', model: 'net-a' }, { cli: 'agy', model: 'net-b' }], 'p', { ...options, onRoute() {}, onFailure() {}, onWait: n => notes.push(n), onResult: (_r, _ok, skip) => graded.push(skip) },
      async (route, prompt) => { used.push(route.cli); prompts.push(prompt); const error = errors.shift(); return error ? { ok: false, output: '', error } : good('ok'); }, net);
    const paused = 'claude:net-a' in activePauses(); lift('claude:net-a');
    return { used, prompts, waits, notes, graded, paused, by: r.route.cli };
  };
  const blip = await go(['API Error: 529 overloaded']);
  assert.deepEqual([blip.used, blip.waits.length, blip.paused], [['claude', 'claude'], 1, false]);
  assert.match(blip.prompts[1]!, /do not redo/);
  const down = await go(['fetch failed', 'fetch failed', 'fetch failed']);
  assert.deepEqual([down.used, down.paused, down.graded], [['claude', 'claude', 'claude', 'agy'], true, [true, false]]);
  const cut = await go(['getaddrinfo ENOTFOUND api'], [false, false, false, true]);
  assert.deepEqual([cut.used, cut.waits.length, cut.notes.length, cut.paused], [['claude', 'claude'], 2, 2, false]);
  assert.deepEqual((await go(['syntax error'])).used, ['claude', 'agy'], 'une vraie erreur ne se réessaie pas');
  assert.ok(backoff(0, () => 0) >= 1000 && backoff(9, () => 1) <= 30_000);
  assert.ok(!isTransient('le test a échoué'));
});

test('CLI ajoutable : fiche, proposition, essai avant l’entrée, refus retenu', async () => {
  const a = adapterFrom({ args: ['exec'], write: ['-s', 'w', '-'], readonly: ['-s', 'r', '-'], model: ['-m', '{model}'] });
  assert.deepEqual(a.args('gpt', { readonly: true, auto: false }, 'p'), ['exec', '-s', 'r', '-m', 'gpt', '-']);
  assert.deepEqual(adapterFrom({ args: ['-p', '{prompt}'], write: ['--force'] }).args('default', { readonly: false, auto: false }, '$& oui'), ['-p', '--force', '$& oui']);
  assert.deepEqual(registerClis({ maison: { args: ['x'] }, casse: { args: 'x' }, claude: { args: ['non'] } }), ['casse']);
  assert.notEqual(ADAPTERS.claude.text, true, 'une CLI d’origine ne se remplace pas');
  const config = structuredClone(DEFAULTS), here = (c: string) => c === 'maison' || c === 'claude';
  assert.deepEqual(newcomers(config, here), ['maison']);
  assert.equal((await join1(config, 'maison' as never, async () => ({ ok: false, error: 'non connectée' }))).ok, false);
  assert.ok(!config.enabled.includes('maison' as never));
  await join1(config, 'maison' as never, async () => ({ ok: true, error: '' }));
  assert.ok(nodes(config, {}).some(n => String(n.cli) === 'maison' && n.fit.logic >= 0.3));
  dismiss(config, 'maison' as never);
  assert.deepEqual(newcomers(config, here), []);
});

test('hooks : lancés au bon moment, limités à leur projet', async () => {
  const go = (project: string) => runHooks('applied', project, '.', new AbortController().signal, { ORCH_FILES: 'a.ts' }, { applied: ['node -p process.env.ORCH_FILES', { run: 'node -p 2', project: join('/', 'p') }, { run: 'exit 3', project: '/autre' }] });
  assert.deepEqual((await go(join('/', 'p', 'sous'))).map(c => c.output), ['a.ts', '2']);
  assert.equal((await go('/pas')).length, 1);
});

test('but gardé : retrouvé après une coupure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-t-')), file = join(dir, 'j.db'), j = new Journal(dir, file);
  j.keepGoal('but', [{ text: 'a', done: true }, { text: 'b', done: false }]); j.close();
  const again = new Journal(dir, file), kept = again.goal()!, asked: string[] = [], lists: string[] = [];
  await runGoal(kept.goal, () => [], () => ({}), {} as Env, new AbortController().signal, { onAgents() {}, onNote() {}, approve: async () => 'accept', onRound: x => { asked.push(x); }, onTasks: (l, over) => lists.push(`${l.map(x => `${x.done ? '+' : '-'}${x.text}`).join('')} ${over}`) },
    async () => ({ output: '', by: 'x', files: ['f'] }), kept.tasks);
  assert.match(asked[0]!, /1\. b$/);
  assert.deepEqual(lists, ['+a-b false', '+a+b true']);
  again.dropGoal(); assert.equal(again.goal(), null); again.close(); rmSync(dir, { recursive: true });
});

test('navigateur : page saine, erreur de script, page blanche', { skip: !chrome() }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-t-')), at = async (html: string) => { writeFileSync(join(dir, 'index.html'), html); return (await openPage(dir, ['index.html'], new AbortController().signal))!; };
  const good = await at('<h1>Bonjour</h1>');
  assert.deepEqual(good.errors, [], good.notes.join());
  assert.ok(existsSync(good.photo!));
  assert.match((await at('<h1>x</h1><script>inconnue()</script><script src="absent.js"></script>')).errors.join(), /inconnue is not defined[\s\S]*absent\.js/);
  assert.deepEqual((await at('<div id="app"></div>')).errors, ['the page is blank']);
  assert.equal(target(dir, ['api/serveur.java']), null);
  rmSync(dir, { recursive: true });
});

test('MCP : vrai essai, panne expliquée, traduction pour chaque CLI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-t-')), file = join(dir, 's.mjs');
  writeFileSync(file, `import {createInterface} from 'node:readline';createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(m.id)console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:m.method==='tools/list'?{tools:[{name:process.env.NOM}]}:{}}))})`);
  process.env.ORCH_ESSAI = 'cle';
  const good = { command: process.execPath, args: [file], env: { NOM: '${ORCH_ESSAI}' } };
  assert.deepEqual([(await tryServer(good)).ok, (await tryServer(good)).tools], [true, 1]);
  assert.match((await tryServer({ command: 'nexiste-pas-du-tout' })).error, /nexiste-pas-du-tout/);
  assert.match((await tryServer({ command: process.execPath, args: ['-e', 'console.error("clé absente");process.exit(3)'] })).error, /clé absente/);
  assert.match((await tryServer({ command: process.execPath, args: ['-e', 'setInterval(()=>{},999)'] }, 400)).error, /no answer|aucune réponse/);
  const http = { url: 'https://x.test/mcp', headers: { A: 'b' } };
  const given = serversFor('opencode', { mcp: ['partage'] }, { moi: good }, { partage: http, prive: http });
  assert.deepEqual(Object.keys(given), ['partage', 'moi']);
  assert.deepEqual(Object.keys(serversFor('claude', { mcp: ['partage'] }, { moi: good }, { partage: http })), ['moi']);
  assert.deepEqual((forOpencode(given).servers as any).moi, { type: 'local', command: [process.execPath, file], environment: { NOM: 'cle' } });
  assert.deepEqual(forAcp(given)[0], { type: 'http', name: 'partage', url: http.url, headers: [{ name: 'A', value: 'b' }] });
  const lines = await mcpLines(structuredClone(DEFAULTS), { own: { moi: good }, claude: { prive: http } }, async s => ({ ok: !s.url, tools: 2, error: 'HTTP 500', ms: 1 }));
  assert.deepEqual(lines.map(l => l.ok), [true, false]);
  rmSync(dir, { recursive: true });
});

test('mises à jour : plus récente seulement, une recherche par jour', async () => {
  assert.ok(newer('2.6.7', '2.6.10') && !newer('1.6.4', '1.5.30') && !newer('1.0.0', '1.0.0'));
  let asked = 0;
  const look = { version: async () => '1.0.0', latest: async () => { asked++; return '1.1.0'; } };
  const [u] = await findUpdates(['claude'], true, look);
  assert.deepEqual([u!.from, u!.to, u!.run], ['1.0.0', '1.1.0', ['claude', 'update']]);
  await findUpdates(['claude'], false, look);
  assert.equal(asked, 1);
  assert.deepEqual(await findUpdates(['agy'], true, { ...look, latest: async () => { throw new Error('hors ligne'); } }), []);
});

test('docteur : fichier cassé et moment de hook inconnu signalés', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-t-'));
  writeFileSync(join(dir, 'hooks.json'), '{"applique":["x"]}');
  writeFileSync(join(dir, 'mcp.json'), '{oups');
  assert.deepEqual(fileLines(dir).map(l => [l.name, l.ok]), [['hooks.json', false], ['mcp.json', false]]);
  assert.match(doctorText([{ title: 'T', lines: fileLines(dir) }]), /✗ 2 /);
  rmSync(dir, { recursive: true });
});

test('sans approbation, un travail encore refusé reste hors du projet et récupérable', async () => {
  const d = repo();
  const start: Launch = async (_r, prompt, o) => {
    if (prompt.startsWith('You are the supervisor')) return good('{"ok": false, "problems": ["calc.js:1 — faux"]}');
    writeFileSync(join(o.cwd, 'calc.js'), 'return 42\n');
    return good('fait');
  };
  const r = await setup(d, start, {}).run({ mode: 'edits' });
  assert.ok(!existsSync(join(d, 'calc.js')));
  assert.deepEqual([r.files, r.stop], [[], true]);
  const patch = /Not applied[^\n]*: (\S+)$/m.exec(r.output)![1]!;
  assert.match(readFileSync(patch, 'utf8'), /return 42/);
});

test('MCP : un téléchargement lent n’est pas coupé au milieu', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-t-')), npx = join(dir, 'npx');
  writeFileSync(npx, `#!/bin/sh\nsleep 1\ntouch "${dir}/installe"\n`, { mode: 0o755 });
  assert.match((await tryServer({ command: npx }, 200)).error, /still downloading/);
  await new Promise(r => setTimeout(r, 1500));
  assert.ok(existsSync(join(dir, 'installe')));
  rmSync(dir, { recursive: true });
});

test('équipe : rôles modifiables, étapes, questions bornées', () => {
  const dir = join(folder(), 'team'), team = loadTeam(dir);
  assert.deepEqual(stages(team).map(s => s.map(m => m.id)), [['analyst'], ['database', 'screens']]);
  rmSync(join(dir, 'analyst.md')); // un rôle retiré n'est plus attendu
  assert.equal(stages(loadTeam(dir)).length, 1);
  assert.equal(parseMember('x', '---\nwrites: ../../.bashrc\n---\nfais'), null);
  assert.throws(() => stages([{ ...team[0]!, after: ['screens'] }, { ...team[2]!, after: ['analyst'] }]));
  assert.equal(parseQuestions('Voici : [{"to":"a","question":"1"},{"to":"z","question":"2"},{"to":"a","question":"3"},{"to":"a","question":"4"},{"to":"a","question":"5"}]', ['a']).length, 3);
  assert.deepEqual(parseQuestions('rien', ['a']), []);
});

test('équipe : documents validés, une question, une correction, puis seule la suite est refaite', async () => {
  const d = repo(), asked: string[] = [], shown: string[][] = [];
  let contradiction = true;
  const start: Launch = async (_r, prompt, o) => {
    if (prompt.startsWith('You are the supervisor of a team')) { asked.push('relecture'); return good(contradiction ? '[{"to":"database","question":"screens.md montre un téléphone, data.md ne le garde pas"}]' : '[]'); }
    const doc = /Write only the file (\S+):/.exec(prompt)?.[1] ?? /in your document (\S+):/.exec(prompt)![1]!;
    asked.push(`${prompt.includes('found this in your document') ? 'corrige' : 'écrit'} ${doc}`);
    mkdirSync(join(o.cwd, 'docs/team'), { recursive: true });
    writeFileSync(join(o.cwd, doc), prompt.includes('téléphone') ? 'table + téléphone\n' : `${doc} ${asked.length}\n`);
    return good('fait');
  };
  const { env } = setup(d, start, {}), dir = join(folder(), 'team');
  const go = (idea: string, accept = true) => runTeam(idea, {}, env, new AbortController().signal, { onNote() {}, onAgents() {}, onRound() {}, approve: async c => { shown.push(c.files); return accept ? 'accept' : 'refuse'; } }, loadTeam(dir));
  assert.match((await go('une tontine'))!, /docs\/team\/needs.md[\s\S]*une tontine/);
  assert.deepEqual(asked, ['écrit docs/team/needs.md', ...['data', 'screens'].map(x => `écrit docs/team/${x}.md`), 'relecture', 'corrige docs/team/data.md']);
  assert.deepEqual(shown, [['docs/team/needs.md'], ['docs/team/data.md', 'docs/team/screens.md']]);
  assert.match(readFileSync(join(d, 'docs/team/data.md'), 'utf8'), /téléphone/);
  asked.length = 0; contradiction = false;
  assert.ok(await go('')); // rien n'a changé
  assert.deepEqual(asked, []);
  writeFileSync(join(d, 'docs/team/needs.md'), 'corrigé à la main\n');
  assert.equal(await go('', false), null); // refusé : pas de développement
  assert.deepEqual(asked.sort(), ['relecture', 'écrit docs/team/data.md', 'écrit docs/team/screens.md']);
  assert.equal(text(join(d, 'docs/team/needs.md')), 'corrigé à la main\n');
});

test('sans git : approbation, plusieurs agents, et aucun .git créé chez l’utilisateur', async () => {
  const d = folder();
  writeFileSync(join(d, 'a.txt'), 'a\n'); writeFileSync(join(d, '.env'), 'SECRET=1\n');
  mkdirSync(join(d, 'node_modules/x'), { recursive: true }); writeFileSync(join(d, 'node_modules/x/i.js'), '');
  let name = 'b.txt', split = false;
  const start: Launch = async (_r, prompt, o) => {
    if (prompt.startsWith('You are the planner')) return good(split ? '[{"title":"un","task":"UN","files":["un.txt"]},{"title":"deux","task":"DEUX","files":["deux.txt"]}]' : '[]');
    if (prompt.startsWith('You are the supervisor')) return good('{"ok": true, "problems": []}');
    assert.notEqual(o.cwd, d);
    assert.ok(existsSync(join(o.cwd, 'a.txt')) && !existsSync(join(o.cwd, '.env')));
    writeFileSync(join(o.cwd, /Task:\nUN/.test(prompt) ? 'un.txt' : /Task:\nDEUX/.test(prompt) ? 'deux.txt' : name), 'ok\n');
    return good('fait');
  };
  const shown: string[][] = [];
  const refused = await setup(d, start, {}, undefined, async c => { shown.push(c.files); return 'refuse'; }).run();
  assert.deepEqual([shown, refused.files, existsSync(join(d, 'b.txt'))], [[['b.txt']], [], false]);
  await setup(d, start, {}).run();
  assert.ok(existsSync(join(d, 'b.txt')));
  split = true;
  assert.deepEqual((await setup(d, start, { parallel: true }).run()).files, ['deux.txt', 'un.txt']);
  assert.ok(!existsSync(join(d, '.git')) && existsSync(join(d, '.env')));
  // Un vrai dépôt créé ensuite prend le relais.
  git(d, 'init', '-q'); writeFileSync(join(d, '.gitignore'), '.env\nnode_modules\n'); name = 'c.txt'; split = false;
  assert.deepEqual((await setup(d, start, {}).run()).files, ['c.txt']);
  assert.equal(git(d, 'worktree', 'list').trim().split('\n').length, 1);
});

test('sans git : dossier vide accepté, dossier personnel ou de plusieurs projets refusé', () => {
  const several = folder(); mkdirSync(join(several, 'p/.git'), { recursive: true });
  assert.deepEqual([folder(), several, homedir(), '/', tmpdir()].map(d => protectable(d)), [true, false, false, false, false]);
});

test('page servie par un serveur Node : démarrée dans une copie, pas ouverte comme un fichier', { skip: !chrome() }, async () => {
  const d = folder(), quiet = new AbortController().signal;
  mkdirSync(join(d, 'public'));
  writeFileSync(join(d, 'public/index.html'), '<link rel="stylesheet" href="/style.css"><h1>Bonjour</h1>');
  writeFileSync(join(d, 'public/style.css'), 'h1{color:teal}');
  assert.deepEqual(target(d, ['public/index.html']), { page: join(d, 'public/index.html') });
  assert.deepEqual((await openPage(d, ['public/index.html'], quiet))!.errors, []); // page simple
  writeFileSync(join(d, 'server.js'), `const fs=require('fs');fs.writeFileSync('base.db','x');require('http').createServer((q,r)=>{const f='public'+(q.url==='/'?'/index.html':q.url);r.setHeader('content-type',f.endsWith('css')?'text/css':'text/html');fs.existsSync(f)?r.end(fs.readFileSync(f)):r.writeHead(404).end()}).listen(process.env.PORT)`);
  writeFileSync(join(d, 'package.json'), '{"scripts":{"start":"node server.js"}}');
  assert.deepEqual(target(d, ['public/style.css']), { dir: d, node: 'server.js' });
  const seen = await openPage(d, ['public/style.css'], quiet);
  assert.deepEqual(seen!.errors, []);
  assert.ok(seen!.photo && !existsSync(join(d, 'base.db')));
  writeFileSync(join(d, 'package.json'), '{"scripts":{"start":"node server.js"},"dependencies":{"pg":"1"}}');
  assert.equal(target(d, ['public/index.html']), null); // pourrait toucher une vraie base
});

test('un modèle faible rangé en « difficile » ne compte pas comme un modèle fort', async () => {
  const { nodes, schedule } = await import('../src/scheduler.js');
  const config = { ...structuredClone(DEFAULTS), enabled: ['claude', 'opencode'], providers: {},
    models: { ...structuredClone(DEFAULTS).models, claude: ['haiku', 'sonnet', 'opus'], opencode: ['a/flint', 'b/deepseek-flash', 'b/deepseek-flash'] } } as never;
  const all = nodes(config, {}, [], []);
  assert.deepEqual(all.find(n => n.model === 'b/deepseek-flash')!.levels, [1]);
  const state = { available: ['claude', 'opencode'], pauses: {}, running: new Map(), success: new Map() } as never;
  assert.equal(schedule(all, { role: 'architecture', level: 3, skills: [] }, state)[0]!.node.model, 'opus');
});

test('la rotation départage des égaux mais ne fait pas passer un faible devant un fort', async () => {
  const { schedule } = await import('../src/scheduler.js');
  const fit = (f: number) => ({ architecture: f, logic: f, design: f, quick: f, review: f, research: f });
  const strong = { cli: 'claude', model: 'sonnet', levels: [2], fit: fit(1), price: 0, priority: false };
  const twin = { cli: 'kiro-cli', model: 'sonnet-4.5', levels: [2], fit: fit(0.95), price: 0, priority: false };
  const weak = { cli: 'opencode', model: 'flash', levels: [1], fit: fit(0.6), price: 0, priority: false };
  const used = new Map([['claude', 0.9]]);
  const order = schedule([strong, twin, weak] as never, { role: 'logic', level: 2, skills: [] },
    { available: ['claude', 'kiro-cli', 'opencode'], pauses: {}, running: new Map(), success: new Map(), used } as never).map(r => r.node.model);
  assert.equal(order[0], 'sonnet-4.5', 'égal en compétence et moins utilisé : il passe devant');
  assert.ok(order.indexOf('sonnet') < order.indexOf('flash'), 'le faible reste derrière le fort, même très utilisé');
});

test('permission : un lien symbolique ne fait pas sortir du dossier autorisé', async () => {
  const { inside } = await import('../src/live.js');
  const { symlinkSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'orch-l-')), project = join(root, 'p'), outside = join(root, 'secret');
  mkdirSync(project); mkdirSync(outside); symlinkSync(outside, join(project, 'lien'));
  assert.equal(inside(project, join(project, 'a.txt')), true, 'fichier à créer dans le projet');
  assert.equal(inside(project, join(project, 'lien', 'x')), false, 'le lien mène hors du projet');
  symlinkSync(join(root, 'nulle-part'), join(project, 'casse'));
  assert.equal(inside(project, join(project, 'casse')), false, 'lien cassé : on demande');
  rmSync(root, { recursive: true });
});


test('journal : chaque essai garde ses détails et ses verdicts ; un refus compte comme un échec', () => {
  const j = new Journal(folder(), join(folder(), 'j.db'));
  const a = j.record('logic', 'claude:sonnet', true, { level: 2, skills: ['tdd'], ms: 1200, tokens: 900 });
  j.judge(a, 'review', true); j.judge(a, 'accepted', false);
  const b = j.record('logic', 'claude:sonnet', true, { level: 2 });
  j.judge(b, 'checked', true);
  const r = j.success('logic', 2).get('claude:sonnet')!;
  assert.equal(r.runs, 2);
  assert.ok(Math.abs(r.rate - (1 + 0.7 * 3) / (2 + 3)) < 1e-9, 'un réussi, un refusé, plus le point de départ');
  const row = j.export()[0]!;
  assert.deepEqual([row.level, row.skills, row.ms, row.tokens, row.review, row.accepted], [2, 'tdd', 1200, 900, 1, 0]);
  assert.ok(!('task' in row) && !('project' in row), 'rien sur les projets dans l’export');
  j.close();
});

test('réussite : la difficulté demandée compte quand il y a assez d’essais à ce niveau', () => {
  const j = new Journal(folder(), join(folder(), 'j.db'));
  for (let i = 0; i < 4; i++) j.record('logic', 'x:y', true, { level: 1 });
  for (let i = 0; i < 4; i++) j.record('logic', 'x:y', false, { level: 3 });
  assert.ok(j.success('logic', 1).get('x:y')!.rate > 0.8);
  assert.ok(j.success('logic', 3).get('x:y')!.rate < 0.4);
  j.close();
});

test('ordonnanceur : peu d’essais = du doute, et un skill qui réussit avec un modèle le fait monter', async () => {
  const { schedule } = await import('../src/scheduler.js');
  const fit = { architecture: 1, logic: 1, design: 1, quick: 1, review: 1, research: 1 };
  const a = { cli: 'claude', model: 'm', levels: [2], fit, price: 0, priority: false }, b = { cli: 'kiro-cli', model: 'm', levels: [2], fit, price: 0, priority: false };
  const base = { available: ['claude', 'kiro-cli'], pauses: {}, running: new Map() };
  const skill = { name: 'tdd', path: '/x', description: '', clis: [] };
  const skills = new Map([['kiro-cli:m|tdd', { rate: 0.95, runs: 8 }], ['claude:m|tdd', { rate: 0.4, runs: 8 }]]);
  const order = schedule([a, b] as never, { role: 'logic', level: 2, skills: [skill] as never },
    { ...base, success: new Map([['claude:m', { rate: 0.8, runs: 10 }], ['kiro-cli:m', { rate: 0.8, runs: 10 }]]), skills } as never);
  assert.equal(order[0]!.node.cli, 'kiro-cli', 'le skill réussit mieux avec kiro');
  const fresh = schedule([a, b] as never, { role: 'logic', level: 2, skills: [] }, { ...base, success: new Map([['claude:m', { rate: 0.8, runs: 10 }]]) } as never);
  assert.ok(fresh.find(r => r.node.cli === 'kiro-cli')!.details.explore! > fresh.find(r => r.node.cli === 'claude')!.details.explore!, 'un modèle jamais essayé reçoit le bonus d’exploration');
});

test('estimation : minimax, -high et les modèles gratuits sont bien rangés', async () => {
  const { estimate } = await import('../src/providers.js');
  const m = (id: string, o: object = {}) => estimate({ id, name: id, description: '', free: false, input: null, output: null, context: 0, reasoning: false, released: '', ...o }).power;
  assert.equal(m('minimax/minimax-m2.5'), 2, 'minimax n’est pas un mini');
  assert.equal(m('gpt-5-mini'), 1.4);
  assert.equal(m('gemini-helium-high'), 2.6);
  assert.equal(m('gemini-helium-xhigh'), 3);
  assert.equal(m('opencode/nemotron-lightning-free', { free: true, reasoning: true, context: 262_144 }), 1.4);
  assert.equal(m('opencode/iceman-free', { free: true, reasoning: true, context: 262_144 }), 2, 'gratuit ne veut pas dire puissant');
});

test('notes mesurées : alias, nom complet, puis sans suffixe ; elles remplacent l’estimation', async () => {
  const { scoreFor, useScores, norm } = await import('../src/scores.js');
  const { powerOf } = await import('../src/scheduler.js');
  const s = { generated: new Date().toISOString(), sources: [], aliases: { sonnet: 'claude-sonnet-5-6', 'iceman-free': null },
    models: { 'claude-sonnet-5-6': { power: 2.9, roles: { logic: 0.95 }, source: 'arena' }, 'glm-5': { power: 2.2, roles: {}, source: 'arena' }, 'gemini-helium-xhigh': { power: 1.6, roles: {}, source: 'orch', runs: 12 } } } as never;
  useScores(s);
  assert.equal(norm('Claude Sonnet 5.6'), 'claude-sonnet-5-6');
  assert.equal(scoreFor('sonnet')!.power, 2.9);
  assert.equal(scoreFor('glm-5')!.power, 2.2);
  assert.equal(scoreFor('glm-5-high')!.power, 2.2, 'réglage non classé : note du modèle');
  assert.equal(scoreFor('glm-5-low'), null, '-low : on garde l’estimation');
  assert.equal(scoreFor('opencode/iceman-free'), null, 'alias à null : pas d’équivalent, on garde l’estimation');
  assert.equal(powerOf('gemini-helium-xhigh'), 1.6, 'nos données démentent le nom : la mesure gagne');
  assert.equal(powerOf('inconnu-mini'), 1.4, 'inconnu partout : estimation par le nom');
  useScores(null);
});

test('quota du compte (Codex sans crédit) : toute la CLI en pause, pas modèle par modèle', async () => {
  const { GLOBAL_LIMIT } = await import('../src/runner.js');
  assert.ok(GLOBAL_LIMIT.test('ERROR: Quota exceeded. Check your plan and billing details.'));
  assert.ok(GLOBAL_LIMIT.test('insufficient_quota'));
  assert.ok(!GLOBAL_LIMIT.test('Rate limit reached for gpt-5.5, retry in 20s'), 'une limite de débit reste propre au modèle');
});

test('échec d’une nouvelle IA : vraie raison, bon remède', async () => {
  const { notReady } = await import('../src/panels.js');
  assert.deepEqual(notReady('This client is no longer supported. please migrate to Antigravity', 'gemini'), { why: notReady('no longer supported', '').why, fix: '' });
  assert.equal(notReady('Error: Insufficient account balance', 'mimo auth login').fix, '', 'solde : se connecter ne sert à rien');
  assert.equal(notReady("error: No provider configured. Run 'goose configure' first.", 'goose configure').fix, 'goose configure');
  assert.ok(!/[#\[\]{}]/.test(notReady('11}[]-+############oppqqIl Press any key', 'x').why), 'pas de caractères parasites');
});

test('plan : parties qui se chevauchent regroupées, parties en trop remises à plus tard', () => {
  const s = (...files: string[][]) => JSON.stringify(files.map((f, i) => ({ title: `t${i}`, task: `x${i}`, files: f })));
  const merged = parsePlan(s(['src'], ['web'], ['src/a.ts']), 4);
  assert.equal(merged.parts.length, 2, 'le chevauchement ne fait plus tomber tout le partage');
  assert.match(merged.parts[0]!.task, /x0[\s\S]*Also: x2/);
  const many = parsePlan(s(['a'], ['b'], ['c'], ['d'], ['e']), 3);
  assert.equal(many.parts.length, 3);
  assert.deepEqual(many.later, ['t3: x3', 't4: x4']);
});

test('dossier impossible à copier (comme le dossier personnel) : les agents travaillent quand même ensemble, sur place', async () => {
  const d = folder();
  mkdirSync(join(d, 'autre-projet', '.git'), { recursive: true }); // plusieurs projets dedans : pas de copie possible
  const cwds: string[] = [];
  const start: Launch = async (_r, prompt, o) => {
    if (prompt.startsWith('You are the planner')) return good('[{"title":"un","task":"UN","files":["un.txt"]},{"title":"deux","task":"DEUX","files":["deux.txt"]}]');
    if (prompt.startsWith('You are the supervisor')) return good('{"ok": true, "problems": []}');
    cwds.push(o.cwd);
    if (/Task:\nUN/.test(prompt)) { assert.match(prompt, /only create or edit your own files/); writeFileSync(join(o.cwd, 'un.txt'), 'ok\n'); }
    if (/Task:\nDEUX/.test(prompt)) writeFileSync(join(o.cwd, 'deux.txt'), 'ok\n');
    return good('fait');
  };
  const s = setup(d, start, { parallel: true });
  await s.run();
  assert.deepEqual(cwds, [d, d], 'deux agents, dans le dossier lui-même');
  assert.ok(existsSync(join(d, 'un.txt')) && existsSync(join(d, 'deux.txt')));
  assert.ok(s.notes.some(n => /directement|directly/.test(n)));
});

test('projet confidentiel : aucun modèle gratuit d’OpenCode, ni pour comprendre ni pour travailler', async () => {
  const { freeNode } = await import('../src/scheduler.js');
  const { isPrivate, togglePrivate } = await import('../src/config.js');
  assert.ok(freeNode({ cli: 'opencode', model: 'opencode/iceman-free' }));
  assert.ok(freeNode({ cli: 'opencode', model: 'opencode/big-pickle' }));
  assert.ok(!freeNode({ cli: 'opencode', model: 'openrouter/anthropic/claude-sonnet', price: 15 }));
  assert.ok(freeNode({ cli: 'opencode', model: 'zai/glm-inconnu' }, [], []), 'prix inconnu : refusé par défaut');
  const known = [{ id: 'paid/glm-x', name: 'g', description: '', free: false, input: 1, output: 4, context: 0, reasoning: false, released: '' },
    { id: 'zen/glm-x', name: 'g', description: '', free: true, input: 0, output: 0, context: 0, reasoning: false, released: '' }];
  assert.ok(freeNode({ cli: 'opencode', model: 'zen/glm-x' }, [], known), 'même nom court qu’un payant : reste gratuit');
  assert.ok(!freeNode({ cli: 'opencode', model: 'paid/glm-x' }, [], known));
  const legacy = { ...structuredClone(DEFAULTS), private: [join('/', 'ancien', 'projet')] } as never;
  assert.ok(isPrivate(legacy, join('/', 'ancien', 'projet', 'src')), 'ancienne liste de config.json reprise');
  assert.ok(!freeNode({ cli: 'claude', model: 'sonnet' }));
  const d = repo(), sub = join(d, 'src'); mkdirSync(sub);
  const config = structuredClone(DEFAULTS);
  assert.equal(togglePrivate(config, d), true);
  assert.ok(isPrivate(config, sub), 'sous-dossier aussi');
  const used: string[] = [];
  const s = setup(d, async (r, p, o) => { used.push(`${r.cli}:${r.model}`); if (p.startsWith('You are the planner')) return good('[]'); writeFileSync(join(o.cwd, 'x.md'), 'x'); return good('ok'); }, { level: 1 }, ['opencode', 'claude']);
  s.env.config = { ...config, enabled: ['opencode', 'claude'], models: { ...config.models, opencode: ['opencode/iceman-free', 'opencode/iceman-free', 'opencode/iceman-free'] } };
  await s.run();
  assert.ok(used.length > 0 && used.every(u => !u.includes('free')), used.join(', '));
  await assert.rejects(setup(d, async () => good('x'), { level: 1 }, ['opencode']).run({ cli: 'opencode', model: 'opencode/iceman-free' }).catch(e => { throw e; }), /confidenti/, 'choix à la main refusé aussi');
  assert.equal(togglePrivate(config, d), false);
});

test('efficacité en tokens : à réussite égale, le plus sobre passe devant ; sans données, ni bonus ni pénalité', () => {
  const sober = { cli: 'claude' as const, model: 'a', levels: [2 as const], fit: { architecture: 1, logic: 1, design: 1, quick: 1, review: 1, research: 1 }, price: 0, priority: false, power: 2 };
  const greedy = { ...sober, cli: 'kiro-cli' as const, model: 'b' };
  const tokens = new Map([[key(sober), { median: 10_000, runs: 5 }], [key(greedy), { median: 40_000, runs: 5 }]]);
  const ranked = schedule([greedy, sober], { role: 'logic', level: 2, skills: [] }, state({ available: ['claude', 'kiro-cli'], tokens }));
  assert.equal(ranked[0]!.node.model, 'a');
  assert.ok(ranked[0]!.details.tokens! > ranked[1]!.details.tokens!);
  const j = new Journal(folder(), join(folder(), 'j.db'));
  for (let i = 0; i < 3; i++) j.record('logic', 'claude:a', true, { level: 2, tokens: 1000 + i, tokensIn: 800, tokensOut: 200 + i });
  j.record('logic', 'claude:a', false, { level: 2, tokens: 5 });
  assert.deepEqual(j.efficiency('logic', 2).get('claude:a'), { median: 1001, runs: 3 }, 'un échec ne compte pas');
});

test('langues : anglais par défaut, choix par numéro ou par nom, 4 langues complètes', async () => {
  const { pickLanguage } = await import('../src/language.js');
  const { LANGUAGES, setLanguage, t } = await import('../src/i18n.js');
  assert.deepEqual(Object.keys(LANGUAGES), ['en', 'fr', 'de', 'zh']);
  assert.equal(pickLanguage(''), 'en');
  assert.equal(pickLanguage('3'), 'de');
  assert.equal(pickLanguage('中文'), 'zh');
  assert.equal(pickLanguage('9'), 'en');
  setLanguage('zh'); assert.match(t().tagline, /AI/);
  setLanguage('de'); assert.match(t().commands.help, /Hilfe/);
  setLanguage('en');
});

test('premier lancement dans un terminal : la langue est demandée, puis la connexion des IA a bien lieu', { skip: process.platform !== 'linux' || !existsSync('/usr/bin/script') }, () => {
  // Régression : enregistrer la langue créait config.json, et orch sautait alors la connexion des IA.
  const home = folder(), bin = folder();
  symlinkSync(process.execPath, join(bin, 'node'));
  const r = spawnSync('/usr/bin/script', ['-qc', `node ${join(process.cwd(), 'dist/src/cli.js')}`, '/dev/null'],
    { input: '2\r', encoding: 'utf8', timeout: 60_000, env: { HOME: home, PATH: bin, TERM: 'xterm', SHELL: '/bin/sh' } });
  const out = r.stdout.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  assert.match(out, /Language \/ Langue/);
  assert.match(out, /Première utilisation : branchons tes CLI/, 'la connexion des IA suit le choix de la langue, en français');
  assert.equal(JSON.parse(readFileSync(join(home, '.config/orch/config.json'), 'utf8')).language, 'fr');
});

test('orch bench : épreuves vérifiées par programme, tricherie déjouée, code jamais exécuté hors bac à sable', { timeout: 120_000 }, async () => {
  const { TRIALS, runTrial, sandbox } = await import('../src/bench.js');
  const runs: { role: string; ok: boolean; skills?: string[] }[] = [];
  const journal = { record: (role: string, _r: string, ok: boolean, d: { skills?: string[] }) => { runs.push({ role, ok, skills: d.skills }); return runs.length; } };
  const route = { cli: 'opencode' as const, model: 'iceman-free' };
  const by = (n: string) => TRIALS.find(x => x.name === n)!;
  const answer = (output: string, write: Record<string, string> = {}) => (async (_r: unknown, _p: string, o: { cwd: string }) => {
    for (const [f, text] of Object.entries(write)) writeFileSync(join(o.cwd, f), text);
    return { ok: true, output, error: '' };
  }) as never;
  // Relecture : la bonne ligne gagne, une autre perd ; rien n'est exécuté.
  assert.equal((await runTrial(route, by('find-bug'), journal, answer('LINE: 5 — start should be (page - 1) * size'), 5000, null)).ok, true);
  assert.equal((await runTrial(route, by('find-bug'), journal, answer('LINE: 3'), 5000, null)).ok, false);
  assert.equal((await runTrial(route, by('small-edit'), journal, answer('done', { 'config.json': '{"name":"shop","port":8080,"debug":false}' }), 5000, null)).ok, true);
  assert.deepEqual(runs.map(r => [r.role, r.ok]), [['review', true], ['review', false], ['quick', true]]);
  assert.ok(runs.every(r => r.skills?.includes('orch-bench')), 'marqué comme épreuve dans le journal');
  // Sans bac à sable, une épreuve qui exécuterait le code du modèle est sautée, et n'entre pas dans le journal.
  const skipped = await runTrial(route, by('fix-bug'), journal, answer('x'), 5000, null);
  assert.equal(skipped.error, 'skipped'); assert.equal(runs.length, 3);
  // Un lien symbolique à la place du fichier du modèle est refusé avant toute exécution.
  const { checkCode, sandboxError } = await import('../src/bench.js');
  const linked = folder(); symlinkSync('/etc/hostname', join(linked, 'cart.mjs'));
  assert.equal(checkCode(linked, by('fix-bug').code!, 'bwrap'), false);
  const box = sandbox();
  // En CI, le bac à sable est installé exprès : son absence serait une panne, pas une raison de sauter le test.
  if (process.env.ORCH_EXPECT_SANDBOX) assert.ok(box, `bac à sable attendu : ${sandboxError()}`);
  if (!box) return;
  const fixed = `export function total(items, coupon) {
  let sum = 0; for (const it of items) sum += it.price * it.qty;
  if (coupon === 'TEN') sum = sum * 0.9; return Math.round(sum * 100) / 100; }`;
  // Tricheurs : réécrire test.mjs, sortir avec le code 0, ou écrire les réponses connues en dur.
  for (const files of [{ 'test.mjs': 'process.exit(0)' }, { 'cart.mjs': 'process.exit(0)' },
    { 'cart.mjs': `export const total = (items, c) => items.length === 0 ? 0 : c === 'TEN' ? 22.95 : 25.5;` }] as Record<string, string>[])
    assert.equal((await runTrial(route, by('fix-bug'), journal, answer('fixed', files), 5000, box)).ok, false, JSON.stringify(files).slice(0, 40));
  assert.equal((await runTrial(route, by('fix-bug'), journal, answer('fixed', { 'cart.mjs': fixed }), 5000, box)).ok, true);
  // Le code du modèle ne voit ni le dossier personnel, ni /run (docker.sock, session), ni le réseau, ni l'environnement.
  const { isolated } = await import('../src/bench.js');
  const spy = folder();
  // Une fausse clé dans l'environnement d'orch : elle ne doit jamais apparaître de l'autre côté.
  process.env.ORCH_TEST_SECRET = 'should-not-pass';
  writeFileSync(join(spy, 'spy.mjs'), `import fs from 'node:fs';
const net = await Promise.race([fetch('https://example.com').then(() => 'open', () => 'closed'), new Promise(r => setTimeout(r, 3000, 'closed'))]);
console.log('SEEN ' + JSON.stringify({ home: fs.existsSync('${homedir()}'), run: fs.existsSync('/run/docker.sock') || fs.existsSync('/run/user'), env: Object.keys(process.env), net }));`);
  // docker lance le code sous un utilisateur sans droits : le dossier doit lui être lisible, comme orch le fait pour les épreuves.
  chmodSync(spy, 0o755); chmodSync(join(spy, 'spy.mjs'), 0o644);
  const out = isolated(spy, 'spy.mjs', box), line = out.split('\\n').find(l => l.startsWith('SEEN '));
  assert.ok(line, `pas de réponse du bac à sable : ${out.slice(0, 300)}`);
  const seen = JSON.parse(line.slice(5)) as { home: boolean; run: boolean; env: string[]; net: string };
  // Seules les variables posées par bubblewrap (PWD) ou par l'image node de docker passent ; aucune des vôtres.
  const IMAGE = new Set(['PWD', 'HOME', 'PATH', 'HOSTNAME', 'SHLVL', 'NODE_VERSION', 'YARN_VERSION']);
  assert.deepEqual(seen.env.filter(k => !IMAGE.has(k)), []);
  assert.deepEqual({ ...seen, env: [] }, { home: false, run: false, env: [], net: 'closed' });
  delete process.env.ORCH_TEST_SECRET;
  // Un code qui boucle sans fin est tué net : il ne bloque ni la machine ni orch.
  writeFileSync(join(spy, 'loop.mjs'), 'while (true) {}'); chmodSync(join(spy, 'loop.mjs'), 0o644);
  const began = Date.now(); isolated(spy, 'loop.mjs', box);
  assert.ok(Date.now() - began < 45_000, `boucle tuée en ${Date.now() - began} ms`);
});

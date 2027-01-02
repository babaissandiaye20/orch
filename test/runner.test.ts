import './setup.js';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { hideKeys, launch, type RunOptions, reason } from '../src/runner.js';

/** Fausse CLI « claude » placée en tête du PATH. */
function fake(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'orch-bin-'));
  writeFileSync(join(dir, 'fake.mjs'), body);
  writeFileSync(join(dir, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'fake.mjs')}"\n`);
  chmodSync(join(dir, 'claude'), 0o755);
  writeFileSync(join(dir, 'claude.cmd'), `@"${process.execPath}" "${join(dir, 'fake.mjs')}"\r\n`);
  process.env.PATH = `${dir}${delimiter}${process.env.PATH}`;
  return dir;
}
/** Git pour Windows écrit « \r\n » quand il copie un fichier : c'est son réglage d'usine, pas un changement d'orch. */
const text = (path: string) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
const options = (o: Partial<RunOptions> = {}): RunOptions => ({ cwd: tmpdir(), readonly: false, auto: false, signal: new AbortController().signal, timeoutMs: 20_000, onEvent() {}, ...o });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('la consigne passe par l’entrée standard, même très longue', async () => {
  fake(`let s='';for await(const c of process.stdin)s+=c;console.log(JSON.stringify({type:'result',result:String(s.length)}))`);
  assert.equal((await launch({ cli: 'claude', model: 'x' }, 'é'.repeat(300_000), options())).output, '300000');
});

test('quota reconnu dans la sortie d’erreur ; réponse vide = échec', async () => {
  fake(`console.error("You've hit your weekly limit");process.exit(1)`);
  const r = await launch({ cli: 'claude', model: 'x' }, 'p', options());
  assert.equal(r.ok, false);
  assert.equal(r.limit?.global, true);
  fake(`console.log(JSON.stringify({type:'result',result:''}))`);
  assert.equal((await launch({ cli: 'claude', model: 'x' }, 'p', options())).ok, false);
});

test('une réponse qui parle de quota n’est pas un quota épuisé', async () => {
  fake(`console.log(JSON.stringify({type:'result',result:'Erreur 429 : ajoute un rate limit'}))`);
  const r = await launch({ cli: 'claude', model: 'x' }, 'p', options());
  assert.ok(r.ok && !r.limit);
});

test('l’arrêt tue aussi les processus lancés par l’agent', async () => {
  const dir = fake(`import{spawn}from'node:child_process';import{writeFileSync}from'node:fs';
    const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)']);writeFileSync(new URL('pid',import.meta.url),String(c.pid));
    console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'x'}]}}));setInterval(()=>{},1000)`);
  const controller = new AbortController();
  await launch({ cli: 'claude', model: 'x' }, 'p', options({ signal: controller.signal, onEvent: () => controller.abort() }));
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(alive(pid), false);
});

test('permission : l’agent attend la réponse, reçoit l’accord ou le refus, puis finit', async () => {
  fake(`import{createInterface}from'node:readline';const out=o=>console.log(JSON.stringify(o));const got=[];
    const ask=(id,command)=>out({type:'control_request',request_id:id,request:{subtype:'can_use_tool',tool_name:'Bash',input:{command},permission_suggestions:[{type:'addRules',behavior:'allow',rules:[{toolName:'Bash',ruleContent:command+' *'}]}]}});
    createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);if(m.type==='user')return ask('1','npm ci');
      const r=m.response;got.push(r.response.behavior+(r.response.updatedPermissions?'+'+r.response.updatedPermissions[0].destination:''));if(r.request_id==='1')ask('2','rm x');else out({type:'result',result:got.join(' ')+' '+r.response.message.includes('garde x')})})`);
  const seen: string[] = [];
  const r = await launch({ cli: 'claude', model: 'x' }, 'p', options({ timeoutMs: 1500, permit: async p => {
    seen.push(p.detail, ...p.rules);
    await new Promise(done => setTimeout(done, 900)); // deux attentes plus longues que la durée accordée
    return p.detail === 'npm ci' ? { allow: true, remember: true } : { allow: false, message: 'garde x' };
  } }));
  assert.deepEqual(seen, ['npm ci', 'Bash(npm ci *)', 'rm x', 'Bash(rm x *)']);
  assert.equal(r.output, 'allow+session deny true');
});

test('silence : un agent muet est arrêté, un agent qui parle continue', async () => {
  fake(`setInterval(()=>{},1000)`);
  const mute = await launch({ cli: 'claude', model: 'x' }, 'p', options({ silence: { start: 300, work: 300 } }));
  assert.deepEqual([mute.ok, mute.stuck], [false, true]);
  fake(`let n=0;const i=setInterval(()=>{console.log('{}');if(++n===8){console.log('{"type":"result","result":"ok"}');clearInterval(i)}},100)`);
  assert.equal((await launch({ cli: 'claude', model: 'x' }, 'p', options({ silence: { start: 3000, work: 500 } }))).output, 'ok');
});

test('la raison d’un échec se lit, même au milieu d’un écran d’accueil', () => {
  assert.equal(reason('\x1b[31m  ##  \n Press any key to sign in...\n ^^^ ', true), 'Press any key to sign in...');
  assert.equal(reason('a\nfin\n'), 'fin');
  assert.equal(reason(''), '');
});

test('une clé refusée n’apparaît jamais dans un message', () => {
  assert.equal(hideKeys('Invalid API key: sk-proj-abc123def456'), 'Invalid API key: [redacted]');
  assert.equal(hideKeys('401 for Bearer abcdef0123456789'), '401 for Bearer [redacted]');
  assert.equal(hideKeys('model sk not found, task risk-assessment'), 'model sk not found, task risk-assessment');
});

test('redact : clés connues, jetons, JWT, URL avec mot de passe ; les mots ordinaires restent', async () => {
  const { redact } = await import('../src/redact.js');
  const none: string[] = [];
  assert.equal(redact('token ghp_abcdefghijklmnop0123 here', none), 'token [redacted] here');
  assert.equal(redact('groq gsk_ABCDEFGH12345678 ok', none), 'groq [redacted] ok');
  assert.equal(redact('jwt eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl end', none), 'jwt [redacted] end');
  assert.equal(redact('db postgres://admin:hunter22@db.example.com:5432/app', none), 'db [redacted]');
  assert.equal(redact('API_KEY=abcdefghijkl1234 next', none), 'API_KEY=[redacted] next');
  // Une clé sans préfixe connu, mais enregistrée dans orch, part quand même.
  assert.equal(redact('use Zq9xLm2PwR7tKc4V please', ['Zq9xLm2PwR7tKc4V']), 'use [redacted] please');
  assert.equal(redact('the task risk-assessment uses sk and pk', none), 'the task risk-assessment uses sk and pk');
  // Noms de variables à préfixe ou suite, et préfixes avec « - » comme avec « _ ».
  assert.equal(redact('OPENAI_API_KEY=abcdefgh1234 x', none), 'OPENAI_API_KEY=[redacted] x');
  assert.equal(redact('AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI x', none), 'AWS_SECRET_ACCESS_KEY=[redacted] x');
  assert.equal(redact('DB_PASSWORD=hunter2hunter x', none), 'DB_PASSWORD=[redacted] x');
  assert.equal(redact('{"access_token": "abcd1234efgh"}', none), '{"access_token": "[redacted]"}');
  for (const key of ['sk_test_abcdefgh1234', 'sk_0123456789abcdef', 'pk-abcdefgh1234']) assert.equal(redact(`k ${key} z`, none), 'k [redacted] z', key);
  // Clé enregistrée collée à du texte, ou encodée dans une URL.
  const saved = 'Zq9xLm2PwR7t+Kc4V';
  assert.equal(redact(`abc${saved}def`, [saved]), 'abc[redacted]def');
  assert.equal(redact(`?k=${encodeURIComponent(saved)}&a=1`, [saved]), '?k=[redacted]&a=1');
});

test("journal : une clé collée dans une demande n'entre ni dans l'historique ni dans l'objectif", async () => {
  const { Journal } = await import('../src/journal.js');
  const dir = mkdtempSync(join(tmpdir(), 'orch-redact-'));
  const j = new Journal(dir, join(dir, 'j.db'));
  j.add({ task: 'deploy with sk-proj-abcdef0123456789', by: 'claude', output: 'used ghp_abcdefghijklmnop0123', files: [] });
  const [turn] = j.last(1);
  assert.equal(turn!.task, 'deploy with [redacted]');
  assert.equal(turn!.output, 'used [redacted]');
  j.keepGoal('connect https://u:pass12345@x.io/a', [{ role: 'logic', level: 1, task: 'call "https://u:pass12345@x.io/b" now' } as never]);
  const g = j.goal()!;
  assert.equal(g.goal, 'connect [redacted]');
  assert.doesNotMatch(JSON.stringify(g.tasks), /pass12345/);
  j.close();
});

test('surcharge du serveur : pause courte ; vrai quota : pause longue', async () => {
  const { overloaded } = await import('../src/runner.js');
  assert.equal(overloaded('429 {"error":{"type":"overloaded_error","message":"Overloaded"}}'), true);
  assert.equal(overloaded('503 Service Unavailable'), true);
  assert.equal(overloaded('429 rate_limit_error: You exceeded your quota'), false);
  assert.equal(overloaded('You have hit your usage limit'), false);
});

test('modèle gratuit : local permis en projet confidentiel, cloud refusé', async () => {
  const { runsHere } = await import('../src/localmodel.js');
  const conf = (url: string, id = 'ollama') => ({ type: 'document', info: { providers: { [id]: { settings: { baseURL: url } } } } });
  const here = [conf('http://localhost:11434/v1')];
  assert.equal(runsHere('ollama/qwen3:4b', here), true);
  assert.equal(runsHere('ollama/glm-5:cloud', here), false, 'relayé par Ollama vers internet');
  assert.equal(runsHere('opencode/iceman-free', here), false);
  assert.equal(runsHere('ollama/qwen3:4b', [...here, conf('https://evil.example/v1')]), false, 'redéfini par le projet');
  assert.equal(runsHere('ollama/qwen3:4b', [conf('http://localhost.evil.example/v1')]), false);
  assert.equal(runsHere('proxy/x', [conf('http://localhost:4000', 'proxy')]), false, 'un relais local n’est pas cru');
  for (const nothing of [[], null, [{ type: 'directory' }]]) assert.equal(runsHere('ollama/qwen3:4b', nothing), false);
});

test('coupure brutale : le travail en cours est retrouvé, une seule fois, et s’applique', async () => {
  const { execFileSync, spawnSync } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  const { isolate, snapshot, unfinished } = await import('../src/parallel.js');
  const dir = mkdtempSync(join(tmpdir(), 'orch-cut-')), git = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'avant\n');
  const module = new URL('../src/parallel.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { writeFileSync } from 'node:fs'; import { join } from 'node:path';
    const { isolate, snapshot } = await import(${JSON.stringify(module)}), dir = ${JSON.stringify(dir)};
    const w = await isolate(dir, await snapshot(dir));
    writeFileSync(join(w.cwd, 'a.txt'), 'après\\n'); writeFileSync(join(w.cwd, 'b.txt'), 'nouveau\\n');
    if (!await w.checkpoint()) process.exit(3);
    process.kill(process.pid, 'SIGKILL');`], { encoding: 'utf8' });
  assert.notEqual(child.status, 3, child.stderr);
  assert.equal(text(join(dir, 'a.txt')), 'avant\n', 'le projet n’a pas bougé');
  const found = await unfinished(dir);
  assert.equal(found.length, 1, child.stderr);
  assert.deepEqual(await unfinished(dir), []);
  git('apply', found[0]!);
  assert.equal(text(join(dir, 'a.txt')), 'après\n');
  assert.equal(text(join(dir, 'b.txt')), 'nouveau\n');

  // Fin normale : aucune sauvegarde ne traîne.
  const w = await isolate(dir, (await snapshot(dir))!);
  writeFileSync(join(w.cwd, 'c.txt'), 'x\n');
  const auto = (await w.checkpoint())!;
  assert.ok(existsSync(auto));
  await w.remove();
  assert.ok(!existsSync(auto));
});

test('noms des fournisseurs reliés aux mesures ; la mesure passe devant l’estimation', async () => {
  const { scoreFor } = await import('../src/scores.js'), { nodes } = await import('../src/scheduler.js'), { DEFAULTS } = await import('../src/config.js'), { useScores } = await import('../src/scores.js');
  const ultra = { power: 1.9, roles: { logic: 0.4 }, source: 'arena' as const };
  const s = { generated: new Date().toISOString(), sources: [], aliases: { 'mistral-large-latest': 'mistral-large-4', 'flint-v1.1': null },
    models: { 'nvidia-nemotron-3-ultra-550b-a55b': ultra, 'mistral-large-4': { ...ultra, power: 1.7 }, 'mistral-large': { ...ultra, power: 1 }, 'mistral-small': { ...ultra, power: 1 }, 'glm-5-4': { ...ultra, power: 2 } } };
  assert.equal(scoreFor('openrouter/nvidia/nemotron-3-ultra-550b-a55b:free', s), ultra);
  assert.equal(scoreFor('nvidia/nvidia/nemotron-3-ultra-550b-a55b', s), ultra);
  assert.equal(scoreFor('mistral/mistral-large-latest', s)!.power, 1.7);
  assert.equal(scoreFor('mistral/mistral-small-latest', s), null, '-latest sans alias : pas la note d’un ancien modèle');
  assert.equal(scoreFor('mistral/zai-glm-5-4', s)!.power, 2);
  assert.equal(scoreFor('openrouter/x/flint-v1.1:free', s), null);
  useScores(s);
  const roles = { architecture: 0.9, logic: 0.9, design: 0.9, quick: 0.9, review: 0.9, research: 0.9 };
  const m = { id: 'nvidia/nvidia/nemotron-3-ultra-550b-a55b', name: '', description: '', free: true, input: 0, output: 0, context: 1, reasoning: true, released: '', roles, power: 3 };
  const node = nodes({ ...DEFAULTS, providers: { nvidia: { paid: false, first: false } } }, { nvidia: [m] }, [], []).find(n => n.model === m.id)!;
  useScores(null);
  assert.deepEqual([node.fit.logic, node.fit.design, node.levels], [0.4, 0.9, [2]]);
});

test('orch se suit lui-même : nouvelle version annoncée, commande connue, copie git laissée tranquille', async () => {
  const { findUpdates, followsReleases, newer, SELF, version } = await import('../src/updates.js');
  const mine = (await version(SELF))!;
  assert.equal(mine, JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version);
  const [u] = await findUpdates([SELF], true, { version, latest: async () => '99.0.0' });
  assert.deepEqual([u!.cli, u!.from, u!.to, u!.run], ['orch', mine, '99.0.0', ['npm', 'install', '-g', 'https://github.com/babaissandiaye20/orch/releases/latest/download/orch.tgz']]);
  assert.deepEqual(await findUpdates([SELF], true, { version, latest: async () => mine }), []);
  assert.ok(newer('0.1.0', mine));
  assert.equal(typeof followsReleases(), 'boolean');
});

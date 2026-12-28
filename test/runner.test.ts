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
  assert.equal(hideKeys('Invalid API key: sk-proj-abc123def456'), 'Invalid API key: ***');
  assert.equal(hideKeys('401 for Bearer abcdef0123456789'), '401 for Bearer ***');
  assert.equal(hideKeys('model sk not found, task risk-assessment'), 'model sk not found, task risk-assessment');
});

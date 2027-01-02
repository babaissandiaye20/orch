import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { render } from 'ink-testing-library';
import { Menu } from '../src/input.js';

const tick = () => new Promise(r => setTimeout(r, 30));
const items = ['codex', 'kimi', 'mimo'].map(label => ({ label, value: label }));

test('cases à cocher : Espace coche, Entrée renvoie les cochées', async () => {
  let chosen: number[] | null = null, picked: string | null = null;
  const ui = render(<Menu title="IA" items={items} checks={{ checked: [false, true, false], onDone: c => { chosen = c; } }}
    onSelect={v => { picked = v; }} onCancel={() => {}} />);
  await tick();
  assert.match(ui.lastFrame() ?? '', /○ codex[\s\S]*◉ kimi/);
  ui.stdin.write(' ');           // coche codex
  await tick();
  ui.stdin.write('\u001B[B'); await tick(); ui.stdin.write(' '); // décoche kimi
  await tick();
  ui.stdin.write('\r');
  await tick();
  assert.deepEqual(chosen, [0]);
  assert.equal(picked, null, 'Entrée ne fait pas de choix unique en mode cases');
  ui.unmount();
});

test('sans cases, Espace filtre comme avant et Entrée choisit', async () => {
  let picked: string | null = null;
  const ui = render(<Menu title="IA" items={items} onSelect={v => { picked = v; }} onCancel={() => {}} />);
  await tick();
  ui.stdin.write('mo'); await tick();
  ui.stdin.write('\r'); await tick();
  assert.equal(picked, 'mimo');
  ui.unmount();
});

test('cases à cocher : Échap prévient le panneau (au démarrage = « aucune », plus reposée)', async () => {
  let cancelled = 0, closed = 0;
  const ui = render(<Menu title="IA" items={items} checks={{ checked: [false, false, false], onDone: () => {}, onCancel: () => { cancelled++; } }}
    onSelect={() => {}} onCancel={() => { closed++; }} />);
  await tick();
  ui.stdin.write('\u001B');
  await tick(); await tick();
  assert.equal(cancelled, 1);
  assert.equal(closed, 1);
  ui.unmount();
});

test('question d’un agent : « oui à tout » passe en auto, et n’est jamais le premier choix', async () => {
  const { Permit } = await import('../src/views.js');
  let auto = 0, replies = 0;
  const ui = render(<Permit question={{ tool: 'Bash', detail: 'npm ci', rules: [], by: 'claude', title: 'x' }} more={0} active onReply={() => { replies++; }} onAuto={() => { auto++; }} />);
  await tick();
  assert.match(ui.lastFrame() ?? '', /❯ 1\. Yes\s/);
  ui.stdin.write('\u001B[A'); // le dernier choix
  await new Promise(r => setTimeout(r, 700));
  ui.stdin.write('\r');
  await tick();
  assert.deepEqual([auto, replies], [1, 0]);
  ui.unmount();
});

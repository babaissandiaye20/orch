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

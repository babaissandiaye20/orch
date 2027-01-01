import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyse, clean, StatsStore, statsServer, sure, vet } from '../src/stats.js';

const run = (o: object = {}) => ({ at: 1_798_000_000_000, role: 'logic', route: 'claude:sonnet', level: 2, ok: 1, review: null, checked: null, accepted: null, ms: 1000, tokens: 500, skills: null, ...o });

test('collecte : seul un essai de la forme attendue entre', () => {
  assert.ok(clean(run()));
  for (const bad of [run({ role: 'hack' }), run({ route: '../etc/passwd x' }), run({ ok: 2 }), run({ level: 7 }), run({ skills: 'a b' }), run({ ms: -1 }), run({ task: 'secret' }) && { ...run(), at: 'x' }, null])
    assert.equal(clean(bad), null, JSON.stringify(bad));
  assert.equal('task' in clean({ ...run(), task: 'secret' })!, false, 'un champ en trop n’est pas gardé');
});

test('analyse : qualité sûre, rapidité médiane, apport des skills', () => {
  const runs = [
    ...Array.from({ length: 8 }, (_, i) => run({ at: i + 1, skills: 'tdd', ms: 1000 + i })),
    ...Array.from({ length: 8 }, (_, i) => run({ at: 100 + i, ok: i < 4 ? 1 : 0 })),
    run({ at: 200, route: 'x:new', accepted: 0 }),
  ] as never;
  const r = analyse(runs);
  const sonnet = r.models.find(m => m.route === 'claude:sonnet')!;
  assert.equal(sonnet.runs, 16); assert.equal(sonnet.quality, 0.75);
  assert.ok(sonnet.sure < sonnet.quality && sonnet.sure > 0.5);
  assert.equal(r.models.find(m => m.route === 'x:new')!.quality, 0, 'refusé par l’utilisateur = échec');
  const tdd = r.skills.find(s => s.skill === 'tdd')!;
  assert.deepEqual([tdd.quality, tdd.without, tdd.lift], [1, 0.5, 0.5]);
  assert.ok(sure(1, 1) < sure(50, 50), 'un seul essai prouve moins que cinquante');
});

test('serveur : POST /v1/runs puis GET /v1/report, doublons ignorés', async () => {
  const store = new StatsStore(':memory:'), server = statsServer(store);
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const { port } = server.address() as { port: number }, base = `http://127.0.0.1:${port}`;
  const post = (body: unknown) => fetch(`${base}/v1/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const install = '123e4567-e89b-12d3-a456-426614174000';
  assert.deepEqual(await (await post({ install, runs: [run(), run({ role: 'hack' })] })).json(), { kept: 1, refused: 1 });
  assert.deepEqual(await (await post({ install, runs: [run()] })).json(), { kept: 0, refused: 0 });
  assert.equal((await post({ install: 'moi', runs: [] })).status, 400);
  const report = await (await fetch(`${base}/v1/report`)).json() as { runs: number; installs: number };
  assert.deepEqual([report.runs, report.installs], [1, 1]);
  assert.equal((await fetch(`${base}/v1/autre`)).status, 404);
  server.close(); store.close();
});

test('plafond global : personne n’efface les données d’un autre', async () => {
  process.env.ORCH_STATS_MAX_ROWS = '10';
  const { StatsStore: Fresh } = await import(`../src/stats.js?cap=${Date.now()}`) as typeof import('../src/stats.js');
  const store = new Fresh(':memory:');
  const a = '11111111-1111-1111-1111-111111111111', b = '22222222-2222-2222-2222-222222222222';
  store.add(a, Array.from({ length: 4 }, (_, i) => run({ at: i + 1 })));
  store.add(b, Array.from({ length: 6 }, (_, i) => run({ at: i + 1 })));
  assert.throws(() => store.add('33333333-3333-3333-3333-333333333333', [run({ at: 99 })]), /server full/, 'un nouveau venu ne pousse personne dehors');
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(store.add(b, [run({ at: 50 }), run({ at: 51 })]), { kept: 2, refused: 0 }, 'b remplace ses propres anciens essais');
  const r = store.report();
  assert.deepEqual([r.runs, r.installs], [10, 2]);
  delete process.env.ORCH_STATS_MAX_ROWS;
  store.close();
});

test('tokens d’entrée et de sortie : acceptés, stockés, médianes des essais réussis dans le rapport', () => {
  const store = new StatsStore(':memory:');
  const run = (at: number, ok: 0 | 1, tin: number, tout: number) => ({ at, role: 'logic', route: 'claude:sonnet', level: 2, ok, review: null, checked: null, accepted: null, ms: 1000, tokens: tin + tout, tokens_in: tin, tokens_out: tout, skills: null });
  const id = '123e4567-e89b-42d3-a456-426614174000';
  store.add(id, [run(1_798_000_000_000, 1, 900, 100), run(1_798_000_000_001, 1, 1100, 300), run(1_798_000_000_002, 0, 5, 5)]);
  const line = store.report().models.find(m => m.route === 'claude:sonnet')!;
  assert.deepEqual([line.tokensIn, line.tokensOut], [1000, 200], 'l’échec ne compte pas');
  assert.equal(clean({ ...run(1, 1, 1, 1), tokens_in: -3 }), null, 'valeur invalide refusée');
});

test('zone d’attente : 3 installations au moins, une voix chacune, un tricheur ne déplace pas la médiane', () => {
  const from = (install: string, n: number, ok: number, tokens = 1000) => Array.from({ length: n }, (_, i) => ({ ...run({ at: i + 1, route: 'x:new', role: 'logic', ok, tokens, tokens_in: null, tokens_out: null, review: null, checked: null, accepted: null }), install })) as never[];
  assert.deepEqual(vet([...from('a', 50, 1), ...from('b', 50, 1)]), [], 'deux installations ne suffisent pas');
  assert.deepEqual(vet([...from('a', 3, 1), ...from('b', 3, 1), ...from('c', 2, 1)]), [], 'deux essais ne font pas une voix');
  const [line] = vet([...from('a', 3, 1), ...from('b', 3, 1), ...from('liar', 1000, 0, 9)]);
  assert.deepEqual([line!.installs, line!.quality], [3, 1]);
});

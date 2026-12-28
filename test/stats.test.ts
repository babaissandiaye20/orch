import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyse, clean, StatsStore, statsServer, sure } from '../src/stats.js';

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

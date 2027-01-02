#!/usr/bin/env node
import { parseArgs } from 'node:util';

// node:sqlite est encore signalé « expérimental » par Node 22 ; ce message casserait l'affichage.
process.removeAllListeners('warning');
process.on('warning', w => { if (w.name !== 'ExperimentalWarning') console.error(w.message); });

import { chmodSync, mkdirSync } from 'node:fs';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';
import { HOME, loadConfig, hasConfig, modelFor } from './config.js';
import { setLanguage, t } from './i18n.js';

// Node abandonne chaque adresse après 250 ms : trop peu sur une connexion lointaine ou chargée.
setDefaultAutoSelectFamilyAttemptTimeout(5000);

async function main(): Promise<number> {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  chmodSync(HOME, 0o700); // historique et clés : réservés à l'utilisateur
  setLanguage(loadConfig().language);
  if (process.env.ORCH_DEPTH) { console.error(t().nested); return 4; }
  const { registerClis, knownClis } = await import('./clis.js');
  const unreadable = registerClis();
  if (unreadable.length) console.error(t().badSheet(unreadable.join(', ')));
  const { values: v, positionals } = parseArgs({ allowPositionals: true, options: {
    cli: { type: 'string' }, model: { type: 'string' }, role: { type: 'string' }, level: { type: 'string' },
    plan: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' }, why: { type: 'boolean' }, solo: { type: 'boolean' }, 'no-verify': { type: 'boolean' }, auto: { type: 'boolean' }, skill: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  // « orch help » est une commande, pas une demande à envoyer aux IA.
  if (v.help || (positionals.length === 1 && ['help', 'aide'].includes(positionals[0]!))) { console.log(t().usage); return 0; }
  // Tout premier lancement, dans un terminal : on demande la langue avant le reste (anglais si on appuie sur Entrée).
  const { saveConfig } = await import('./config.js');
  // Noté avant d'enregistrer la langue : la langue seule ne vaut pas configuration, la connexion des IA doit suivre.
  const firstStart = !hasConfig();
  if (firstStart && process.stdin.isTTY && positionals[0] !== 'connect') {
    const { createInterface } = await import('node:readline/promises');
    const { askLanguage } = await import('./language.js');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const config = loadConfig();
    try { config.language = await askLanguage(rl); } finally { rl.close(); }
    saveConfig(config); setLanguage(config.language);
  }

  const [{ ROLES }, { installed }] = await Promise.all([import('./types.js'), import('./runner.js')]);
  const cli = v.cli === 'kiro' ? 'kiro-cli' : v.cli;
  if (cli && !knownClis().includes(cli as never)) throw new Error(t().badCli(cli, knownClis().join(', ')));
  if (v.model && !cli) throw new Error(t().modelNeedsCli);
  if (v.role && !(v.role in ROLES)) throw new Error(t().badRole(v.role, Object.keys(ROLES).join(', ')));
  if (v.level && !['1', '2', '3'].includes(v.level)) throw new Error(t().badLevel);
  // Un signal doit passer par « exit », qui arrête les agents lancés.
  for (const s of ['SIGTERM', 'SIGHUP'] as const) process.on(s, () => process.exit(143));

  const command = positionals.length === 1 ? positionals[0] : undefined;
  // Statistiques partagées : un serveur de collecte et d'analyse, et l'envoi de ses propres essais.
  if (positionals[0] === 'stats-server' && positionals.length <= 2) {
    const { StatsStore, statsServer } = await import('./stats.js');
    const port = Number(positionals[1] ?? 7878), host = process.env.ORCH_STATS_HOST ?? '127.0.0.1';
    const server = statsServer(new StatsStore());
    await new Promise<void>(done => server.listen(port, host, done));
    console.log(t().statsListening(`http://${host}:${port}`));
    await new Promise(() => {}); // jusqu'à Ctrl+C
  }
  if (positionals[0] === 'share' && positionals.length === 2) {
    const { installId } = await import('./stats.js');
    const { Journal } = await import('./journal.js');
    const url = new URL('/v1/runs', positionals[1]), journal = new Journal(process.cwd());
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error(t().httpsOnly);
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ install: installId(), runs: journal.export() }), signal: AbortSignal.timeout(30_000), redirect: 'error' }); // une redirection pourrait mener hors de https
    journal.close();
    const r = await response.json().catch(() => ({})) as { kept?: number; refused?: number; error?: string };
    // La réponse vient d'un serveur distant : ni séquence de terminal, ni texte sans fin à l'écran.
    const plain = (v: unknown) => typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 200) : '';
    const whole = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 ? v as number : 0;
    if (!response.ok) throw new Error(`${response.status} ${plain(r.error)}`);
    console.log(t().shared(whole(r.kept), whole(r.refused)));
    return 0;
  }
  const { connect } = await import('./connect.js');
  if (command === 'connect') return connect();
  const interactive = !positionals.length;
  if (interactive && !(process.stdin.isTTY && process.stdout.isTTY)) { console.log(t().usage); return 2; }
  if (interactive && firstStart) { console.log(t().firstRun); if (await connect()) return 1; }

  const config = loadConfig();
  // Notes des modèles refaites chaque nuit : téléchargées en arrière-plan si la copie a plus de 24 h.
  const { refreshScores } = await import('./scores.js');
  const scoresReady = refreshScores();
  const available = config.enabled.filter(installed);
  const { statusText } = await import('./status.js');
  if (command === 'status') await scoresReady;
  if (command === 'status') { console.log(statusText({ available, config })); return 0; }

  const [{ Catalog, skillDirs }, { Journal }, { runRequest }] = await Promise.all([import('./catalog.js'), import('./journal.js'), import('./session.js')]);
  const cwd = process.cwd(), dirs = skillDirs(cwd, config.skillDirs);
  const catalog = new Catalog(), journal = new Journal(cwd);
  const options = { ...(cli && { cli }), ...(v.model && { model: v.model }), ...(v.role && { role: v.role }), ...(v.level && { level: Number(v.level) }),
    mode: v.auto ? 'auto' : v.plan ? 'plan' : v.yes ? 'edits' : 'ask', ...(v.why && { why: true }), ...(v.solo && { single: true }), ...(v['no-verify'] && { noVerify: true }) } as import('./session.js').Options;
  const env = { cwd, config, catalog, dirs, available, journal };

  if (command === 'export') {
    // Seulement des chiffres et des noms de modèles : de quoi améliorer le choix des modèles, rien sur les projets.
    console.log(JSON.stringify({ orch: 1, exported: new Date().toISOString(), runs: journal.export() }, null, 1));
    journal.close();
    return 0;
  }
  if (command === 'doctor') {
    const { doctor, doctorText } = await import('./doctor.js');
    catalog.sync(dirs);
    const { sections } = await doctor(env);
    console.log(doctorText(sections));
    return sections.some(s => s.lines.some(l => l.ok === false)) ? 1 : 0;
  }
  // orch skills allow <nom> : accepter un skill en attente (il cite une phrase piège, souvent pour apprendre à s'en méfier).
  if (positionals[0] === 'skills' && positionals[1] === 'allow' && positionals.length <= 3) {
    // Sans nom : une erreur, pas une demande envoyée à une IA.
    if (!positionals[2]) { console.error('orch skills allow <name>'); journal.close(); return 1; }
    catalog.sync(dirs);
    const { state: r, paths } = catalog.allow(positionals[2], dirs);
    console.log(r === 'allowed' ? t().skillAllowed(positionals[2]) : r === 'blocked' ? t().skillStillBlocked(positionals[2]) : r === 'several' ? t().skillSeveral(positionals[2]) : t().skillNotHeld(positionals[2]));
    for (const p of paths) console.log(`  ${p.replace(/\p{Cc}/gu, '?')}`);
    journal.close();
    return r === 'allowed' ? 0 : 1;
  }
  if (positionals[0] === 'bench') {
    const { TRIALS, runTrial, sandbox, unrated } = await import('./bench.js');
    const asked = positionals.slice(1);
    const routes = asked.length ? asked.map(a => {
      const [cliName, ...rest] = a.split(':'), model = rest.join(':');
      if (!available.includes(cliName as never) || !model) throw new Error(t().benchBad(a));
      return { cli: cliName as (typeof available)[number], model };
    }) : v.skill ? available.map(cliName => ({ cli: cliName, model: modelFor(config, cliName, 2) })).slice(0, 1) : unrated(config, available);
    if (!routes.length) { console.log(t().benchNone); journal.close(); return 0; }
    // --skill : chaque épreuve sans puis avec ce skill, sur le même modèle ; seul le skill change entre les deux.
    catalog.sync(dirs);
    const skill = v.skill ? catalog.list(dirs).find(k => k.name === v.skill) : undefined;
    if (v.skill && !skill) throw new Error(t().benchSkillUnknown(v.skill));
    if (skill) console.log(t().benchSkillStart(skill.name));
    const tally = { on: [0, 0] as [number, number], off: [0, 0] as [number, number], tokOn: [] as number[], tokOff: [] as number[] };
    const box = sandbox();
    console.log(t().benchStart(routes.length, TRIALS.length));
    if (!box) console.log(t().benchNoBox);
    // Un modèle à la fois, une tâche après l'autre : peu de mémoire, et pas de quota vidé d'un coup.
    for (const route of routes) for (const trial of TRIALS) for (const withSkill of skill ? [false, true] : [false]) {
      const r = await runTrial(route, trial, journal, undefined, undefined, box, withSkill ? [skill!] : []);
      const who = `${route.cli}:${route.model}${withSkill ? ` +${skill!.name}` : skill ? ' (no skill)' : ''}`;
      if (skill && !r.error) { const side = withSkill ? 'on' : 'off'; tally[side][0] += r.ok ? 1 : 0; tally[side][1]++; if (r.ok && r.tokens) (withSkill ? tally.tokOn : tally.tokOff).push(r.tokens); }
      if (r.error === 'skipped') console.log(t().benchSkip(who, trial.name, '—'));
      else if (r.error && !r.ok) console.log(t().benchSkip(who, trial.name, r.error.replace(/\s+/g, ' ').slice(0, 60)));
      else console.log(t().benchLine(who, trial.name, r.ok, r.tokens ? `${Math.round(r.tokens / 100) / 10}k tok` : '', Math.round(r.ms / 1000)));
    }
    if (skill) {
      const mid = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
      const on = mid(tally.tokOn), off = mid(tally.tokOff);
      console.log(t().benchSkillResult(skill.name, `${tally.on[0]}/${tally.on[1]}`, `${tally.off[0]}/${tally.off[1]}`, on && off ? ` · tokens ×${(on / off).toFixed(2)}` : ''));
    }
    console.log(t().benchDone);
    journal.close();
    return 0;
  }
  if (interactive) {
    catalog.sync(dirs);
    const [{ render }, { App }] = await Promise.all([import('ink'), import('./ui.js')]);
    await render(<App env={env} journal={journal} initial={options} />, { exitOnCtrlC: false }).waitUntilExit();
    return 0;
  }
  const { askJev, jevAvailable } = await import('./jev.js');
  catalog.refresh(dirs, jevAvailable() ? askJev : null).catch(e => console.error(`• ${t().catalogError((e as Error).message)}`));
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  const isTeam = positionals[0] === 'team' && positionals.length <= 2;
  let task = isTeam ? positionals[1] ?? '' : positionals.join(' ');
  const seen = new Map<number, string>();
  const { runHooks } = await import('./hooks.js');
  if (!options.why) await runHooks('start', cwd, cwd, controller.signal, { ORCH_TASK: task });
  const hooks: import('./session.js').Hooks = {
    onNote: note => console.error(`• ${note}`),
    // Sans personne pour répondre (script, CI), rien n'est appliqué : le travail est gardé et son chemin affiché.
    approve: async ({ diff }) => {
      if (!process.stdin.isTTY || !process.stderr.isTTY) return 'refuse';
      const { createInterface } = await import('node:readline/promises');
      const { wrap } = await import('./views.js');
      console.error(wrap(diff.split('\n').map(text => ({ text })), 10_000).map(l => l.text).join('\n'));
      const ask = createInterface({ input: process.stdin, output: process.stderr });
      try { return /^(y|yes|o|oui|j|ja|是)$/i.test((await ask.question(t().applyNow, { signal: controller.signal })).trim()) ? 'accept' : 'refuse'; }
      catch { return 'refuse'; } finally { ask.close(); }
    },
    onAgents: agents => agents.forEach(a => {
      const line = `${a.status} ${a.route?.cli ?? ''} ${a.activity}`;
      if (seen.get(a.id) !== line) { seen.set(a.id, line); console.error(`  [${a.id}] ${line}`); }
    }),
  };
  if (isTeam) {
    const [{ runTeam }, { runGoal }] = await Promise.all([import('./team.js'), import('./follow.js')]);
    const show = { ...hooks, onRound: (done: string, o: import('./session.js').Outcome) => { console.log(`${o.output}\n`); console.error(`— ${o.by}`); journal.add({ task: done, by: o.by, output: o.output, files: o.files }); } };
    const build = await runTeam(task, options, env, controller.signal, show);
    if (build) await runGoal(build, () => journal.last(), () => options, env, controller.signal, show);
    await runHooks('done', cwd, cwd, controller.signal, { ORCH_TASK: task });
    return build ? 0 : 1;
  }
  const { output, by, files } = await runRequest(task, journal.last(), { ...options, said: task }, env, controller.signal, hooks);
  console.log(output);
  console.error(`— ${by}`);
  if (!options.why) { journal.add({ task, by, output, files }); await runHooks('done', cwd, cwd, controller.signal, { ORCH_TASK: task }); }
  return 0;
}

main().then(code => process.exit(code), (e: Error) => { console.error(`✗ ${e.message}`); process.exit(1); });

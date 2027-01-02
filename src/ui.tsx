import { useEffect, useRef, useState } from 'react';
import { Banner, THEME } from './brand.js';
import { ring } from './sound.js';
import { homedir } from 'node:os';
import { basename } from 'node:path';
import { Box, Static, Text, useApp, useInput } from 'ink';
import { spawn } from 'cross-spawn';
import { ADAPTERS } from './adapters.js';
import { parseCommand, COMMANDS } from './commands.js';
import { skillDirs } from './catalog.js';
import { registerClis } from './clis.js';
import { doctor, doctorText } from './doctor.js';
import { installed } from './runner.js';
import { findUpdates, followsReleases, SELF } from './updates.js';
import { activePauses, modelFor, togglePrivate } from './config.js';
import { checkAll, EVERY, heartbeat } from './heartbeat.js';
import { t } from './i18n.js';
import { isFollowUp } from './local.js';
import { Menu, Prompt, Secret } from './input.js';
import { askJev, jevAvailable } from './jev.js';
import type { Journal, Task } from './journal.js';
import { runHooks } from './hooks.js';
import { listModels } from './models.js';
import { Markdown } from './markdown.js';
import { panels, type Panel } from './panels.js';
import { forgetShadow, protectable, repository } from './repo.js';
import type { Choice } from './scheduler.js';
import { nextTask, runGoal } from './follow.js';
import { loadTeam, runTeam } from './team.js';
import type { GoalHooks } from './follow.js';
import { MODES, runRequest, type AgentView, type Answer, type Change, type Env, type Options, type WorkMode } from './session.js';
import { spentText, statusText, usageText } from './status.js';
import { ROLES, type Level, type Role } from './types.js';
import type { Reply } from './live.js';
import { AgentsView, Permit, Review, type Question } from './views.js';

interface Item { id: number; kind: 'user' | 'note' | 'answer' | 'error'; text: string; by?: string }
const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
const clock = (ms: number) => ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round(ms % 60_000 / 1000)} s`;

function Agents({ agents }: { agents: AgentView[] }) {
  const [tick, setTick] = useState(0);
  useEffect(() => { const timer = setInterval(() => setTick(n => n + 1), 120); return () => clearInterval(timer); }, []);
  const icon = { waiting: '○', working: FRAMES[tick % FRAMES.length]!, done: '●', failed: '✗' };
  const color = { waiting: 'gray', working: THEME.warm, done: 'green', failed: 'red' };
  return (
    <Box flexDirection="column" marginY={1}>
      {!agents.length && <Text color={THEME.accent}>{icon.working} {t().thinking}</Text>}
      {agents.map(a => (
        <Box key={a.id} flexDirection="column">
          <Text wrap="truncate"><Text color={color[a.status]}>{icon[a.status]} </Text><Text bold>{a.title.replace(/\s+/g, ' ').slice(0, 50)}</Text>
            {a.route ? <Text color="magenta">  {a.route.cli} · {a.route.model}</Text> : null}<Text dimColor>  {clock((a.endedAt ?? Date.now()) - a.startedAt)}</Text></Text>
          {a.activity ? <Text dimColor wrap="truncate">  ⎿ {a.activity}</Text> : null}
          {a.files?.length ? <Text color="yellow" wrap="truncate">  ✎ {a.files.slice(-6).join('   ')}{a.files.length > 6 ? `   … ${a.files.length}` : ''}</Text> : null}
          {a.spent && spentText(a.spent) ? <Text dimColor wrap="truncate">  Σ {spentText(a.spent)}</Text> : null}
        </Box>
      ))}
    </Box>
  );
}

export function App({ env, journal, initial }: { env: Env; journal: Journal; initial: Options }) {
  const { exit, suspendTerminal } = useApp();
  const [items, setItems] = useState<Item[]>([]);
  const [agents, setAgents] = useState<AgentView[]>([]);
  const [options, setOptions] = useState<Options>(initial);
  const [queue, setQueue] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [menu, setMenu] = useState<Panel | null>(null);
  const [viewing, setViewing] = useState(false);
  const [review, setReview] = useState<{ change: Change; answer(a: Answer): void } | null>(null);
  const [questions, setQuestions] = useState<{ id: number; question: Question; answer(r: Reply): void }[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const asking = questions[0];
  const mode: WorkMode = options.mode ?? 'ask', latest = useRef(mode);
  latest.current = mode;
  // Lus entre deux tours : réglages changés et messages écrits pendant le travail.
  const wanted = useRef(options), waiting = useRef(0);
  wanted.current = options; waiting.current = queue.length;
  const [leaving, setLeaving] = useState(false);
  const [asked, setAsked] = useState<string[]>(() => journal.last().map(turn => turn.task));
  const nextId = useRef(0), abort = useRef<AbortController | null>(null);
  const say = (kind: Item['kind'], text: string, by?: string) => setItems(all => [...all, { id: nextId.current++, kind, text, ...(by && { by }) }]);

  const working = useRef(false);
  working.current = busy || queue.length > 0;
  const handOver = async (cli: string, args: string[], cwd: string): Promise<boolean> => {
    if (working.current) return false;
    await suspendTerminal(async () => {
      const ignore = () => {}; // Ctrl-C s'adresse à la CLI ouverte, pas à orch
      process.on('SIGINT', ignore);
      try {
        await new Promise<void>((done, fail) => spawn(cli, args, { cwd, stdio: 'inherit' }).on('error', fail).on('close', () => done()));
      } finally { process.off('SIGINT', ignore); }
    });
    return true;
  };
  const screen = useRef(0); // nouvel écran = filtre et curseur remis à zéro
  const screens = useRef(panels(env, journal, { handOver, show: panel => { screen.current++; setMenu(panel); }, say: text => say('note', text), fail: text => say('error', text) }));

  // Catalogue tenu à jour : un skill ajouté par n'importe quelle CLI est utilisable aussitôt.
  const reload = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    let closed = false;
    const refresh = async (announce: boolean) => {
      try {
        env.dirs = skillDirs(env.cwd, env.config.skillDirs); // un plugin a pu être ajouté
        const { added, removed } = await env.catalog.refresh(env.dirs, jevAvailable() ? askJev : null);
        if (announce && (added || removed)) say('note', t().catalogUpdated(added, removed));
      } catch (e) { if (!closed) say('note', t().catalogError((e as Error).message)); }
    };
    void refresh(false);
    if (!repository(env.cwd) && !protectable(env.cwd)) say('note', t().noRepo);
    const left = journal.goal();
    if (left) say('note', t().unfinished(left.goal.replace(/\s+/g, ' ').slice(0, 100), left.tasks.filter(x => !x.done).length));
    screens.current.welcome();
    let stop = env.catalog.watch(env.dirs, () => void refresh(true));
    // /reload : skills, dossiers surveillés et fiches de CLI sont relus. Les hooks et les MCP le sont à chaque usage.
    reload.current = async () => {
      const bad = registerClis();
      if (bad.length) say('error', t().badSheet(bad.join(', ')));
      await refresh(true);
      stop();
      stop = env.catalog.watch(env.dirs, () => void refresh(true));
      const list = env.catalog.list(env.dirs), ready = env.config.enabled.filter(installed);
      env.available.splice(0, env.available.length, ...ready);
      say('note', t().reloaded(list.length, ready.join(', ')));
      screens.current.welcome();
    };
    void findUpdates(followsReleases() ? [SELF, ...env.available] : env.available).then(found => { if (!closed && found.length) say('note', t().updatesFound(found.map(u => `${u.cli} ${u.from} → ${u.to}`).join(', '))); }, () => {});
    return () => { closed = true; stop(); };
  }, []);

  // Battement de cœur : au démarrage, puis toutes les 5 minutes.
  const [, setBeats] = useState(0);
  useEffect(() => {
    let closed = false;
    const pulse = () => void heartbeat(env.config, env.available).then(({ back, lost }) => {
      if (closed) return;
      if (back.length) say('note', t().cameBack(back.join(', ')));
      if (lost.length) say('note', t().wentAway(lost.join(', ')));
      setBeats(n => n + 1);
    }, () => {});
    pulse();
    const timer = setInterval(pulse, EVERY);
    return () => { closed = true; clearInterval(timer); };
  }, []);
  const paused = activePauses();

  useEffect(() => {
    if (busy || !queue.length) return;
    const [task, ...rest] = queue as [string, ...string[]];
    setQueue(rest);
    setBusy(true);
    setAgents([]);
    setViewing(false);
    say('user', task);
    const controller = abort.current = new AbortController();
    const permit = (question: Question, gone: AbortSignal) => new Promise<Reply>(done => {
      if (latest.current === 'auto') return done({ allow: true }); // mode changé pendant le travail
      const id = nextId.current++;
      const answer = (r: Reply) => { gone.removeEventListener('abort', leave); setQuestions(q => q.filter(x => x.id !== id)); done(r); };
      const leave = () => answer({ allow: false });
      if (gone.aborted) return done({ allow: false });
      gone.addEventListener('abort', leave, { once: true });
      setViewing(false);
      void runHooks('waiting', env.cwd, env.cwd, controller.signal);
      ring(env.config.sound); // un agent attend : ton son, sinon la sonnerie du terminal
      setQuestions(q => [...q, { id, question, answer }]);
    });
    const approve = (change: Change) => new Promise<Answer>(done => {
      if (latest.current === 'edits' || latest.current === 'auto') return done('accept'); // mode changé pendant le travail
      const answer = (a: Answer) => { controller.signal.removeEventListener('abort', refuse); setReview(null); done(a); };
      const refuse = () => answer('refuse');
      controller.signal.addEventListener('abort', refuse, { once: true });
      setViewing(false);
      void runHooks('waiting', env.cwd, env.cwd, controller.signal);
      setReview({ change, answer });
    });
    const kept = isFollowUp(task) ? journal.goal() : null, idea = /^\/team\b\s*([\s\S]*)$/.exec(task)?.[1];
    let goal = kept?.goal ?? task; // « continue » reprend le but gardé, même après une coupure
    void runHooks('start', env.cwd, env.cwd, controller.signal, { ORCH_TASK: goal });
    let step = goal; // ce qui est en cours : la demande, puis chaque suite
    const show: GoalHooks = { onAgents: setAgents, onNote: note => say('note', note), approve, permit,
      onTasks: (list, over) => { setTasks(over ? [] : list); if (over) journal.dropGoal(); else journal.keepGoal(goal, list); },
      waiting: () => waiting.current > 0,
      onRound: (done, { output, by, files, next }) => {
        say('answer', output, files.length ? `${by} · ${t().files(files.length, files.slice(0, 8).join(', ') + (files.length > 8 ? '…' : ''))}` : by);
        if (options.why) return;
        journal.add({ task: done, by, output: next?.length ? `${output}\n\n${t().leftToDo(next.map((s, i) => `${i + 1}. ${s}`).join('\n'))}` : output, files });
        if (next?.length) step = nextTask(goal, next);
      } };
    const work = async () => {
      if (idea !== undefined) {
        const build = await runTeam(idea, wanted.current, env, controller.signal, show);
        if (!build) return;
        say('note', t().teamBuilds);
        goal = step = build;
      }
      await runGoal(goal, () => journal.last(), () => wanted.current, env, controller.signal, show, undefined, kept?.tasks);
    };
    void work()
      .then(async () => { await runHooks('done', env.cwd, env.cwd, controller.signal, { ORCH_TASK: goal }); })
      .catch((e: Error) => {
        // Gardé en mémoire : « continue » doit savoir ce qui n'a pas été fini.
        if (!options.why && !(isFollowUp(task) && !journal.last().length)) journal.add({ task: step, by: 'orch', output: t().interrupted(e.message), files: [] });
        if (controller.signal.aborted) { say('error', t().stopped); setQueue([]); }
        else say('error', e.message);
      })
      .finally(() => { setReview(null); setBusy(false); });
  }, [busy, queue]);

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      if (busy) abort.current?.abort();
      else if (leaving) exit();
      else { setLeaving(true); setTimeout(() => setLeaving(false), 2000); }
    } else if (key.tab && key.shift) {
      const cycle: WorkMode[] = ['ask', 'edits', 'plan']; // « auto » se choisit dans /mode, pas par accident
      change({ mode: cycle[(cycle.indexOf(mode) + 1) % cycle.length]! });
    } else if (key.escape && busy) abort.current?.abort();
    else if (key.ctrl && input === 'd' && !busy) exit();
  }, { isActive: !menu && !viewing && !review && !asking });
  // Pendant une question, Échap répond « non » ; Ctrl-C arrête tout.
  useInput((input, key) => { if (key.ctrl && input === 'c') abort.current?.abort(); }, { isActive: Boolean(asking) && !menu });

  const change = (o: Partial<Options>) => { setOptions(p => ({ ...p, ...o })); setMenu(null); };
  const choose = (choice: Choice) => setOptions(({ cli, model, ...p }) => { setMenu(null); return { ...p, ...choice }; });

  // Passer en auto répond aussi aux questions déjà posées.
  useEffect(() => { if (mode === 'auto') questions.forEach(q => q.answer({ allow: true })); }, [mode, questions]);

  const modelMenu = () => {
    const title = t().whichAi;
    const build = (found: Partial<Record<string, string[]>>, loading: boolean): Panel => ({
      title, ...(loading && { loading: t().loading }),
      items: [
        { label: t().automatic, hint: t().autoHint, value: () => choose({}) },
        ...env.available.flatMap(cli => [
          { label: cli, hint: t().byLevel, value: () => choose({ cli }) },
          ...[...new Set([...ADAPTERS[cli].knownModels, ...env.config.models[cli], ...(found[cli] ?? [])])]
            .map(model => ({ label: `${cli} · ${model}`, value: () => choose({ cli, model }) })),
        ]),
      ],
    });
    setMenu(build({}, true));
    const found: Partial<Record<string, string[]>> = {};
    let left = env.available.length;
    for (const cli of env.available) {
      void listModels(cli).then(models => { found[cli] = models; left--; setMenu(m => m?.title === title ? build(found, left > 0) : m); });
    }
  };

  const placed = useRef(false); // hors d'un dépôt git, on demande une fois où travailler
  const submit = (text: string) => {
    setAsked(a => [...a, text]);
    if (!text.startsWith('/')) {
      const start = () => { placed.current = true; setMenu(null); setQueue(q => [...q, text]); };
      return placed.current || repository(env.cwd) || protectable(env.cwd) || !screens.current.projects(text, start) ? setQueue(q => [...q, text]) : undefined;
    }
    const command = parseCommand(text);
    if (!command) return say('error', t().unknown(text));
    const { name, value } = command;
    const toggle = (key: 'why' | 'single' | 'noVerify') => change({ [key]: !options[key] });
    switch (name) {
      case 'quit': abort.current?.abort(); return exit();
      case 'model': return modelMenu();
      case 'why': return toggle('why');
      case 'agents': return agents.length ? setViewing(true) : say('note', t().noAgents);
      case 'mode': return setMenu({ title: t().whichMode, items: MODES.map(m => ({ label: `${m === mode ? '● ' : '  '}${t().modes[m]}`, hint: t().modeHints[m], value: () => change({ mode: m }) })) });
      case 'project': return working.current ? say('error', t().waitAgents) : void screens.current.projects();
      case 'provider': return void screens.current.providers();
      case 'settings': return screens.current.settings();
      case 'team': {
        try { say('note', t().teamIs(loadTeam().map(m => `${m.title} → docs/team/${m.writes}`).join(' · '))); } catch (e) { return say('error', (e as Error).message); }
        return setQueue(q => [...q, text]);
      }
      case 'solo': return toggle('single');
      case 'verify': return toggle('noVerify');
      case 'role': return setMenu({ title: t().taskType, items: [
        { label: t().automatic, value: () => setOptions(({ role, ...p }) => { setMenu(null); return p; }) },
        ...(Object.keys(ROLES) as Role[]).map(role => ({ label: role, value: () => change({ role }) }))] });
      case 'level': return setMenu({ title: t().difficulty, items: [
        { label: t().automatic, value: () => setOptions(({ level, ...p }) => { setMenu(null); return p; }) },
        ...t().levels.map((label, i) => ({ label, hint: env.available.map(c => `${c}: ${modelFor(env.config, c, (i + 1) as Level)}`).join(' · '), value: () => change({ level: (i + 1) as Level }) }))] });
      case 'skills': {
        if (/^add\b/.test(value)) {
          const source = value.slice(3).trim();
          return source ? screens.current.installSkill(source, () => reload.current()) : say('note', t().skillUsage);
        }
        const found = env.catalog.search(env.dirs, value);
        return say('note', `${t().found(found.length, value)}\n${found.slice(0, 15).map(s => `  ${s.name}${s.clis?.length ? ` [${t().native(s.clis.join(', '))}]` : ''} — ${s.description.slice(0, 80)}`).join('\n')}`);
      }
      case 'private': return say('note', togglePrivate(env.config, env.cwd) ? t().privateOn : t().privateOff);
      case 'btw': {
        // À côté du travail en cours : une IA rapide, en lecture seule, sans vérification ni partage ; rien n'est modifié.
        if (!value.trim()) return say('error', t().btwUsage);
        say('note', t().btwAsking);
        const aside = new AbortController();
        void runRequest(`${value}\n\n(Side question asked while other agents are working. Answer briefly. Change nothing.)`, journal.last(),
          { mode: 'plan', single: true, noVerify: true, role: 'quick', level: 1 }, env, aside.signal,
          { onAgents: () => {}, onNote: () => {}, approve: async () => 'refuse' })
          .then(o => say('answer', o.output, `btw · ${o.by}`))
          .catch((e: Error) => say('error', t().btwFailed(e.message)));
        return;
      }
      case 'history': return screens.current.history();
      case 'forget': journal.clear(); forgetShadow(env.cwd); return say('note', t().forgotten);
      case 'check':
        say('note', t().checkingAll);
        return void checkAll(env.config, env.available).then(all => {
          say('note', `\n${all.map(c => `  ${c.ok ? '✓' : '✗'} ${c.cli} · ${c.model}  ${c.ok ? clock(c.ms) : c.error}`).join('\n')}`);
          setBeats(n => n + 1);
        }, (e: Error) => say('error', e.message));
      case 'reload': return void reload.current().catch((e: Error) => say('error', e.message));
      case 'mcp': return void screens.current.mcp().catch((e: Error) => say('error', e.message));
      case 'update': return void screens.current.updates().catch((e: Error) => say('error', e.message));
      case 'doctor':
        say('note', t().drLooking);
        return void doctor(env).then(r => { say('note', `\n${doctorText(r.sections)}`); setBeats(n => n + 1); }, (e: Error) => say('error', e.message));
      case 'clis': return screens.current.clis();
      case 'usage': return say('note', `\n${usageText(journal)}`);
      case 'status': return say('note', `\n${statusText(env)}`);
      case 'help': return say('note', `${COMMANDS().map(([n, h]) => `  /${n.padEnd(12)}${h}`).join('\n')}\n  ${t().keys}`);
    }
  };

  const flags = [options.role, options.level && t().levels[options.level - 1], options.why && t().flagWhy, options.single && t().flagSolo, options.noVerify && t().flagNoVerify].filter(Boolean);
  return (
    <>
      <Static items={[{ id: -1, kind: 'note', text: '' } as Item, ...items]}>
        {item => item.id === -1 ? (
          <Box key="title"><Banner tagline={t().tagline} details={`${env.cwd.replace(homedir(), '~')} · ${env.available.join(', ') || t().noCli} · ${t().skillsCount(env.catalog.list(env.dirs).length)}`} /></Box>
        ) : (
          <Box key={item.id} flexDirection="column" marginTop={item.kind === 'note' ? 0 : 1}>
            {item.kind === 'user' ? <Text><Text color={THEME.accent} bold>› </Text><Text bold>{item.text}</Text></Text>
              : item.kind === 'note' ? <Text dimColor>• {item.text}</Text>
                : item.kind === 'error' ? <Text color="red">✗ {item.text}</Text>
                  : <Box><Text color={THEME.accent}>● </Text><Box flexDirection="column" flexShrink={1}><Markdown text={item.text} /><Text dimColor>⎿ {item.by}</Text></Box></Box>}
          </Box>
        )}
      </Static>
      {busy && !viewing && tasks.length > 0 && <Box flexDirection="column" marginTop={1}><Text bold>{t().tasks} {tasks.filter(x => x.done).length}/{tasks.length}</Text>{tasks.slice(-10).map((x, i) => <Text key={i} dimColor={x.done} wrap="truncate">  {x.done ? '☑' : '☐'} {x.text}</Text>)}</Box>}
      {busy && !viewing && !review && <Agents agents={agents} />}
      {asking && <Permit key={asking.id} question={asking.question} more={questions.length - 1} active={!menu && !viewing} onReply={asking.answer} onAuto={() => change({ mode: 'auto' })} />}
      {viewing && agents.length > 0 && <AgentsView agents={agents} onBack={() => setViewing(false)} />}
      {review && !viewing && <Review change={review.change} onAnswer={review.answer} onAcceptAll={() => { change({ mode: 'edits' }); review.answer('accept'); }} />}
      {queue.map((q, i) => <Text key={i} dimColor wrap="truncate">  {t().queued}: {q}</Text>)}
      {menu?.secret ? <Secret key={screen.current} title={menu.title} onSubmit={menu.secret} onCancel={() => setMenu(null)} />
        : menu ? <Menu key={`${screen.current} ${menu.title}`} title={menu.title} items={menu.items} {...(menu.loading && { loading: menu.loading })} {...(menu.checks && { checks: menu.checks })} onSelect={run => run()} onCancel={() => { screens.current.cancel(); setMenu(null); }} />
        : <Prompt active={!viewing && !review && !asking} history={asked} onSubmit={submit} onTab={() => { if (agents.length) setViewing(true); }} />}
      <Text wrap="truncate">  <Text color={{ ask: 'gray', edits: 'magenta', plan: THEME.glow, auto: 'red' }[mode]}>{{ ask: '⏸', edits: '⏵⏵', plan: '◇', auto: '⚠' }[mode]} {t().modes[mode]}</Text><Text dimColor> ({t().cycle})  {env.available.map(c => `${c in paused ? '✗' : '♥'} ${c.replace('-cli', '')}`).join(' ')} · {basename(env.cwd)} · {options.cli ? `${options.cli} · ${options.model ?? t().autoModel}` : t().autoAi}{flags.length ? ` · ${flags.join(' · ')}` : ''}</Text></Text>
      <Text dimColor wrap="truncate">  {leaving ? t().ctrlC : [busy && t().escStop, agents.length > 0 && t().tabAgents, !busy && t().modelHint].filter(Boolean).join(' · ')}</Text>
    </>
  );
}

/** Déroule une demande : interpréter, router, lancer un ou plusieurs agents, réunir, relire. */
import { scoreFor } from './scores.js';
import { existsSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ADAPTERS } from './adapters.js';
import { look as openPage, PHOTOS } from './browser.js';
import type { Catalog } from './catalog.js';
import { runHooks } from './hooks.js';
import { buildCommand, check, testCommand, type Check } from './checks.js';
import { activePauses, isPrivate, modelFor, pause, type Config } from './config.js';
import { heartbeat, lastBeat } from './heartbeat.js';
import { t } from './i18n.js';
import { isFollowUp } from './local.js';
import { interpret } from './interpreter.js';
import { contextFrom, type Journal, type Turn, type Verdict } from './journal.js';
import { freeModels } from './models.js';
import { unfinished, changesBetween, isolate, parsePlan, parseRemaining, projectMap, REMAINING, snapshot, splitPrompt, touched, type Workspace } from './parallel.js';
import { providerModels } from './providers.js';
import { localCheck } from './localmodel.js';
import { freeNode, key, nodes, schedule, type Choice, type Ranked } from './scheduler.js';
import { readDocuments, type Documents } from './documents.js';
import type { Permission, Reply } from './live.js';
import type { Network } from './resilience.js';
import { launch, runWithFallback, type Launch } from './runner.js';
import { answerPrompt, memberTask, parseQuestions, readerPrompt, type Member } from './team.js';
import { criteriaPrompt, fixPrompt, parseCriteria, parseVerdict, verifyPrompt } from './supervisor.js';
import { type Cli, type Decision, type Level, type Role, type Route, type Skill, type Spent } from './types.js';

export interface AgentView {
  id: number; title: string; route?: Route; status: 'waiting' | 'working' | 'done' | 'failed';
  activity: string; startedAt: number; endedAt?: number;
  /** Tout ce qu'il a fait et dit, dans l'ordre. */
  log: { kind: 'tool' | 'text'; text: string }[];
  /** Ce qu'il a changé jusqu'ici ; absent s'il ne fait que lire. */
  diff?: () => Promise<string>;
  /** « + ajouté », « ~ modifié », « − supprimé », en direct. */
  files?: string[];
  spent?: Spent;
  /** Numéro de son essai dans le journal, pour y ajouter les verdicts. */
  run?: number;
}
/** « ask » : approuver avant d'écrire ; « edits » : appliquer sans demander ; « plan » : proposer sans écrire ; « auto » : tout permettre. */
/** « Toujours » ne couvre que du code source ordinaire. Tout autre fichier (configuration, scripts, wrappers, build…) peut changer
 *  ce qu'exécute la vérification : on redemande. Liste de fichiers permis plutôt que d'interdits, pour ne rien oublier. */
const PLAIN_SOURCE = /\.(tsx?|jsx?|mjs|cjs|vue|svelte|py|java|kt|go|rs|rb|php|cs|swift|dart|c|h|cpp|hpp|css|scss|less|html|md|mdx|txt|svg|png|jpe?g|webp|gif|json)$/i;
const NOT_PLAIN = /(^|\/)(scripts|bin|\.mvn|gradle|buildSrc|\.cargo|\.husky|\.github|tools)\/|(^|\/)([^/]*\.config\.[^/]+|[^/]*rc(\.\w+)?|package(-lock)?\.json|tsconfig[^/]*\.json|composer\.json|setup\.py|conftest\.py|noxfile\.py|build\.rs|manage\.py)$/i;
const plainSource = (f: string) => PLAIN_SOURCE.test(f) && !NOT_PLAIN.test(f);

export const MODES = ['ask', 'edits', 'plan', 'auto'] as const;
export type WorkMode = (typeof MODES)[number];
export interface Change { files: string[]; diff: string; test?: { command: string; run(): Promise<Check> } }
export type Answer = 'accept' | 'refuse' | { fix: string };
export interface Options extends Choice { role?: Role; level?: Level; mode?: WorkMode; noVerify?: boolean; /** Montrer la décision sans rien lancer. */ why?: boolean; /** Mots de l'utilisateur lui-même : eux seuls donnent accès à un document. */ said?: string; single?: boolean;
  /** Étape d'équipe : le partage est déjà décidé, chaque rôle écrit son document. */ team?: { idea: string; now: Member[]; all: Member[]; inputs(m: Member): Member[] } }
export interface Hooks { onAgents(agents: AgentView[]): void; onNote(text: string): void; approve(change: Change): Promise<Answer>;
  /** Un agent demande une permission ; absent = refusé. */
  permit?(p: Permission & { by: string; title: string }, gone: AbortSignal): Promise<Reply> }
export interface Outcome { output: string; by: string; files: string[]; /** Ce qui reste de la demande. */ next?: string[]; /** Ne pas enchaîner : refusé, ou défaut non corrigé. */ stop?: boolean }

export interface Env { cwd: string; config: Config; catalog: Catalog; dirs: string[]; available: Cli[]; journal?: Pick<Journal, 'record' | 'success'> & Partial<Pick<Journal, 'used' | 'spend' | 'judge' | 'skillSuccess' | 'skillGain' | 'efficiency'>>; start?: Launch; decide?: typeof interpret; /** Vérifie les IA ; remplacé dans les tests. */ beat?: typeof heartbeat;
  /** Permissions « toujours » de cette session ; oubliées en quittant ou en changeant de projet. */
  rules?: Set<string>;
  /** Mémoire libre, en octets ; remplacé dans les tests. */
  memory?: () => number;
  net?: Network;
  page?: typeof openPage }

/** Mémoire comptée par agent (CLI et ce qu'elle lance) : au-delà de la mémoire libre, tout l'ordinateur ralentit. */
const PER_AGENT = 1200 * 1024 * 1024;
/** Laissé au reste de l'ordinateur : sans cette réserve, le système se bloque ou tue des programmes. */
const RESERVE = 1024 * 1024 * 1024;
const label = (r: Route) => `${r.cli} (${r.model})`;

const PLAN = 'PLAN MODE: change nothing. Study the project, then answer with a short numbered plan: the files to change, what changes in each one, how to verify it, and any decision the user must make.';

export function buildPrompt(task: string, skills: Skill[], history: Turn[], cwd: string, original?: string, map = ''): string {
  const parts = ["You are the worker of an orchestrator: do the task yourself, do not delegate it to another CLI.\nAnswer in the language of the request, with correct spelling even if the request has typos, in a few sentences: what you did, what is not verified."];
  if (original) parts.push(`You work in a protected copy of the project: ${cwd}\nWrite only there, never in the original ${original}: the user approves your changes before they are copied to it. Do not commit. Do not run commands that change a real database or a remote service.`);
  if (skills.length) {
    parts.push(`First read these skills and apply what is relevant, each for its own aspect of the task:\n${skills.map(s => `- ${s.path}`).join('\n')}`);
  }
  if (existsSync(join(cwd, '.orchestrator', 'state.md'))) {
    parts.push('Read .orchestrator/state.md before starting; if you change the project, update it before leaving.');
  }
  parts.push('Do not install programs on the computer, even if a rule asks for a tool that is missing (scanner, linter…): say in your answer that this check was not done, and move on. The dependencies that the project itself needs are allowed.');
  if (original) parts.push('Finish the whole task, checks included. If a command needs an approval, run it anyway: the user is asked and you get the answer. After a refusal, continue with the rest.');
  if (map) parts.push(map);
  if (history.length) parts.push(contextFrom(history));
  return [...parts, `Task:\n${task}`].join('\n\n');
}

export async function runRequest(task: string, history: Turn[], options: Options, env: Env, signal: AbortSignal, hooks: Hooks): Promise<Outcome> {
  // Le sujet de « continue » est la dernière vraie demande.
  const subject = isFollowUp(task) ? history.filter(h => !isFollowUp(h.task)).at(-1)?.task : undefined;
  if (isFollowUp(task) && !subject) throw new Error(t().nothingBefore);
  const mode = options.mode ?? 'ask', auto = mode === 'auto';
  const { config, catalog, dirs, available, start = launch, decide = interpret } = env;
  const agents: AgentView[] = [];
  const update = (agent: AgentView, change: Partial<AgentView>) => { Object.assign(agent, change); hooks.onAgents(agents.map(a => ({ ...a }))); };
  const add = (title: string): AgentView => {
    const agent: AgentView = { id: agents.length + 1, title, status: 'waiting', activity: '', startedAt: Date.now(), log: [] };
    agents.push(agent);
    update(agent, {});
    return agent;
  };

  const rules = env.rules ??= new Set<string>();
  let docs: Documents | undefined;
  const running = new Map<string, number>(); // agents au travail, par CLI
  /** Difficulté de la demande en cours, notée sur chaque essai. */
  const level: { now?: Level } = {};
  const work = async (agent: AgentView, role: Role, routes: Route[], prompt: string, cwd: string, readonly: boolean, skills: Skill[] = []) => {
    // Fichiers touchés, montrés au fil de l'eau ; seulement dans une copie, où tout changement vient de l'agent.
    let looked = 0;
    const look = (now = false) => {
      if (readonly || cwd === env.cwd || (!now && Date.now() - looked < 2000)) return Promise.resolve();
      looked = Date.now();
      return touched(cwd).then(files => update(agent, { files }));
    };
    let held: Cli | undefined;
    // Place réservée dès maintenant : un autre agent planifié au même instant en tient compte.
    const hold = (cli?: Cli) => {
      if (held) running.set(held, running.get(held)! - 1);
      if (cli) running.set(cli, (running.get(cli) ?? 0) + 1);
      held = cli;
    };
    hold(routes[0]?.cli);
    if (before && !readonly) agent.diff = async () => (await changesBetween(env.cwd, before, await snapshot(cwd), 400_000)).diff;
    try {
      const result = await runWithFallback(readonly ? routes.filter(r => !ADAPTERS[r.cli].alwaysWrites) : routes, prompt, {
        rules, ...(hooks.permit && { permit: async (p: Permission, gone: AbortSignal) => {
          const { activity } = agent;
          update(agent, { activity: t().waitingYou });
          const r = await hooks.permit!({ ...p, by: agent.route ? label(agent.route) : '', title: agent.title }, gone);
          if (r.allow && r.remember) p.rules.forEach(rule => rules.add(rule));
          agent.log.push({ kind: 'tool', text: `${r.allow ? '✓' : '✗'} ${p.detail.replace(/\s+/g, ' ').slice(0, 300)}` });
          if (!agent.endedAt) update(agent, { activity });
          return r;
        } }),
        cwd, readonly, auto, readable: [...skills.map(s => dirname(s.path)), ...(cwd === env.cwd ? [] : [env.cwd]), ...(role === 'review' ? [PHOTOS] : []), ...(docs?.dir ? [docs.dir] : [])], documents: docs?.files ?? [], signal, timeoutMs: config.timeoutMinutes * 60_000,
        onRoute: r => { hold(r.cli); update(agent, { route: r, status: 'working', activity: t().starting }); },
        onResult: (r, ok, limited) => {
          if (limited) return;
          const tokens = agent.spent ? agent.spent.input + agent.spent.output : undefined;
          agent.run = env.journal?.record(role, key(r), ok, { ...(level.now && { level: level.now }), skills: skills.map(k => k.name), ms: Date.now() - agent.startedAt, ...(tokens !== undefined && { tokens, tokensIn: agent.spent!.input, tokensOut: agent.spent!.output }) });
        },
        onWait: text => { hooks.onNote(text); update(agent, { activity: text }); },
        onFailure: (r, why) => hooks.onNote(`${label(r)}: ${why}${options.cli ? '' : t().failedNext}`),
        onEvent: e => {
          if (e.type === 'usage') {
            const { spent = { input: 0, cached: 0, output: 0, credits: 0 }, route } = agent, add = e.spent;
            if (route) env.journal?.spend?.(route, add);
            return update(agent, { spent: { input: spent.input + add.input, cached: spent.cached + add.cached, output: spent.output + add.output, credits: spent.credits + add.credits } });
          }
          if (e.type === 'activity' || ADAPTERS[agent.route?.cli ?? 'claude'].text) void look();
          const last = agent.log.at(-1);
          if (e.type === 'activity') agent.log.push({ kind: 'tool', text: e.text });
          else if (e.type === 'text' && last?.kind === 'text') last.text = (last.text + e.text).slice(-20_000);
          else if (e.type === 'text' && e.text.trim()) agent.log.push({ kind: 'text', text: e.text });
          if (agent.log.length > 1000) agent.log.shift();
          if (e.type === 'activity') update(agent, { activity: e.text });
          else if (e.type === 'text' && agent.activity !== t().writing) update(agent, { activity: t().writing });
        },
      }, start, env.net);
      update(agent, { status: 'done', activity: '', endedAt: Date.now() });
      return result;
    } catch (e) {
      update(agent, { status: 'failed', activity: (e as Error).message, endedAt: Date.now() });
      throw e;
    } finally { hold(); await look(true); }
  };
  // Une IA en pause est peut-être revenue : on le lui demande avant de choisir, sans attendre plus de 20 s.
  if (!options.why && Date.now() - lastBeat() > 60_000 && available.some(c => Object.keys(activePauses()).some(k => k === c || k.startsWith(`${c}:`)))) {
    let timer: NodeJS.Timeout | undefined;
    const found = await Promise.race([(env.beat ?? heartbeat)(config, available), new Promise<null>(r => { timer = setTimeout(r, 20_000, null); })]).catch(() => null);
    clearTimeout(timer);
    if (found?.back.length) hooks.onNote(t().cameBack(found.back.join(', ')));
  }
  let before: string | null = null, cwd = env.cwd; // cwd devient la copie protégée quand il y en a une
  // Projet confidentiel : les modèles gratuits d'OpenCode n'y travaillent pas, ni pour comprendre la demande ni pour la faire.
  const secret = isPrivate(config, env.cwd), free = freeModels();
  // Un modèle qui tourne sur cette machine (Ollama, LM Studio) est gratuit aussi, mais rien ne sort : il reste permis.
  const here = localCheck(env.cwd), leaks = (r: Route) => freeNode(r, free) && !here(r.model);
  const cluster = nodes(config, providerModels(), free).filter(n => !(secret && leaks(n)));
  /** Vos tokens mesurés d'abord ; sans 3 essais réussis, ceux que les autres utilisateurs ont mesurés (scores.json). */
  const spending = (role: Role, level: Level) => {
    const mine = new Map([...(env.journal?.efficiency?.(role, level) ?? new Map())].filter(([, s]) => s.runs >= 3));
    // Les valeurs partagées ne servent que sans aucune mesure à vous : elles ne doivent pas servir d'étalon à vos propres mesures.
    if (mine.size) return mine;
    // Une seule source à la fois, pour comparer ce qui est comparable : les mesures des utilisateurs d'orch (entrée + sortie)
    // si au moins deux modèles en ont, sinon les tokens écrits par tâche d'Agent Arena.
    const shared = new Map(cluster.flatMap(n => { const v = scoreFor(n.model)?.tokens?.[role]; return v ? [[key(n), { median: v, runs: 3 }] as const] : []; }));
    if (shared.size >= 2) return shared;
    return new Map(cluster.flatMap(n => { const v = scoreFor(n.model)?.perTask?.outputTokens; return v ? [[key(n), { median: v, runs: 3 }] as const] : []; }));
  };
  const rank = (role: Role, level: Level, skills: Skill[]): Ranked[] =>
    schedule(cluster, { role, level, skills }, { available, pauses: activePauses(), running, success: env.journal?.success(role, level) ?? new Map(), tokens: spending(role, level), skills: env.journal?.skillSuccess?.(role) ?? new Map(), used: env.journal?.used?.() ?? new Map() });
  // Un choix explicite est respecté tel quel : pas de bascule surprise vers une autre CLI.
  const routesFor = (role: Role, level: Level, skills: Skill[] = [], choice: Choice = options): Route[] => {
    const routes = choice.cli ? [{ cli: choice.cli, model: choice.model ?? modelFor(config, choice.cli, level) }] : rank(role, level, skills).slice(0, 8).map(r => ({ cli: r.node.cli, model: r.node.model }));
    // Dernière barrière, même pour un modèle choisi à la main : rien de gratuit d'OpenCode dans un projet confidentiel.
    if (secret && routes.some(leaks)) {
      if (choice.cli) throw new Error(t().privateRefused(`${choice.cli} · ${routes[0]!.model}`));
      return routes.filter(r => !leaks(r));
    }
    return routes;
  };
  const announce = (d: Decision, routes: Route[], title = '') => hooks.onNote(
    `${title ? `${title}: ` : ''}${d.role}, ${t().levels[d.level - 1]} → ${routes[0] ? label(routes[0]) : t().noneFree}`
    + (d.skills.length ? ` · skills: ${d.skills.map(s => s.name).join(', ')}` : ''));

  const think = async (prompt: string): Promise<string> => {
    const [by] = routesFor('quick', 1);
    if (!by) throw new Error(t().noneFree);
    const r = await start(by, prompt, { cwd: env.cwd, readonly: true, auto: false, light: true, signal, timeoutMs: 40_000, onEvent() {} });
    const taint = r.limit ?? r.broken;
    if (taint) pause(taint.key, taint.until);
    if (!r.ok) throw new Error(`${label(by)}: ${r.error}`);
    return r.output;
  };
  // Un skill qui, mesuré à modèle égal sur au moins 6 essais, fait perdre plus de 5 points (coût en tokens compris) n'est plus chargé.
  // Un skill choisi par l'équipe (/team) l'est quand même : c'est votre décision.
  const useful = (role: Role, skills: Skill[], chosen: string[] = []) => {
    const gain = env.journal?.skillGain?.(role);
    const kept = skills.filter(s => { const g = gain?.get(s.name); return chosen.includes(s.name) || !g || g.runs < 6 || g.net >= -0.05; });
    if (kept.length < skills.length) hooks.onNote(t().skillsDropped(skills.filter(s => !kept.includes(s)).map(s => s.name).join(', ')));
    return kept;
  };
  const previous = history.at(-1)?.task;
  const ask = (text: string, before?: string, role = options.role) => decide({ task: text, dirs, ...(config.understanding === 'ai' && { think }), ...(before && { previous: before }),
    ...(role && { role }), ...(options.level && { level: options.level }) }, catalog, config);
  const { team } = options;
  const decision: Decision & { warning?: string } = team ? { role: 'architecture', level: 2, skills: [], parallel: true, source: 'local' } : await ask(subject ? `${subject}\n${task}` : task, subject ? undefined : previous);
  level.now = decision.level;
  if (signal.aborted) throw new Error(t().stoppedShort);
  if (decision.warning) hooks.onNote(decision.warning);
  decision.skills = useful(decision.role, decision.skills);
  const planning = mode === 'plan', readonly = planning || decision.role === 'review';
  const routes = routesFor(decision.role, decision.level, decision.skills);
  if (!readonly && !options.why) before = await snapshot(env.cwd);
  const stage = before ? await isolate(env.cwd, before) : undefined;
  if (stage) cwd = stage.cwd;
  if (stage) for (const patch of await unfinished(env.cwd)) hooks.onNote(t().foundUnfinished(patch));
  docs = await readDocuments(options.said ?? '', env.cwd);
  if (docs.unread.length) hooks.onNote(t().pdfUnread(docs.unread.map(f => basename(f)).join(', ')));
  const map = [await projectMap(cwd), docs.prompt].filter(Boolean).join('\n\n');
  const brief = (text: string, skills: Skill[]) => buildPrompt(`${planning ? `${PLAN}\n\n` : ''}${text}${subject ? `\nThis continues an earlier request: ${subject}` : ''}`, skills, history, cwd, stage && env.cwd, map);
  const alone = async (): Promise<Outcome> => {
    announce(decision, routes);
    const { route: by, output } = await work(add(t().work[decision.role]), decision.role, routes, brief(readonly ? task : `${task}\n\n${REMAINING}`, decision.skills), cwd, readonly, decision.skills);
    const { text, steps } = parseRemaining(output);
    return { output: text, by: label(by), files: [], next: steps };
  };

  /** Une seule relecture croisée : pas de question, pas d'appel de plus. Seuls les rôles interrogés répondent. */
  const discuss = async (all: Member[]): Promise<string> => {
    const present = all.filter(m => existsSync(join(cwd, 'docs', 'team', m.writes))), readers = routesFor('review', 2, [], {});
    if (present.length < 2 || !readers.length) return '';
    const questions = parseQuestions((await work(add(t().crossReading), 'review', readers, readerPrompt(present, team!.idea), cwd, true)).output, present.map(m => m.id));
    if (!questions.length) return t().allAgree;
    hooks.onNote(questions.map(q => `→ ${present.find(m => m.id === q.to)!.title} : ${q.question}`).join('\n'));
    const lines: string[] = [];
    // L'un après l'autre : le second voit ce que le premier a corrigé.
    for (const m of present) {
      const mine = questions.filter(q => q.to === m.id).map(q => q.question);
      if (!mine.length) continue;
      const { output } = await work(add(m.title), m.role, routesFor(m.role, 2), buildPrompt(answerPrompt(m, mine), [], [], cwd, stage && env.cwd), cwd, false);
      lines.push(`■ ${m.title}\n${mine.map(q => `? ${q}`).join('\n')}\n${parseRemaining(output).text}`);
    }
    return lines.join('\n\n');
  };

  const together = async (): Promise<Outcome | null> => {
    // Dossier impossible à copier (dossier personnel…) : les agents travaillent sur place, chacun sur ses fichiers.
    const inPlace = !readonly && !before;
    // Le mode équipe (/team) garde sa règle : il lui faut une copie, sinon on s'arrête.
    if (inPlace && team) throw new Error(t().teamGit);
    let split;
    if (!team) try {
    const planner = add(t().splitting);
      split = await work(planner, decision.role, routes, splitPrompt(brief(task, []), config.maxParallel), cwd, true);
    } catch (e) {
      if (signal.aborted) throw e;
      return null;
    }
    let { parts, later } = team ? { parts: team.now.map(m => ({ title: m.title, task: memberTask(m, team.idea, team.inputs(m)), files: [`docs/team/${m.writes}`] })), later: [] } : parsePlan(split!.output, config.maxParallel);
    // Sur place, une partie sans fichiers déclarés pourrait écrire n'importe où : elles sont confiées au même agent.
    if (inPlace) {
      const loose = parts.filter(p => !p.files.length);
      if (loose.length > 1) parts = [...parts.filter(p => p.files.length), { title: loose[0]!.title, task: loose.map(p => p.task).join('\n\nAlso: '), files: [] }];
      if (parts.length > 1) hooks.onNote(t().inPlace);
    }
    if (!team && parts.length < 2) { hooks.onNote(t().noSplit); return null; }
    if (parts.length > 1) hooks.onNote(parts.map((p, i) => `${i + 1}. ${p.title}`).join('   '));
    // Peu de mémoire libre : les agents passent par petits groupes au lieu de bloquer l'ordinateur.
    let places = Math.min(parts.length, Math.max(1, Math.floor(((env.memory ?? process.availableMemory)() - RESERVE) / PER_AGENT)));
    if (parts.length > 1) hooks.onNote(places < parts.length ? t().fewAtOnce(parts.length, places) : t().parallel(parts.length));
    const line: (() => void)[] = [];
    const enter = async () => { if (places > 0) places--; else await new Promise<void>(go => line.push(go)); };
    const leave = () => { const go = line.shift(); if (go) go(); else places++; };
    const spaces: Workspace[] = [];
    try {
      const results = [];
      // Copies créées l'une après l'autre (git verrouille le dépôt), travail en parallèle.
      for (const part of parts) {
        const space = readonly || inPlace ? undefined : await isolate(cwd, before!, env.cwd);
        if (space) spaces.push(space);
        const agent = add(part.title);
        results.push((async () => {
          await enter();
          try {
          if (signal.aborted) throw new Error(t().stoppedShort);
          const member = team?.now[parts.indexOf(part)];
          const d = await ask(part.task, undefined, member?.role);
          if (member?.skills.length) d.skills = [...catalog.list(dirs).filter(s => member.skills.includes(s.name)), ...d.skills.filter(s => !member.skills.includes(s.name))];
          d.skills = useful(d.role, d.skills, member?.skills);
          const partRoutes = routesFor(d.role, d.level, d.skills);
          announce(d, partRoutes, part.title);
          const own = space?.cwd ?? cwd;
          const { route: by, output } = await work(agent, d.role, partRoutes, buildPrompt(`${part.task}

Overall plan: other agents are working at the same time as you. Do not touch their part.${inPlace ? ' You share the same folder with them: only create or edit your own files.' : ''}
${parts.map(p => `- ${p === part ? '(you) ' : ''}${p.title}${p.files.length ? `: ${p.files.join(', ')}` : ''}`).join('\n')}
Full request, to understand the goal: ${task}${readonly || team ? '' : `\n\n${REMAINING}\nHere, "the request" is only your part.`}`, d.skills, history, own, space && env.cwd, map), own, readonly, d.skills);
          // La copie va disparaître : on garde ce qu'il a changé pour pouvoir le revoir.
          const diff = await agent.diff?.().catch(() => '');
          if (diff !== undefined) agent.diff = async () => diff;
          return { part, by, output, space };
          } finally { leave(); }
        })());
      }
      const settled = await Promise.allSettled(results);
      // Arrêt au milieu : ce que chaque agent a déjà écrit est réuni dans la copie principale, qui est gardée.
      if (signal.aborted) for (const space of spaces) { const m = await space.merge().catch(() => undefined); if (m?.conflict) hooks.onNote(t().keptAt(m.conflict)); }
      if (signal.aborted) throw new Error(t().stoppedShort);
      const next: string[] = [];
      const texts: string[] = [], authors = new Set<string>();
      for (const [i, r] of settled.entries()) {
        const title = parts[i]!.title;
        if (r.status === 'rejected') { texts.push(`■ ${title} — ${t().partFailed((r.reason as Error).message)}`); next.push(parts[i]!.task); continue; }
        const { by, space } = r.value, { text: output, steps } = parseRemaining(r.value.output);
        next.push(...steps);
        authors.add(label(by));
        const merged = await space?.merge();
        const state = merged?.conflict ? `\n${t().conflict(merged.conflict)}`
          : merged?.files.length ? `\n${t().filesAre(merged.files.join(', '))}` : '';
        texts.push(`■ ${title} — ${label(by)}\n${output}${state}`);
      }
      if (!authors.size) throw new Error(texts.join('\n'));
      if (team && !next.length) try { const said = await discuss(team.all); if (said) texts.push(said); } catch (e) { if (signal.aborted) throw e; hooks.onNote(t().noCrossReading((e as Error).message)); }
      return { output: texts.join('\n\n'), by: [...authors].join(' + '), files: [], next: [...next, ...later] };
    } finally {
      for (const space of spaces) await space.remove();
    }
  };

  if (options.why) {
    announce(decision, routes);
    const best = options.cli ? [] : rank(decision.role, decision.level, decision.skills).slice(0, 5);
    const why = best.map(r => `  ${String(r.score).padStart(5)}  ${label(r.node)}  ${Object.entries(r.details).map(([k, v]) => `${k} ${v}`).join(' · ')}`).join('\n');
    return { output: `${best.length ? `${t().why}\n${why}` : t().order(routes.map(label).join(' → ') || t().noneFree)}\n${t().understood[decision.source]}${decision.parallel ? `\n${t().canSplit}` : ''}`, by: 'orch', files: [] };
  }
  let kept = false;
  try {
  // Une petite tâche ne justifie pas un second avis ; les autres sont contrôlées si des fichiers ont changé.
  const verify = !options.noVerify && !readonly && decision.level > 1;
  let criteria: string[] = [];
  if (verify && decision.level === 3) {
    const judges = routesFor('review', 2, [], {});
    try {
      if (judges.length) criteria = parseCriteria((await work(add(t().criteria), 'review', judges, criteriaPrompt(brief(task, [])), cwd, true)).output);
    } catch (e) { if (signal.aborted) throw e; }
    if (criteria.length) hooks.onNote(t().criteriaAre(criteria.map((c, i) => `${i + 1}) ${c}`).join('  ')));
  }

  // Dès le niveau 2, le planificateur est consulté : c'est lui qui juge, après avoir lu le projet, si plusieurs agents vont plus vite.
  const share = decision.parallel || (decision.level >= 2 && !readonly);
  const outcome = (team || (share && !planning && !options.single && config.maxParallel > 1) ? await together() : null) ?? await alone();
  let { files, diff } = await changesBetween(cwd, before, await snapshot(cwd));
  outcome.files = files;

  /** Une note ou une documentation ne se compile pas et ne mérite pas un second avis. */
  const checkRules = new Set<string>();
  /** Verdict sur l'essai de l'auteur du travail, s'il est seul en cause. */
  const judgeAuthor = (what: Verdict, ok: boolean) => {
    const run = agents.filter(a => a.status === 'done' && a.route && outcome.by === label(a.route)).at(-1)?.run;
    if (run !== undefined) env.journal?.judge?.(run, what, ok);
  };
  const onlyNotes = () => files.length > 0 && files.every(f => /\.(md|mdx)$/i.test(f));
  /** Compile vraiment. Une erreur déjà là avant l'agent ne lui est pas reprochée. */
  const compile = async (): Promise<string | undefined> => {
    const command = stage && files.length && !onlyNotes() && !options.noVerify ? buildCommand(cwd) : undefined;
    if (!command) return undefined;
    // La vérification exécute le code que l'agent vient d'écrire (tests, scripts, build) : hors mode auto, on demande avant.
    // « Toujours » retient la commande pour la suite de la demande ; sans moyen de demander, on ne lance rien.
    // « Toujours » vaut pour ce projet, même après un redémarrage : la question n'est posée qu'une fois.
    // « Toujours » vaut pour la session (jusqu'à la fermeture d'orch ou au changement de projet), rien n'est écrit sur le disque.
    // Si l'agent touche autre chose que du code source ordinaire, l'accord est oublié et on redemande.
    const rule = `check: ${command}`, session = env.rules ??= new Set<string>();
    const redefined = !files.every(plainSource);
    if (redefined) { checkRules.delete(command); session.delete(rule); }
    if (!auto && (redefined || (!checkRules.has(command) && !session.has(rule)))) {
      const r = hooks.permit ? await hooks.permit({ tool: 'check', detail: `${command}  (${files.slice(0, 20).join(', ')})`, rules: [command], by: 'orch', title: t().checking(command) }, signal) : { allow: false };
      if (!r.allow) { hooks.onNote(t().checkSkipped(command)); return undefined; }
      if (r.remember) { checkRules.add(command); session.add(rule); }
    }
    hooks.onNote(t().checking(command));
    const now = await check(command, cwd, signal);
    if (signal.aborted) throw new Error(t().stoppedShort);
    if (now.ok === null) { hooks.onNote(t().checkSkipped(command)); return undefined; }
    if (now.ok) { judgeAuthor('checked', true); hooks.onNote(t().checkOk(command)); return undefined; }
    const original = await isolate(env.cwd, before!);
    try {
      if ((await check(command, original.cwd, signal)).ok === false) { hooks.onNote(t().alreadyBroken(command)); return undefined; }
    } finally { await original.remove(); }
    judgeAuthor('checked', false);
    return `${t().checkFailed(command)}\n${now.output.slice(-3000)}`;
  };
  const repair = async (problems: string[]) => {
    hooks.onNote(t().fixAsked(problems.map(p => `- ${p}`).join('\n')));
    const fixed = await work(add(t().fixing), decision.role, routesFor(decision.role, decision.level, decision.skills), brief(fixPrompt(task, problems), decision.skills), cwd, false, decision.skills);
    outcome.output += `\n\n${t().fixBy(label(fixed.route))}\n${parseRemaining(fixed.output).text}`;
    if (!outcome.by.includes(label(fixed.route))) outcome.by += ` + ${label(fixed.route)}`;
    ({ files, diff } = await changesBetween(cwd, before, await snapshot(cwd)));
    outcome.files = files;
  };
  /** Contrôles qui échouent encore. Un contrôle réparé plus tard ne bloque plus rien. */
  const failing = new Set<string>();
  const mark = (name: string, bad: boolean) => { if (bad) failing.add(name); else failing.delete(name); outcome.stop = mode !== 'ask' && failing.size > 0; };
  const build = async () => {
    const broken = await compile();
    if (!broken) return mark('build', false);
    await repair([broken]);
    const still = await compile();
    if (still) outcome.output += `\n\n⚠ ${still}`;
    mark('build', !!still);
  };
  await build();
  let photo: string | undefined;
  /** Ouvre la page : une erreur à l'écran est renvoyée à l'agent, une seule fois. */
  const watch = async () => {
    if (!stage || !files.length || options.noVerify || !config.browser) return;
    if ((env.memory ?? process.availableMemory)() < 2 * PER_AGENT) return hooks.onNote(t().noBrowserMemory);
    for (let round = 1; round <= 2; round++) {
      const seen = await (env.page ?? openPage)(cwd, files, signal);
      if (signal.aborted) throw new Error(t().stoppedShort);
      if (!seen) return;
      photo = seen.photo;
      if (!photo) return hooks.onNote(t().notSeen(seen.notes.join(' ').slice(0, 300)));
      hooks.onNote(`${seen.errors.length ? t().pageBad(seen.errors.length) : t().pageOk}\n${photo}${seen.notes.length ? `\n${seen.notes.map(n => `  ${n}`).join('\n')}` : ''}`);
      if (!seen.errors.length) return;
      if (round === 2) { outcome.output += `\n\n⚠ ${t().pageBad(seen.errors.length)}\n${seen.errors.map(e => `- ${e}`).join('\n')}`; mark('page', true); return; }
      await repair([`${t().pageBad(seen.errors.length)}\n${seen.errors.join('\n')}`]);
      await build();
    }
  };
  await watch();
  /** Contrôles de l'utilisateur, dans la copie. */
  const ownChecks = async () => {
    if (!stage || !files.length) return;
    const failed = async () => (await runHooks('beforeApproval', env.cwd, cwd, signal, { ORCH_FILES: files.join('\n') })).filter(c => c.ok === false).map(c => `${t().checkFailed(c.command)}\n${c.output.slice(-3000)}`);
    const bad = await failed();
    if (!bad.length) return mark('hooks', false);
    await repair(bad);
    const still = await failed();
    if (still.length) outcome.output += `\n\n⚠ ${still.join('\n')}`;
    mark('hooks', still.length > 0);
  };
  await ownChecks();

  // Sans copie, orch ne voit pas les fichiers changés : le superviseur relit quand même tout travail qui pouvait écrire.
  if (verify && !onlyNotes() && (files.length || !before)) {
    // Le superviseur est de préférence une autre CLI que les auteurs.
    const all = routesFor('review', Math.max(decision.level, 2) as Level, [], {}), others = all.filter(r => !outcome.by.includes(`${r.cli} (`));
    // Une seule CLI installée : un autre modèle, sinon le même dans une session neuve, vaut mieux que rien ; on le dit.
    const different = all.filter(r => !outcome.by.includes(label(r))), judges = others.length ? others : different.length ? different : all;
    const same = !others.length && judges.length ? `\n${t().sameCli}` : '';
    if (!judges.length) outcome.output += `\n\n${t().notVerified}`;
    for (let round = 1; judges.length; round++) {
      try {
        const { route: by, output } = await work(add(round === 1 ? t().supervising : t().supervising2), 'review', judges,
          verifyPrompt(task, criteria, outcome.output, diff, outcome.next, photo), cwd, true);
        const verdict = parseVerdict(output);
        if (!verdict) { outcome.output += `\n\n${t().unclear(label(by), output.slice(-1500))}`; break; }
        if (verdict.ok) { judgeAuthor('review', true); outcome.output += `\n\n${t().verified(label(by), round > 1)}${same}`; break; }
        const problems = verdict.problems.length ? verdict.problems : [t().unspecified];
        // Un travail refusé compte comme un échec de son auteur, s'il est seul en cause.
        if (round === 1) judgeAuthor('review', false);
        if (round === 2) { mark('supervisor', true); outcome.output += `\n\n${t().remaining(label(by), problems.map(p => `- ${p}`).join('\n'))}`; break; }
        await repair(problems);
        await build();
        await ownChecks();
      } catch (e) {
        if (signal.aborted) throw e;
        outcome.output += `\n\n${t().verifyFailed((e as Error).message)}`;
        break;
      }
    }
  }
  if (!stage) return { ...outcome, ...(!readonly && { stop: true }) }; // sans copie protégée, chaque tour attend l'utilisateur
  /** Refusé ou à corriger par l'utilisateur : un échec de l'auteur, s'il est seul en cause. */
  const blame = () => judgeAuthor('accepted', false);

  // La copie n'est pas une prison : si le projet a bougé pendant le travail, on le dit.
  const moved = await changesBetween(env.cwd, before, await snapshot(env.cwd));
  if (moved.files.length) hooks.onNote(t().projectMoved(moved.files.slice(0, 8).join(', ')));
  // Rien n'a encore été copié dans le projet : c'est l'utilisateur qui décide.
  for (;;) {
    const { patch, files } = await stage.save();
    outcome.files = files;
    if (!patch) return outcome;
    if (signal.aborted) { kept = true; hooks.onNote(t().keptAt(patch)); throw new Error(t().stoppedShort); }
    // Sans personne pour juger, un travail dont un contrôle échoue encore n'entre pas dans le projet.
    if (mode !== 'ask' && outcome.stop) {
      kept = true;
      outcome.output += `\n\n${t().notApplied(patch)}`;
      outcome.files = [];
      return outcome;
    }
    let answer: Answer = 'accept';
    if (mode === 'ask') {
      const command = testCommand(cwd);
      const { diff } = await changesBetween(cwd, before, await snapshot(cwd), 5_000_000);
      answer = await hooks.approve({ files, diff, ...(command && { test: { command, run: () => check(command, cwd, signal) } }) });
    }
    if (answer === 'accept') {
      judgeAuthor('accepted', true);
      const list = await touched(cwd);
      if (await stage.apply(patch)) {
        for (const c of await runHooks('applied', env.cwd, env.cwd, signal, { ORCH_FILES: files.join('\n') })) if (c.ok === false) hooks.onNote(`${t().checkFailed(c.command)}\n${c.output.slice(-600)}`);
        outcome.output += `\n\n${t().applied(files.length)}\n\n\`\`\`\n${list.slice(0, 40).join('\n')}${list.length > 40 ? `\n… ${list.length - 40}` : ''}\n\`\`\``;
      } else { outcome.output += `\n\n${t().conflict(patch)}`; outcome.files = []; outcome.stop = true; }
      kept = true;
      return outcome;
    }
    if (answer === 'refuse') {
      kept = outcome.stop = true;
      blame();
      outcome.output += `\n\n${t().refused(patch)}`;
      outcome.files = [];
      return outcome;
    }
    rmSync(patch);
    blame();
    await repair([answer.fix]);
    await build();
    await ownChecks();
  }
  } catch (e) {
    // Arrêt ou panne : le projet est intact, et ce qui était commencé reste récupérable.
    const { patch } = stage && !kept ? await stage.save().catch(() => ({ patch: undefined })) : { patch: undefined };
    if (patch) hooks.onNote(t().keptAt(patch));
    else if (!stage && !readonly) hooks.onNote(t().leftAsIs);
    throw e;
  } finally {
    docs?.close();
    // Les vues des agents restent consultables après la disparition de la copie.
    if (stage) {
      for (const a of agents) if (a.diff) { const last = await a.diff().catch(() => ''); a.diff = async () => last; }
      hooks.onAgents(agents.map(a => ({ ...a })));
      await stage.remove();
    }
  }
}

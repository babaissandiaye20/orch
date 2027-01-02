/** Écrans /provider et /settings, sans affichage : chaque étape demande un menu ou une saisie à l'interface. */
import { protectable, repository } from './repo.js';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { skillDirs } from './catalog.js';
import { chrome } from './browser.js';
import { saveConfig, unpause } from './config.js';
import { LANGUAGES, setLanguage, t, type Language } from './i18n.js';
import type { MenuItem, Checks } from './input.js';
import { askJev, jevAvailable } from './jev.js';
import { clearModels } from './models.js';
import { allowed, connectedProviders, directory, keyVariable, refreshProvider, saveKey, savedKeys, type ModelInfo, type RatedModel } from './providers.js';
import { installed, onPath, probe } from './runner.js';
import { ADAPTERS } from './adapters.js';
import { dismiss, join1, knownClis, newcomers } from './clis.js';
import { mcpLines } from './doctor.js';
import { addServer, BROWSER, installBrowser, mcpPath, ownServers } from './mcp.js';
import { findUpdates, followsReleases, newer, SELF, version } from './updates.js';
import { nodes, schedule } from './scheduler.js';
import type { Env } from './session.js';
import type { Journal } from './journal.js';
import { listSessions, readSession, resumeArgs, type Session } from './sessions.js';
import { ROLES, type Cli, type Level, type Role } from './types.js';

export interface Panel {
  title: string; items: MenuItem<() => void>[]; loading?: string;
  /** Cases à cocher à la place d'un choix unique. */
  checks?: Checks;
  /** Saisie masquée à la place du menu. */
  secret?: (value: string) => void;
}
export interface Screen { show(panel: Panel | null): void; say(text: string): void; fail(text: string): void;
  /** Laisse le terminal à une autre CLI jusqu'à ce qu'elle se ferme ; false si des agents travaillent. */
  handOver(cli: string, args: string[], cwd: string): Promise<boolean> }

/** Raison courte et vraie d'un échec, avec le bon remède : se connecter n'aide pas quand c'est le solde qui manque. */
export function notReady(error: string, login: string): { why: string; fix: string } {
  if (/no longer supported|please migrate|deprecated/i.test(error)) return { why: t().whyRetired, fix: '' };
  if (/insufficient|balance|quota|credit|billing/i.test(error)) return { why: t().whyBalance, fix: '' };
  if (/sign[ -]?in|log[ -]?in|api key|unauthori[sz]ed|not configured|no provider|configure|authenticat/i.test(error)) return { why: t().whyLogin, fix: login };
  if (/délai|timed? ?out|timeout/i.test(error)) return { why: t().whyTimeout, fix: login };
  return { why: error.replace(/[^\p{L}\p{N} .,:'’()\-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 80), fix: login };
}

/** Nom de chaque CLI pour npx skills (-a). Absente = non gérée par npx skills. */
const SKILL_AGENTS: Partial<Record<string, string>> = { claude: 'claude-code', opencode: 'opencode', 'kiro-cli': 'kiro-cli', agy: 'antigravity',
  codex: 'codex', gemini: 'gemini-cli', qwen: 'qwen-code', kimi: 'kimi-code-cli', 'cursor-agent': 'cursor', pi: 'pi', goose: 'goose' };
const POPULAR = ['openrouter', 'groq', 'mistral', 'deepseek', 'google', 'cerebras', 'openai', 'xai', 'togetherai', 'fireworks-ai', 'moonshotai', 'zai', 'opencode'];
const price = (m: ModelInfo) => m.free ? t().free : m.output === null ? t().unknownPrice : t().perMillion(m.input ?? 0, m.output);
const ask = () => jevAvailable() ? askJev : null;

/** Modèles que l'ordonnanceur choisirait en premier chez ce provider : ce sont eux qu'on teste. */
export function favourites(env: Env, id: string, store: Record<string, RatedModel[]>): string[] {
  const own = nodes(env.config, store).filter(n => n.cli === 'opencode' && n.model.startsWith(`${id}/`));
  const picks = (Object.keys(ROLES) as Role[]).flatMap(role => ([1, 2, 3] as Level[]).flatMap(level =>
    schedule(own, { role, level, skills: [] }, { available: ['opencode'], pauses: {}, running: new Map(), success: new Map() }).slice(0, 1).map(r => r.node.model)));
  const votes = new Map<string, number>();
  for (const m of picks) votes.set(m, (votes.get(m) ?? 0) + 1);
  return [...votes].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([m]) => m);
}


/** Même dossier, même nom : les liens symboliques sont suivis quand le dossier existe encore. */
const place = (dir: string) => { try { return dir && realpathSync.native(dir); } catch { return dir; } };

export function panels(env: Env, journal: Journal, screen: Screen) {
  const save = () => saveConfig(env.config);
  /** Une étape abandonnée avec Échap ne doit pas rouvrir un menu plus tard. */
  let turn = 0;
  const wait = async <T>(title: string, loading: string, job: Promise<T>): Promise<T | null> => {
    const mine = ++turn;
    screen.show({ title, items: [], loading });
    try {
      const result = await job;
      return mine === turn ? result : null;
    } catch (e) {
      if (mine === turn) { screen.show(null); screen.fail(t().providerError((e as Error).message)); }
      return null;
    }
  };

  async function providers(): Promise<void> {
    if (!env.available.includes('opencode')) return screen.fail(t().needOpencode);
    const ids = await wait(t().providers, t().loading, connectedProviders());
    if (!ids) return;
    const names = (await directory()).providers;
    screen.show({ title: t().providers, items: [
      ...ids.map(id => {
        const p = env.config.providers[id];
        return { label: names[id]!.name, hint: p ? `✓ ${p.paid ? t().freeAndPaid : t().freeOnly} · ${p.first ? t().first : t().backup}` : t().off, value: () => void open(id) };
      }),
      { label: t().addProvider, hint: t().addHint, value: () => void add() },
    ] });
  }

  async function add(): Promise<void> {
    const dir = await wait(t().whichProvider, t().loading, directory());
    if (!dir) return;
    const rank = (id: string) => (POPULAR.indexOf(id) + 1) || 99;
    screen.show({ title: t().whichProvider, items: Object.entries(dir.providers).filter(([, p]) => p.models.length && keyVariable(p.env))
      .sort(([a, x], [b, y]) => rank(a) - rank(b) || x.name.localeCompare(y.name))
      .map(([id, p]) => ({ label: p.name, hint: `${p.models.length} · ${p.models.filter(m => m.free).length} ${t().free}`, value: () => void askKey(id) })) });
  }

  async function askKey(id: string): Promise<void> {
    const p = (await directory()).providers[id]!, variable = keyVariable(p.env);
    if (!variable) return;
    screen.show({ title: t().pasteKey(p.name, variable), items: [], secret: value => {
      saveKey(variable, value);
      unpause(`opencode:${id}/`);
      clearModels();
      screen.say(t().keySaved(p.name));
      void open(id);
    } });
  }

  async function open(id: string): Promise<void> {
    const p = (await directory()).providers[id]!, variable = keyVariable(p.env), current = env.config.providers[id];
    const models = await wait(p.name, t().rating, refreshProvider(id, ask()));
    if (!models) return;
    if (!models.length) screen.fail(t().noModels(p.name));
    const free = models.filter(m => m.free).length, paid = allowed(models, true, env.config.maxPrice).length - free;
    const use = (o: { paid: boolean; first: boolean }) => () => void enable(id, p.name, models, o);
    screen.show({ title: p.name, items: [
      ...(free ? [{ label: t().useFree(free), value: use({ paid: false, first: current?.first ?? false }) }] : []),
      ...(paid ? [{ label: t().usePaid(paid, env.config.maxPrice), hint: t().paidHint, value: use({ paid: true, first: current?.first ?? false }) }] : []),
      ...(models.length ? [{ label: t().browse, hint: `${models.length}`, value: () => browse(id, p.name, models) }] : []),
      ...(current ? [
        { label: current.first ? t().putBackup : t().putFirst, value: use({ ...current, first: !current.first }) },
        { label: t().turnOff, value: () => { delete env.config.providers[id]; save(); screen.show(null); screen.say(t().providerOff(p.name)); } }] : []),
      ...(variable ? [{ label: t().changeKey, value: () => void askKey(id) }] : []),
      ...(variable && savedKeys()[variable] ? [{ label: t().removeKey, value: () => {
        saveKey(variable, null); delete env.config.providers[id]; save(); clearModels(); screen.show(null); screen.say(t().keyRemoved(p.name)); } }] : []),
    ] });
  }

  function browse(id: string, name: string, models: RatedModel[]): void {
    const best = (m: RatedModel) => (Object.entries(m.roles) as [Role, number][]).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([r]) => r).join(', ');
    screen.show({ title: name, items: [...models].sort((a, b) => Number(b.free) - Number(a.free) || b.power - a.power).map(m => ({
      label: m.id.slice(id.length + 1), hint: `${price(m)} · ${t().levels[Math.min(2, Math.max(0, Math.round(m.power) - 1))]} · ${best(m)}`, value: () => void open(id) })) });
  }

  async function enable(id: string, name: string, models: RatedModel[], options: { paid: boolean; first: boolean }): Promise<void> {
    turn++;
    env.config.providers[id] = options;
    save();
    screen.show(null);
    const chosen = favourites(env, id, { [id]: models });
    screen.say(`${t().providerOn(name, allowed(models, options.paid, env.config.maxPrice).length, '')} ${t().probing(chosen.length)}`);
    const results = await Promise.all(chosen.map(async model => ({ model: model.slice(id.length + 1), ...await probe({ cli: 'opencode', model }, env.start) })));
    screen.say(`${name}\n${t().probed(results.filter(r => r.ok).map(r => r.model).join(', '), results.filter(r => !r.ok).map(r => `${r.model} (${r.error})`).join(', '))}`);
  }

  /** Sessions d'un seul dossier, avec ou sans git ; les autres dossiers sont à un choix de là. */
  function history(dir = env.cwd): void {
    const { sessions, errors } = listSessions(env.available);
    errors.forEach(e => screen.fail(e));
    const here = place(dir), short = (d: string) => d === homedir() ? '~' : d.replace(homedir() + sep, `~${sep}`);
    const when = (at: number) => new Date(at).toLocaleString(env.config.language, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    const row = (at: number, by: string, title: string) => `${when(at)}  ${by.padEnd(9)} ${title}`;
    const items = [
      ...sessions.filter(s => place(s.cwd) === here).map(s => ({ at: s.at, label: row(s.at, s.cli.replace('-cli', ''), s.title), value: () => session(s) })),
      ...journal.recent(here).map(h => ({ at: h.at!, label: row(h.at!, 'orch', h.task.replace(/\s+/g, ' ')), value: () => {
        screen.show(null); screen.say(`${h.task}\n→ ${h.by}\n${h.output}`); } })),
    ].sort((a, b) => b.at - a.at);
    const folders = new Map<string, { count: number; at: number }>();
    for (const { dir: d, at, count } of [...sessions.map(s => ({ dir: place(s.cwd), at: s.at, count: 1 })), ...journal.folders()]) {
      if (!d || d === here) continue;
      const f = folders.get(d) ?? { count: 0, at: 0 };
      folders.set(d, { count: f.count + count, at: Math.max(f.at, at) });
    }
    const elsewhere = [...folders].sort(([, a], [, b]) => b.at - a.at).map(([d, f]) => ({ label: `${d === place(env.cwd) ? '● ' : ''}${short(d)}`, hint: `${t().sessionCount(f.count)} · ${when(f.at)}`, value: () => history(d) }));
    if (!items.length && !elsewhere.length) return screen.say(t().noHistory);
    if (!items.length) return screen.show({ title: `${t().noneHere(short(here))} ${t().otherFolders}`, items: elsewhere });
    screen.show({ title: `${short(here)} · ${t().sessionCount(items.length)}`, items: [...items,
      ...(elsewhere.length ? [{ label: `${t().otherFolders} (${elsewhere.length})`, value: () => screen.show({ title: t().otherFolders, items: elsewhere }) }] : [])] });
  }

  /** Équipe : une ligne par CLI installée. */
  function clis(): void {
    const enter = async (cli: Cli) => {
      screen.show(null); screen.say(t().tryingCli(cli));
      const r = await join1(env.config, cli);
      if (!r.ok) return screen.fail(t().cliFailed(cli, r.error, ADAPTERS[cli].login));
      if (!env.available.includes(cli)) env.available.push(cli);
      screen.say(t().joined(cli));
    };
    const leave = (cli: Cli) => { dismiss(env.config, cli); const i = env.available.indexOf(cli); if (i >= 0) env.available.splice(i, 1); screen.show(null); screen.say(t().saved); };
    screen.show({ title: t().whichClis, items: knownClis().filter(installed).map(cli => {
      const used = env.config.enabled.includes(cli);
      return { label: `${used ? '● ' : '○ '}${cli}`, hint: used ? t().inTeam : t().notInTeam, value: () => screen.show({ title: cli, items: [
        used ? { label: t().removeCli, value: () => leave(cli) } : { label: t().addCli, hint: t().addCliHint, value: () => void enter(cli) }] }) };
    }) });
  }
  /** MCP : ce qui marche, pourquoi le reste ne marche pas, et avec qui les partager. */
  async function mcp(): Promise<void> {
    const lines = await wait('MCP', t().mcpTesting, mcpLines(env.config));
    if (!lines) return;
    const own = ownServers(), browser = !(BROWSER in own) && Boolean(chrome());
    if (!lines.length && !browser) { screen.show(null); return screen.say(`${t().mcpNone}\n${mcpPath()}`); }
    screen.show({ title: 'MCP', items: [...(browser ? [{ label: `+ ${t().addBrowser}`, hint: t().addBrowserHint, value: () => { screen.show(null); screen.say(t().browserInstalling); void installBrowser().then(s => { addServer(BROWSER, s); screen.say(t().browserAdded); }, (e: Error) => screen.fail(e.message)); } }] : []), ...lines.map(l => ({ label: `${l.ok ? '✓' : '✗'} ${l.name}`, hint: l.detail, value: () => {
      if (l.name in own) { screen.show(null); return screen.say(t().mcpInFile(l.name, mcpPath())); }
      const on = env.config.mcp.includes(l.name);
      const set = (names: string[]) => { env.config.mcp = names; save(); screen.show(null); screen.say(t().saved); };
      const rest = env.config.mcp.filter(n => n !== l.name);
      screen.show({ title: l.name, items: on ? [{ label: t().mcpUnshare, value: () => set(rest) }] : [{ label: t().mcpShare, hint: t().mcpShareHint, value: () => set([...rest, l.name]) }] });
    } }))] });
  }

  /** Mises à jour : la CLI fait la sienne dans le terminal, sous les yeux de l'utilisateur. */
  async function updates(): Promise<void> {
    const found = await wait(t().updatesTitle, t().updatesLooking, findUpdates(followsReleases() ? [SELF, ...env.available] : env.available, true));
    if (!found) return;
    if (!found.length) { screen.show(null); return screen.say(t().upToDate); }
    screen.show({ title: t().updatesTitle, items: found.map(u => ({ label: `${u.cli}  ${u.from} → ${u.to}`, hint: u.run.join(' '), value: () => {
      screen.show(null);
      void screen.handOver(u.run[0]!, u.run.slice(1), env.cwd).then(async done => {
        if (!done) return screen.fail(t().waitAgents);
        clearModels();
        const now = await version(u.cli);
        if (now && !newer(now, u.to)) screen.say(`${t().updated(u.cli, now)}${u.cli === SELF ? `. ${t().restartOrch}` : ''}`); else screen.fail(t().notUpdated(u.cli, now ?? '?'));
      }, (e: Error) => screen.fail(e.message));
    } })) });
  }

  /** Nouvelles CLI : une liste à cocher, proposée une fois. Les non cochées et celles qui échouent ne reviennent plus (/clis les rajoute). */
  const proposed = new Set<Cli>();
  function welcome(found = newcomers(env.config).filter(c => !proposed.has(c))): void {
    if (!found.length) { screen.show(null); return void newProviders(); }
    for (const cli of found) proposed.add(cli);
    screen.show({ title: t().pickClis, items: found.map(cli => ({ label: cli, hint: t().addCliHint, value: () => {} })),
      // Échap = « aucune » : la question n'est posée qu'une fois (/clis permet de les ajouter plus tard).
      checks: { checked: found.map(() => false), onDone: chosen => void addClis(found, chosen.map(i => found[i]!)), onCancel: () => void addClis(found, []) } });
  }
  /** Fournisseurs connectés dans OpenCode mais inconnus d'orch : proposés une fois, leurs modèles reçoivent leur note aussitôt. */
  async function newProviders(): Promise<void> {
    if (onPath('mistral') && !installed('vibe' as Cli) && !env.config.asked.includes('vibe')) {
      env.config.asked.push('vibe'); save();
      screen.say(t().mistralIsNotVibe(ADAPTERS['vibe' as Cli].install.unix));
    }
    if (!env.available.includes('opencode')) return;
    const mine = ++turn;
    try {
      const names = (await directory()).providers, free = (id: string) => names[id]!.models.filter(m => m.free).length;
      const found = (await connectedProviders()).filter(id => id !== 'opencode' && !env.config.providers[id] && !env.config.asked.includes(id)
        && allowed(names[id]!.models, true, env.config.maxPrice).length);
      if (mine !== turn || !found.length) return;
      const settle = (chosen: string[]) => { env.config.asked = [...new Set([...env.config.asked, ...found])]; save(); screen.show(null); void addProviders(chosen.map(id => ({ id, paid: !free(id) }))); };
      screen.show({ title: t().pickProviders, items: found.map(id => ({ label: names[id]!.name, value: () => {},
        hint: free(id) ? t().useFree(free(id)) : `⚠ ${t().usePaid(allowed(names[id]!.models, true, env.config.maxPrice).length, env.config.maxPrice)}` })),
        checks: { checked: found.map(() => false), onDone: chosen => settle(chosen.map(i => found[i]!)), onCancel: () => settle([]) } });
    } catch { /* sans réseau : proposé au prochain démarrage */ }
  }
  async function addProviders(chosen: { id: string; paid: boolean }[]): Promise<void> {
    for (const { id, paid } of chosen) try {
      const models = await refreshProvider(id, ask());
      // Payant seulement si la ligne cochée l'annonçait : jamais déduit d'une liste vide ou changée entre-temps.
      env.config.providers[id] = { paid, first: false };
      save();
      screen.say(t().providerOn((await directory()).providers[id]!.name, allowed(models, paid, env.config.maxPrice).length, ''));
    } catch (e) { screen.fail(`${id} : ${(e as Error).message}`); }
  }
  async function addClis(found: Cli[], chosen: Cli[]): Promise<void> {
    screen.show(null);
    void newProviders();
    for (const cli of found) if (!chosen.includes(cli)) dismiss(env.config, cli);
    if (!chosen.length) return screen.say(t().canAdd);
    // Toutes testées en même temps : on attend la plus lente, pas la somme. Puis un seul résumé.
    screen.say(t().testingClis(chosen.join(', ')));
    const results = await Promise.all(chosen.map(cli => join1(env.config, cli).catch((e: Error) => ({ ok: false, error: e.message }))));
    const failed: string[] = [];
    chosen.forEach((cli, i) => {
      const r = results[i]!;
      if (r.ok) { if (!env.available.includes(cli)) env.available.push(cli); screen.say(t().joined(cli)); return; }
      dismiss(env.config, cli); // plus de relance à chaque démarrage
      const { why, fix } = notReady(r.error, ADAPTERS[cli].login);
      failed.push(t().notReady(cli, why, fix));
    });
    if (failed.length) screen.fail(`${t().notReadyTitle}\n${failed.join('\n')}\n${t().canAdd}`);
  }

  /** /skills add : comme npx skills, on coche les IA qui recevront le skill (celles de l'équipe d'office). */
  function installSkill(source: string, after: () => Promise<void>): void {
    if (!/^[\w.@:/#~-]+$/.test(source)) return screen.say(t().skillUsage); // passé tel quel à npx, sans shell
    const clis = knownClis().filter(installed).filter(c => SKILL_AGENTS[c]);
    for (const c of knownClis().filter(installed)) if (!SKILL_AGENTS[c]) screen.say(t().skillNotSupported(c));
    screen.show({ title: t().skillWhere(source), items: clis.map(cli => ({ label: cli, hint: SKILL_AGENTS[cli]!, value: () => {} })),
      checks: { checked: clis.map(c => env.config.enabled.includes(c)), onDone: chosen => {
        screen.show(null);
        if (!chosen.length) return screen.say(t().skillNoCli);
        const agents = chosen.flatMap(i => ['-a', SKILL_AGENTS[clis[i]!]!]);
        void screen.handOver('npx', ['-y', 'skills', 'add', source, '-g', ...agents], env.cwd).then(async done => {
          if (!done) return screen.fail(t().waitAgents);
          await after();
        }, (e: Error) => screen.fail(e.message));
      } } });
  }

  /** Dossiers vus dans les sessions, le plus récent d'abord : la racine du dépôt, ou le dossier lui-même sans git. */
  function projects(request = '', start?: () => void): boolean {
    const places = [...listSessions(env.available).sessions.map(s => ({ dir: s.cwd, at: s.at })), ...journal.folders()];
    const found = new Map<string, number>();
    for (const { dir, at } of places.sort((a, b) => b.at - a.at)) {
      const real = dir && existsSync(dir) ? realpathSync.native(dir) : null, root = real && (repository(real) ?? real);
      if (root && root !== homedir() && !found.has(root)) found.set(root, at);
    }
    if (!found.size) { if (!start) screen.fail(t().noProject); return false; }
    // Un projet nommé dans la demande passe devant : « continue sigap » → sigap-invest-backend.
    const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
    const words = plain(request).split(/[^a-z0-9]+/).filter(w => w.length > 3);
    const named = (dir: string) => plain(basename(dir)).split(/[^a-z0-9]+/).filter(w => words.includes(w)).length;
    const list = [...found].sort(([a], [b]) => named(b) - named(a));
    const stay = start ? [{ label: t().stayHere, hint: t().stayHint, value: start }] : [];
    const choices = list.map(([dir, at]) => ({
      label: basename(dir), hint: `${repository(dir) || protectable(dir) ? '' : `⚠ ${t().stayHint} · `}${dir.replace(homedir(), '~')} · ${new Date(at).toLocaleDateString(env.config.language)}`, value: () => {
        env.cwd = dir;
        env.rules = new Set(); // les permissions données valaient pour l'autre projet
        env.dirs = skillDirs(dir, env.config.skillDirs);
        journal.open(dir);
        void env.catalog.refresh(env.dirs, ask()).catch((e: Error) => screen.fail(t().catalogError(e.message)));
        screen.show(null);
        screen.say(t().nowIn(dir));
        start?.();
      } }));
    screen.show({ title: t().whichProject, items: named(list[0]![0]) ? [...choices, ...stay] : [...stay, ...choices] });
    return true;
  }

  function session(s: Session): void {
    const short = s.title.slice(0, 70);
    const tail = (count: number, max: number) => readSession(s).slice(-count).map(m => `${m.who === 'user' ? `› ${t().you}` : `■ ${s.cli}`}: ${m.text.length > max ? `${m.text.slice(0, max)}…` : m.text}`).join('\n\n');
    const guard = (run: () => void) => () => { screen.show(null); try { run(); } catch (e) { screen.fail((e as Error).message); } };
    screen.show({ title: short, items: [
      { label: t().readIt, value: guard(() => screen.say(`${short}\n\n${tail(8, 1200) || t().noMessages}`)) },
      { label: t().openIn(s.cli), hint: t().openHint, value: guard(() => {
        if (!existsSync(s.cwd)) return screen.fail(t().folderGone(s.cwd));
        void screen.handOver(s.cli, resumeArgs(s), s.cwd).then(ok => { if (!ok) screen.fail(t().waitAgents); }, (e: Error) => screen.fail(e.message));
      }) },
      { label: t().useIt, hint: t().useHint, value: guard(() => {
        const text = tail(12, 600);
        if (!text) return screen.fail(t().noMessages);
        journal.add({ task: t().imported(short), by: s.cli, output: text, files: [] });
        screen.say(t().used(short));
      }) },
    ] });
  }

  function settings(): void {
    const { config } = env;
    const choose = <T,>(title: string, values: [string, T][], apply: (v: T) => void) => () => screen.show({ title, items: values.map(([label, v]) => ({
      label, value: () => { apply(v); save(); settings(); } })) });
    screen.show({ title: t().settings, items: [
      { label: t().language, hint: LANGUAGES[config.language], value: choose(t().language, (Object.entries(LANGUAGES) as [Language, string][]).map(([id, name]) => [name, id]), v => { config.language = v; setLanguage(v); }) },
      { label: t().providers, hint: Object.keys(config.providers).join(', ') || t().off, value: () => void providers() },
      { label: t().maxAgents, hint: `${config.maxParallel}`, value: choose(t().maxAgents, [1, 2, 3, 4, 6].map(n => [`${n}`, n]), v => { config.maxParallel = v; }) },
      { label: t().maxPrice, hint: `$${config.maxPrice}/M`, value: choose(t().maxPrice, [1, 5, 15, 50].map(n => [`$${n}/M`, n]), v => { config.maxPrice = v; }) },
      ...(jevAvailable() ? [] : [{ label: t().understanding, hint: config.understanding === 'ai' ? t().withAi : t().locally, value: () => screen.show({ title: t().understanding, items: [
        { label: t().withAi, hint: t().withAiHint, value: () => { config.understanding = 'ai'; save(); settings(); } },
        { label: t().locally, hint: t().locallyHint, value: () => { config.understanding = 'local'; save(); settings(); } }] }) }]),
      { label: t().browserSetting, hint: t().yesNo[config.browser ? 0 : 1]!, value: choose(t().browserSetting, [[t().yesNo[0]!, true], [t().yesNo[1]!, false]], v => { config.browser = v; }) },
      { label: t().jevKey, hint: `${jevAvailable() ? t().set : t().notSet} · ${t().jevHint}`, value: () => screen.show({ title: t().pasteKey('TypeSafe', 'TYPESAFE_API_KEY'), items: [], secret: v => { saveKey('TYPESAFE_API_KEY', v); screen.show(null); screen.say(t().saved); } }) },
    ] });
  }
  return { providers, settings, history, projects, clis, mcp, updates, welcome, installSkill, cancel: () => { turn++; } };
}

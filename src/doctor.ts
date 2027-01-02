/** /doctor : tout ce dont orch a besoin, vérifié pour de vrai et sans tokens ; chaque problème dit quoi faire. */
import { GIT } from './which.js';
import { spawnSync } from 'node:child_process';
import { readdirSync, statfsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ADAPTERS } from './adapters.js';
import { chrome } from './browser.js';
import type { Catalog } from './catalog.js';
import { knownClis } from './clis.js';
import { activePauses, HOME, readJson, type Config } from './config.js';
import { free } from './heartbeat.js';
import { EVENTS } from './hooks.js';
import { t } from './i18n.js';
import { jevAvailable } from './jev.js';
import { protectable, repository } from './repo.js';
import { claudeServers, ownServers, RECEIVES, tryServer, type Health, type Servers } from './mcp.js';
import { online } from './resilience.js';
import { installed } from './runner.js';
import type { Cli } from './types.js';
import { findUpdates, version, type Update } from './updates.js';

/** `ok` null : rien de cassé, mais à savoir. */
export interface Line { ok: boolean | null; name: string; detail: string; fix?: string }
export interface Section { title: string; lines: Line[] }

const FILES: Record<string, (data: any) => string | undefined> = {
  'config.json': () => undefined,
  'clis.json': () => undefined,
  'hooks.json': d => { const bad = Object.keys(d).filter(k => !(EVENTS as readonly string[]).includes(k)); return bad.length ? t().unknownEvents(bad.join(', '), EVENTS.join(', ')) : undefined; },
  'mcp.json': d => d.mcpServers && typeof d.mcpServers === 'object' ? undefined : '{ "mcpServers": { … } }',
};
export function fileLines(home = HOME): Line[] {
  return Object.entries(FILES).flatMap(([name, look]): Line[] => {
    try {
      const data = readJson<unknown>(join(home, name), undefined);
      if (data === undefined) return [];
      const wrong = look(data);
      return [{ ok: !wrong, name, detail: wrong ?? '' }];
    } catch (e) { return [{ ok: false, name, detail: (e as Error).message, fix: t().fixFile }]; }
  });
}

export async function mcpLines(config: Config, sources: { own: Servers; claude: Servers } = { own: safe(ownServers, {}), claude: claudeServers() }, test: (s: Servers[string]) => Promise<Health> = tryServer): Promise<Line[]> {
  const all = [...Object.entries(sources.own).map(([n, s]) => [n, s, true] as const), ...Object.entries(sources.claude).filter(([n]) => !(n in sources.own)).map(([n, s]) => [n, s, config.mcp.includes(n)] as const)];
  return Promise.all(all.map(async ([name, server, everyone]): Promise<Line> => {
    const h = await test(server);
    return { ok: h.ok, name, detail: `${h.ok ? t().mcpTools(h.tools) : h.error} · ${everyone ? t().mcpAll(RECEIVES.join(', ')) : t().mcpClaudeOnly}`, ...(h.ok && !everyone && { fix: '/mcp' }), ...(broken(h.error) && { fix: t().npxBroken(broken(h.error)!) }) };
  }));
}
/** Installation npx interrompue : npm ne sait pas la réparer seul, il faut retirer son dossier. */
const broken = (error: string) => /ENOTEMPTY.*?'([^']*[\\/]_npx[\\/]\w+)/.exec(error)?.[1];
function safe<T>(read: () => T, otherwise: T): T { try { return read(); } catch { return otherwise; } }

/** Un nom de dossier peut contenir « ; » ou « $( ) » : la commande proposée doit pouvoir être copiée sans danger. */
export const shellSafe = (name: string) => /^[\w.:-]+$/.test(name) ? name : `'${name.replace(/\p{Cc}/gu, '').replaceAll("'", `'\\''`)}'`;

export async function doctor({ config, available, catalog, dirs, cwd }: { config: Config; available: Cli[]; catalog: Pick<Catalog, 'list'> & Partial<Pick<Catalog, 'risks'>>; dirs: string[]; cwd: string }): Promise<{ sections: Section[]; updates: Update[] }> {
  const net = await online(), pauses = activePauses();
  const [updates, clis, mcp] = await Promise.all([
    net ? findUpdates(available, true) : [],
    Promise.all(config.enabled.map(async (cli): Promise<Line> => {
      const adapter = ADAPTERS[cli];
      // Une seule IA suffit : les autres ne sont qu'une possibilité.
      if (!available.includes(cli) || !adapter) return { ok: available.length ? null : false, name: cli, detail: t().notInstalled.replace(/^\S+ /, ''), ...(adapter?.install.unix && { fix: process.platform === 'win32' ? adapter.install.windows : adapter.install.unix }) };
      const [v, answers] = await Promise.all([version(cli), net ? free(cli) : []]);
      const until = Object.entries(pauses).filter(([k]) => k === cli || k.startsWith(`${cli}:`));
      if (!answers) return { ok: false, name: cli, detail: t().noAnswer(v ?? '?'), fix: adapter.login };
      return { ok: until.length ? null : true, name: cli, detail: [v, ...until.map(([k, at]) => t().pausedUntil(k.slice(cli.length + 1) || t().wholeCli, new Date(at).toLocaleTimeString(config.language, { hour: '2-digit', minute: '2-digit' })))].filter(Boolean).join(' · '), ...(until.length && { fix: '/check' }) };
    })),
    mcpLines(config),
  ]);
  for (const u of updates) { const line = clis.find(l => l.name === u.cli); if (line) Object.assign(line, { ok: line.ok && null, detail: `${line.detail} → ${u.to}`, fix: line.fix ?? '/update' }); }
  const spare = knownClis().filter(c => !config.enabled.includes(c) && installed(c));
  const memory = process.availableMemory() / 2 ** 30, disk = statfsSync(homedir()), room = disk.bavail * disk.bsize / 2 ** 30;
  const git = spawnSync(GIT, ['--version'], { encoding: 'utf8' }).stdout?.trim(), browser = chrome();
  const kept = safe(() => readdirSync(join(HOME, 'patches')).length, 0), skills = catalog.list(dirs).length;
  const inRepo = repository(cwd) !== null, shadowed = !inRepo && protectable(cwd);
  return { updates, sections: [
    { title: t().drComputer, lines: [
      { ok: true, name: 'Node', detail: process.version },
      { ok: Boolean(git), name: 'git', detail: git?.replace('git version ', '') ?? t().drNoGit },
      { ok: net, name: 'internet', detail: net ? '' : t().drOffline },
      { ok: memory >= 1.4 ? true : null, name: t().drMemory, detail: `${memory.toFixed(1)} GB · ${t().drAgents(Math.max(1, Math.min(config.maxParallel, Math.floor(memory / 0.7))))}`, ...(memory < 1.4 && { fix: t().drCloseApps }) },
      { ok: room >= 5 ? true : null, name: t().drDisk, detail: `${room.toFixed(0)} GB` },
      { ok: browser ? true : null, name: t().drBrowser, detail: browser ?? t().drNoBrowser },
      { ok: inRepo || shadowed ? true : null, name: t().drProject, detail: inRepo ? cwd : shadowed ? t().drShadow : t().drNoRepo, ...(!inRepo && !shadowed && { fix: 'git init' }) },
    ] },
    { title: t().drAis, lines: [...clis, ...(spare.length ? [{ ok: null, name: t().drSpare, detail: spare.join(', '), fix: '/clis' }] : [])] },
    { title: 'MCP', lines: mcp.length ? mcp : [{ ok: null, name: '–', detail: t().mcpNone }] },
    { title: t().drOrch, lines: [
      { ok: skills ? true : null, name: 'skills', detail: String(skills), ...(!skills && { fix: '/reload' }) },
      // Bloqué : jamais proposé aux IA. Signalé : proposé, mais à regarder (souvent un script d'installation).
      ...(catalog.risks?.() ?? []).slice(0, 12).map(r => ({ ok: r.blocked ? false : null, name: r.name, detail: r.blocked ? `${t().drSkillBlocked}: ${r.blocked}` : r.held && !r.approved ? `${t().drSkillHeld}: ${r.held}` : `${t().drSkillWarned}: ${r.warned ?? r.held}`, fix: r.held && !r.approved && !r.blocked ? `orch skills allow -- ${shellSafe(r.name)}` : r.path })),
      { ok: true, name: t().drThinks, detail: jevAvailable() ? 'Jev' : t().understood.ai },
      ...fileLines(),
      ...(kept ? [{ ok: null, name: t().drKept, detail: `${kept} · ${join(HOME, 'patches')}` }] : []),
    ] },
  ] };
}

const mark = (ok: boolean | null) => ok === null ? '!' : ok ? '✓' : '✗';
export function doctorText(sections: Section[]): string {
  const all = sections.flatMap(s => s.lines), bad = all.filter(l => l.ok === false).length, warn = all.filter(l => l.ok === null).length;
  return `${sections.map(s => `${s.title}\n${s.lines.map(l => `  ${mark(l.ok)} ${l.name.padEnd(16)} ${l.detail}${l.fix ? `\n      → ${l.fix}` : ''}`).join('\n')}`).join('\n')}\n${t().drSum(bad, warn)}`;
}

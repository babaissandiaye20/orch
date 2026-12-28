/** /status : l'état du cluster, comme « kubectl get nodes ». */
import { activePauses, type Config } from './config.js';
import { t } from './i18n.js';
import { allowed, providerModels } from './providers.js';
import type { Journal } from './journal.js';
import { CLIS, type Spent } from './types.js';

const short = (n: number) => n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`;
/** « 42k lus (30k repris du cache) · 1k écrits », ou les crédits de Kiro. */
export const spentText = (s: Spent) => [s.input + s.output && `${short(s.input)} ${t().readIn}${s.cached ? ` (${short(s.cached)} ${t().cachedPart})` : ''} · ${short(s.output)} ${t().written}`,
  s.credits && `${s.credits.toFixed(2)} ${t().credits}`].filter(Boolean).join(' · ');

export function usageText(journal: Pick<Journal, 'spending'>): string {
  const part = (title: string, days: number) => {
    const rows = journal.spending(Date.now() - days * 86_400_000);
    return `${title}\n${rows.map(r => `  ${`${r.cli} · ${r.model}`.padEnd(46)} ${t().runsCount(r.runs).padEnd(11)} ${spentText(r)}`).join('\n') || `  ${t().noUsage}`}`;
  };
  return `${part(t().today, 1)}\n${part(t().week, 7)}`;
}

export function statusText({ available, config }: { available: string[]; config: Config }): string {
  const pauses = Object.entries(activePauses()), store = providerModels();
  const paused = (prefix: string) => pauses.filter(([k]) => k === prefix.slice(0, -1) || k.startsWith(prefix)).map(([k, until]) =>
    t().pausedUntil(k.slice(prefix.length) || t().wholeCli, new Date(until).toLocaleTimeString(config.language, { hour: '2-digit', minute: '2-digit' })));
  const line = (name: string, state: string, notes: string[]) => `  ${name.padEnd(14)}${state}${notes.length ? `\n${notes.map(n => `      ${n}`).join('\n')}` : ''}`;
  const isProvider = (k: string) => Object.keys(config.providers).some(id => k.startsWith(`${id}/`));
  return [
    ...[...new Set([...CLIS, ...config.enabled])].map(cli => line(cli, available.includes(cli) ? t().ready : config.enabled.includes(cli) ? t().notInstalled : t().notEnabled,
      paused(`${cli}:`).filter(n => !isProvider(n)))),
    ...Object.entries(config.providers).map(([id, p]) => line(id,
      `${allowed(store[id] ?? [], p.paid, config.maxPrice).length} · ${p.paid ? t().freeAndPaid : t().freeOnly} · ${p.first ? t().first : t().backup}`, paused(`opencode:${id}/`))),
  ].join('\n');
}

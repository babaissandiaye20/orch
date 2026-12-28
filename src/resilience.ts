/** Pannes passagères : reconnaître une coupure, attendre qu'elle passe, réessayer sans insister. */
import { lookup } from 'node:dns/promises';

/** Le réseau ou un serveur surchargé : la même demande peut réussir plus tard. */
const TRANSIENT = /ECONN(RESET|REFUSED|ABORTED)|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|socket hang up|fetch failed|network|connection (error|closed|reset|lost|refused|timed out)|unable to connect|could(n't| not) connect|getaddrinfo|overloaded|\b(408|500|502|503|504|529)\b|bad gateway|service unavailable|gateway time-?out|internal server error|temporarily/i;
export const isTransient = (error: string) => TRANSIENT.test(error);

export const ATTEMPTS = 3;
const BASE = 2000, CAP = 30_000;
/** Attente exponentielle, tirée au hasard pour que des agents parallèles ne reviennent pas tous ensemble. */
export const backoff = (attempt: number, random = Math.random) => Math.round(Math.min(CAP, BASE * 2 ** attempt) * (0.5 + random() / 2));

/** Attend, ou rend la main aussitôt si l'utilisateur arrête. */
export const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done, { once: true });
});

const HOSTS = ['cloudflare.com', 'google.com', 'github.com'];
/** Internet répond-il ? Un seul nom trouvé suffit. */
export async function online(): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>(r => { timer = setTimeout(r, 5000, false); });
  try { return await Promise.race([Promise.any(HOSTS.map(h => lookup(h))).then(() => true, () => false), late]); } finally { clearTimeout(timer); }
}

export interface Network { online(): Promise<boolean>; sleep: typeof sleep }
export const NETWORK: Network = { online, sleep };
const LONGEST = 15 * 60_000;

/** Attend le retour de la connexion ; false si elle ne revient pas ou si l'utilisateur arrête. */
export async function reconnect(net: Network, signal: AbortSignal, longest = LONGEST): Promise<boolean> {
  for (let waited = 0, step = 3000; waited < longest && !signal.aborted; waited += step, step = Math.min(step * 1.5, 20_000)) {
    if (await net.online()) return true;
    await net.sleep(step, signal);
  }
  return !signal.aborted && net.online();
}

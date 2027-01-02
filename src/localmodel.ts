/** Gratuit « cloud » ou gratuit « local » : le premier envoie votre code à un fournisseur, le second ne quitte pas la machine. */
import { sync as which } from './which.js';
import { spawnSync } from 'node:child_process';
import { providerEnv } from './providers.js';

/** Programmes qui font tourner le modèle eux-mêmes. Un autre serveur sur localhost peut n'être qu'un relais vers internet : pas cru. */
const LOCAL = /^(?:ollama|lmstudio|llama\.cpp)\//;
/** Ollama relaie aussi des modèles hébergés chez lui (« glm-5:cloud », « gpt-oss:120b-cloud ») : ceux-là sortent de la machine. */
export const localName = (model: string) => LOCAL.test(model) && !/cloud/i.test(model);

const urls = (v: unknown): string[] => typeof v === 'string' ? (/^[a-z]+:\/\//i.test(v) ? [v] : []) : v && typeof v === 'object' ? Object.values(v).flatMap(urls) : [];
const loopback = (url: string) => { try { return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname); } catch { return false; } };

/** Vrai si toutes les adresses données à ce fournisseur, dans tous les fichiers de réglages lus par OpenCode, sont sur cette machine.
 *  Un projet peut redéfinir « ollama » vers un serveur distant : une seule adresse distante suffit à refuser. */
export function runsHere(model: string, documents: unknown): boolean {
  if (!localName(model) || !Array.isArray(documents)) return false;
  const id = model.slice(0, model.indexOf('/'));
  const found = documents.flatMap(d => [d?.info?.providers?.[id], d?.info?.provider?.[id]]).flatMap(urls);
  return found.length > 0 && found.every(loopback);
}

/** Lit les réglages d'OpenCode une seule fois, et seulement si un modèle au nom local se présente. Sans réponse : non. */
export function localCheck(cwd: string): (model: string) => boolean {
  let documents: unknown;
  return model => {
    if (!localName(model)) return false;
    if (documents === undefined) {
      const opencode = which('opencode');
      if (!opencode) { documents = null; return false; }
      const r = spawnSync(opencode, ['debug', 'config'], { cwd, encoding: 'utf8', timeout: 10_000, env: { ...process.env, ...providerEnv() } });
      try { documents = JSON.parse(r.stdout); } catch { documents = null; }
    }
    return runsHere(model, documents);
  };
}

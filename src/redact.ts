/**
 * Retire d'un texte tout ce qui ressemble à une clé, avant qu'il s'affiche ou entre dans l'historique.
 *
 * Adapté de T3 Code, packages/shared/src/telemetryScrub.ts (https://github.com/pingdotgg/t3code),
 * Copyright (c) 2026 T3 Tools Inc., sous licence MIT (texte complet dans THIRD_PARTY_NOTICES.md).
 * Repris : les motifs de jetons, de JWT et d'URL avec identifiants, et la fusion des zones qui se chevauchent.
 * Ajouté pour orch : les préfixes des fournisseurs qu'orch connaît, « Bearer … » et « api_key = … »,
 * et les valeurs exactes des clés enregistrées dans orch ou présentes dans l'environnement.
 * Laissés de côté : chemins et adresses e-mail, utiles dans un historique qui reste sur la machine.
 */
import { savedKeys } from './providers.js';

export const REDACTED = '[redacted]';

const escapeRegExp = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&');

const TOKEN_PREFIX =
  /\b(?:(?:sk|pk|rk|gsk|csk|xai|hf|nvapi|tvly)[-_]|sk_live_|pk_live_|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|xapp-|npm_|AIza|AKIA|ASIA)[A-Za-z0-9_-]{8,}/gu;
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu;
const CREDENTIAL_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@\S+/giu;
// Seule la valeur part : « Bearer » et « api_key: » restent, pour qu'on comprenne encore le message.
const BEARER = /(?<=\bbearer\s+)[A-Za-z0-9._~+/-]{12,}=*/giu;
// Le nom peut avoir un préfixe ou une suite : OPENAI_API_KEY, AWS_SECRET_ACCESS_KEY, DB_PASSWORD, "access_token".
const ASSIGNED = /(?<=(?:api[ _-]?key|access[ _-]?key|private[ _-]?key|token|secret|passw(?:or)?d|credential)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)[^\s"',;]{8,}/giu;

/** Remplace l'union de ce que trouvent les motifs, pour qu'un chevauchement parte en entier. */
const redactAll = (text: string, patterns: ReadonlyArray<RegExp>) => {
  const spans = patterns
    .flatMap(pattern => Array.from(text.matchAll(pattern), match => [match.index, match.index + match[0].length]))
    .sort(([a = 0], [b = 0]) => a - b);
  let result = '';
  let at = 0;
  for (const [start = 0, end = 0] of spans) {
    if (start < at) {
      at = Math.max(at, end);
      continue;
    }
    result += `${text.slice(at, start)}${REDACTED}`;
    at = end;
  }
  return result + text.slice(at);
};

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;

/** Valeurs à cacher telles quelles : clés enregistrées dans orch et variables d'environnement au nom de secret.
 *  Moins de 8 caractères, on garderait des mots ordinaires ; une valeur sur plusieurs lignes se cherche ligne par ligne. */
export function knownSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  let saved: string[] = [];
  try { saved = Object.values(savedKeys()); } catch { /* pas encore de fichier de clés */ }
  const fromEnv = Object.entries(env).filter(([name, v]) => v && SECRET_NAME.test(name)).map(([, v]) => v!);
  return [...new Set([...saved, ...fromEnv].flatMap(v => v.split('\n')).map(v => v.trim()).filter(v => v.length >= 8))];
}

export function redact(text: string, known: ReadonlyArray<string> = knownSecrets()): string {
  if (!text) return text;
  // Une clé longue part même collée à d'autres lettres ; une courte (moins de 12) seulement seule, sinon des mots partiraient.
  // Ses formes encodées dans une URL ou un JSON partent aussi.
  const exact = [...new Set(known.flatMap(v => [v, encodeURIComponent(v), JSON.stringify(v).slice(1, -1)]))]
    .map(v => new RegExp(v.length >= 12 ? escapeRegExp(v) : `(?<![A-Za-z0-9_])${escapeRegExp(v)}(?![A-Za-z0-9_])`, 'gu'));
  return redactAll(text, [CREDENTIAL_URL, TOKEN_PREFIX, JWT, BEARER, ASSIGNED, ...exact]);
}

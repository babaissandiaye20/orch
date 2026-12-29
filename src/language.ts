/** Choix de la langue au premier lancement : une liste numérotée, anglais par défaut. */
import type { Interface } from 'node:readline/promises';
import { LANGUAGES, type Language } from './i18n.js';

export function pickLanguage(answer: string): Language {
  const a = answer.trim().toLowerCase(), ids = Object.keys(LANGUAGES) as Language[];
  const n = Number(a);
  if (Number.isInteger(n) && n >= 1 && n <= ids.length) return ids[n - 1]!;
  return ids.find(id => id === a || LANGUAGES[id].toLowerCase() === a) ?? 'en';
}

export async function askLanguage(rl: Interface): Promise<Language> {
  const list = (Object.entries(LANGUAGES) as [Language, string][]).map(([, name], i) => `  ${i + 1}. ${name}`).join('\n');
  return pickLanguage(await rl.question(`Language / Langue / Sprache / 语言\n${list}\n[1] `));
}

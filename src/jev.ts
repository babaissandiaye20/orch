/** Jev (TypeSafe) : jugements typés et rapides. Aucun texte n'est généré ici. */
import { savedKeys } from './providers.js';

export type Question =
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] }
  | { type: 'noul'; instructions: string };

export interface Answer { choice?: string; probabilities?: Record<string, number>; score?: number; noul?: number }
export type Ask = (state: string, questions: Record<string, Question>) => Promise<Record<string, Answer>>;

const key = () => process.env.TYPESAFE_API_KEY || savedKeys().TYPESAFE_API_KEY;
export const jevAvailable = () => Boolean(key());

export const askJev: Ask = async (state, questions) => {
  // Deux essais courts : au-delà, l'analyse locale ou l'IA de l'utilisateur prend le relais.
  const call = () => fetch('https://api.typesafe.ai/v1/systemone', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'jev-latest', state, questions }),
    signal: AbortSignal.timeout(15_000),
  });
  let response = await call().catch(() => null);
  if (!response || response.status >= 500 || response.status === 429) {
    await new Promise(r => setTimeout(r, 500 + Math.random() * 1000));
    response = await call();
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { answers } = (await response.json()) as { answers?: Record<string, Answer> };
  if (!answers) throw new Error('unexpected answer');
  return answers;
};

export const topChoices = (answer: Answer | undefined, n: number): string[] =>
  Object.entries(answer?.probabilities ?? {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name]) => name);

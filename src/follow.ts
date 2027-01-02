/** Aller au bout d'une demande : après chaque tour, l'agent dit ce qui reste, et orch enchaîne. */
import type { Task, Turn } from './journal.js';
import { t } from './i18n.js';
import { runRequest, type Env, type Hooks, type Options, type Outcome } from './session.js';

/** Au-delà, l'utilisateur reprend la main : une boucle sans fin viderait les quotas. */
export const MAX_ROUNDS = 8;

export const nextTask = (goal: string, steps: string[]) =>
  `${goal}\n\nEarlier rounds are done (see the history). Do now what remains:\n${steps.map((s, i) => `${i + 1}. ${s}`).join('\n')}`;

export interface GoalHooks extends Hooks {
  /** Un tour est fini : l'afficher et le garder en mémoire. */
  onRound(task: string, outcome: Outcome): void;
  /** Liste de tâches à jour ; tout est fini quand `over`. */
  onTasks?(tasks: Task[], over: boolean): void;
  /** L'utilisateur a écrit autre chose : sa demande passe avant la suite. */
  waiting?(): boolean;
}

export async function runGoal(goal: string, history: () => Turn[], options: () => Options, env: Env, signal: AbortSignal, hooks: GoalHooks, run: typeof runRequest = runRequest, resumed: Task[] = []): Promise<void> {
  const open = resumed.filter(x => !x.done).map(x => x.text);
  let tasks = resumed, task = open.length ? nextTask(goal, open) : goal, seen = '', idle = 0;
  if (!options().why) hooks.onTasks?.(tasks, false);
  for (let round = 1; ; round++) {
    const current = { ...options(), said: options().said ?? goal }, outcome = await run(task, history(), current, env, signal, hooks), steps = outcome.next ?? [];
    hooks.onRound(task, outcome);
    if (current.why) return;
    // Absente de la nouvelle liste = faite, sauf si le tour a été refusé.
    if (!outcome.stop || steps.length) tasks = [...tasks.map(x => ({ ...x, done: x.done || !steps.includes(x.text) })).filter(x => x.done), ...steps.map(text => ({ text, done: false }))];
    hooks.onTasks?.(tasks, !steps.length && !outcome.stop);
    if (!steps.length) return;
    const list = steps.map((s, i) => `${i + 1}. ${s}`).join('\n'), same = list === seen;
    idle = outcome.files.length ? 0 : idle + 1;
    // Freins : refus ou défaut non corrigé, liste qui se répète, deux tours sans rien changer, trop de tours, arrêt.
    if (outcome.stop || same || idle > 1 || round >= MAX_ROUNDS || signal.aborted || hooks.waiting?.()) return hooks.onNote(t().leftToDo(list));
    hooks.onNote(t().goingOn(round + 1, list));
    seen = list;
    task = nextTask(goal, steps);
  }
}

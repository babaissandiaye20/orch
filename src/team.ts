/**
 * Équipe : des rôles qui se transmettent des documents validés par l'utilisateur, puis le développement.
 * Un rôle = un fichier ~/.config/orch/team/<nom>.md, modifiable. Jamais lu dans le projet : ses consignes viendraient d'un inconnu.
 * Pas de discussion libre : une seule relecture croisée, et seuls les rôles interrogés corrigent leur document.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { HOME, readJson } from './config.js';
import { t } from './i18n.js';
import { runRequest, type Env, type Hooks, type Options, type Outcome } from './session.js';
import { ROLES, type Role } from './types.js';

export interface Member { id: string; title: string; /** Document écrit, dans docs/team. */ writes: string; /** Rôles à attendre. */ after: string[]; role: Role; /** Skills imposés ; les autres sont choisis selon la tâche. */ skills: string[]; body: string }
export interface Question { to: string; question: string }

export const DOCS = 'docs/team';
export const MAX_QUESTIONS = 3;

const DEFAULT_TEAM: Record<string, string> = {
  analyst: `---
title: Analyst
writes: needs.md
after:
role: research
skills:
---
Turn the idea into needs that a developer can build and check:
- who uses it and what for, in a few lines;
- the features of the first version, each with acceptance criteria that can be tested;
- the business rules, with the edge cases (amounts, dates, duplicates, rights);
- what is out of scope;
- the assumptions you made, listed apart so that the user can correct them.
Keep every constraint of the idea word for word (names, routes, formats, technologies).
`,
  database: `---
title: Database designer
writes: data.md
after: analyst
role: architecture
skills:
---
Design the data for these needs, and nothing more:
- the tables, with columns, types, keys, unique and check constraints;
- which constraint protects each business rule, and which rules the code must protect;
- the indexes that a listed feature really needs;
- the ready-to-use creation script.
Choose the simplest database that fits; if the project already has one, keep it.
`,
  screens: `---
title: UI/UX designer
writes: screens.md
after: analyst
role: design
skills:
---
Design the screens for these needs, and nothing more:
- the list of screens and the path of the user between them;
- for each screen: what it shows, the actions, the empty, loading and error states, the exact texts;
- the visual direction in a few lines: colours, type, spacing; it must be readable on a phone and with a keyboard.
If the project already has a design, follow it.
`,
};

export function parseMember(id: string, text: string): Member | null {
  const [, head = '', body = ''] = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text) ?? [];
  const field = (name: string) => new RegExp(`^${name}:[ \\t]*(.*)$`, 'm').exec(head)?.[1]?.trim() ?? '';
  const list = (name: string) => field(name).split(',').map(x => x.trim()).filter(Boolean);
  const writes = field('writes'), role = (field('role') || 'architecture') as Role;
  // Un simple nom de fichier : un rôle n'écrit pas ailleurs que dans le dossier de l'équipe.
  if (!/^[\w-]+\.md$/.test(writes) || !(role in ROLES) || role === 'review' || !body.trim()) return null;
  return { id, title: field('title') || id, writes, after: list('after'), role, skills: list('skills'), body: body.trim() };
}

/** Lit l'équipe ; les rôles de départ sont écrits la première fois, pour être modifiés. */
export function loadTeam(dir = join(HOME, 'team')): Member[] {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
    for (const [id, text] of Object.entries(DEFAULT_TEAM)) writeFileSync(join(dir, `${id}.md`), text);
  }
  const team = readdirSync(dir).filter(f => f.endsWith('.md')).sort().map(f => {
    const member = parseMember(basename(f, '.md'), readFileSync(join(dir, f), 'utf8'));
    if (!member) throw new Error(t().badMember(join(dir, f)));
    return member;
  });
  const twice = team.find((m, i) => team.findIndex(x => x.writes === m.writes) !== i);
  if (twice) throw new Error(t().sameDocument(twice.writes));
  return team;
}

/** Étapes : dans chacune, les rôles travaillent en même temps. */
export function stages(team: Member[]): Member[][] {
  const done = new Set<string>(), left = [...team], result: Member[][] = [];
  while (left.length) {
    // Un rôle retiré de l'équipe n'est plus attendu.
    const ready = left.filter(m => m.after.every(id => done.has(id) || !team.some(x => x.id === id)));
    if (!ready.length) throw new Error(t().teamLoop(left.map(m => m.id).join(', ')));
    result.push(ready);
    for (const m of ready) { done.add(m.id); left.splice(left.indexOf(m), 1); }
  }
  return result;
}

const path = (m: Member) => `${DOCS}/${m.writes}`;
export const memberTask = (m: Member, idea: string, inputs: Member[]) => `You are the ${m.title} of a small team. Write only the file ${path(m)}: no code, no other file.
${inputs.length ? `First read what the team already decided: ${inputs.map(path).join(', ')}. Do not repeat it, do not contradict it.\n` : ''}Two pages at most, in the language of the idea. The user reads it, corrects it and approves it, then developers build from it.

${m.body}

Idea of the user:
${idea}`;

export const readerPrompt = (members: Member[], idea: string) => `You are the supervisor of a team. Read these documents, written by different roles, before the development starts:
${members.map(m => `- "${m.id}" (${m.title}): ${path(m)}`).join('\n')}

Look only for what would make a developer build something wrong: two documents that contradict each other, or a need that no document covers. Ignore style and nice-to-have ideas. For each one, ask the role that must correct its document, quoting the other document. At most ${MAX_QUESTIONS} questions, most serious first. Most of the time there are none.
Answer only with JSON: [{"to": "role id", "question": "..."}] or []

Idea of the user:
${idea}`;

export function parseQuestions(output: string, ids: string[]): Question[] {
  try {
    const list: unknown = JSON.parse(/\[[\s\S]*\]/.exec(output)?.[0] ?? '');
    return (Array.isArray(list) ? list : []).filter(q => ids.includes(q?.to) && typeof q.question === 'string' && q.question.trim()).slice(0, MAX_QUESTIONS);
  } catch { return []; }
}

export const answerPrompt = (m: Member, questions: string[]) => `You are the ${m.title} of a small team. The other roles found this in your document ${path(m)}:
${questions.map(q => `- ${q}`).join('\n')}

Read the documents in ${DOCS}. If a point is right, correct your document, and only this file, with the smallest change. If it is wrong, change nothing. Then say in one line per point what you decided and why.`;

export const buildTask = (team: Member[], idea: string) => `Build the project described by these documents, approved by the user: ${team.map(path).join(', ')}. Read them first: they win over the idea below, except where they forget one of its constraints. Do not change them. Write the tests of the acceptance criteria, and run them.

Idea of the user:
${idea}`;

interface Kept { idea?: string; made?: Record<string, string> }
const hash = (...parts: string[]) => createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 16);
const memory = (cwd: string) => join(HOME, 'teams', `${hash(cwd)}.json`);

/**
 * Fait écrire et valider les documents, étape par étape. Renvoie la demande de développement, ou null si l'utilisateur a refusé.
 * Un document déjà fait n'est refait que si ce dont il dépend a changé : en corriger un à la main ne relance que la suite.
 */
export async function runTeam(wanted: string, options: Options, env: Env, signal: AbortSignal, hooks: Hooks & { onRound(task: string, outcome: Outcome): void }, team = loadTeam(), run: typeof runRequest = runRequest): Promise<string | null> {
  const file = memory(env.cwd), kept = readJson<Kept>(file, {}), idea = wanted.trim() || kept.idea;
  if (!idea) throw new Error(t().teamIdea);
  if (!team.length) throw new Error(t().teamEmpty);
  if (options.mode === 'plan') throw new Error(t().teamPlan);
  const made = { ...kept.made }, read = (m: Member) => { try { return readFileSync(join(env.cwd, path(m)), 'utf8'); } catch { return ''; } };
  const save = () => { mkdirSync(join(HOME, 'teams'), { recursive: true }); writeFileSync(file, JSON.stringify({ idea, made }), { mode: 0o600 }); };
  const before: Member[] = [];
  for (const stage of stages(team)) {
    const inputs = (m: Member) => before.filter(x => m.after.includes(x.id));
    const origin = (m: Member) => hash(idea, m.body, ...inputs(m).map(read));
    const todo = stage.filter(m => !read(m) || made[m.id] !== origin(m));
    if (todo.length < stage.length) hooks.onNote(t().teamKept(stage.filter(m => !todo.includes(m)).map(path).join(', ')));
    if (todo.length) {
      const { role, level, why, single, ...rest } = options;
      const outcome = await run(t().teamStep(todo.map(m => m.title).join(' + ')), [], { ...rest, team: { idea, now: todo, all: [...before, ...stage], inputs } }, env, signal, hooks);
      hooks.onRound(t().teamStep(todo.map(m => m.title).join(' + ')), outcome);
      if (outcome.stop || todo.some(m => !read(m))) { hooks.onNote(t().teamStopped); return null; }
      for (const m of todo) made[m.id] = origin(m);
      // La relecture a pu corriger un document plus ancien : les autres en tiennent déjà compte.
      for (const m of before) if (outcome.files.includes(path(m))) for (const x of [...before, ...stage]) if (x.after.includes(m.id) && read(x)) made[x.id] = hash(idea, x.body, ...[...before, ...stage].filter(y => x.after.includes(y.id)).map(read));
      save();
    }
    before.push(...stage);
  }
  return buildTask(team, idea);
}

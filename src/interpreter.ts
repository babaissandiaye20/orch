/** Interpréteur : comprend la demande (type, difficulté, découpage possible) et interroge le catalogue. */
import type { Catalog } from './catalog.js';
import { t } from './i18n.js';
import type { Config } from './config.js';
import { askJev, jevAvailable, topChoices, type Ask, type Question } from './jev.js';
import { analyse, FACETS, matchSkills, parseThought, thinkPrompt, type Facet } from './local.js';
import { ROLES, type Decision, type Level, type Role, type Skill } from './types.js';

const LEVELS = [
  'Mechanical or trivial: rename, typo, one-line change, short factual answer',
  'Ordinary: one feature, component, endpoint or fix with a clear scope',
  'Hard: unclear root cause, concurrency, security, money rules, system-wide design or many files',
];
const CHUNK = 250;      // un Choice accepte 255 options au plus
const MAX_SKILLS = 5;
const NEEDED = 0.6;     // seuil pour retenir un aspect
const FITS = 0.6;       // seuil pour charger un skill
const SPLIT = 0.5;      // seuil pour consulter le planificateur ; c'est lui qui décide, après avoir lu le projet

/** Meilleur skill pour chaque aspect : des skills complémentaires plutôt que trois qui se répètent. */
async function pickSkills(state: string, facets: Facet[], find: (domains: string[]) => Skill[], ask: Ask): Promise<Skill[]> {
  const lots = facets.flatMap(facet => {
    const candidates = find(FACETS[facet].domains);
    const chunks: Skill[][] = [];
    for (let i = 0; i < candidates.length; i += CHUNK) chunks.push(candidates.slice(i, i + CHUNK));
    return chunks.map(skills => ({ facet, skills }));
  });
  if (!lots.length) return [];
  const first = await ask(state, Object.fromEntries(lots.map((lot, i) => [`c${i}`, {
    type: 'choice', instructions: `For this aspect of the task: ${FACETS[lot.facet].need}. Which skill would help most?`,
    criteria: Object.fromEntries(lot.skills.map(s => [s.name, s.description.slice(0, 100)])),
  } satisfies Question])));
  const finalists = lots.flatMap((lot, i) => topChoices(first[`c${i}`], 3)
    .map(name => ({ facet: lot.facet, skill: lot.skills.find(s => s.name === name) }))
    .filter((x): x is { facet: Facet; skill: Skill } => x.skill !== undefined));
  const second = await ask(state, Object.fromEntries(finalists.map(({ facet, skill }, i) => [`f${i}`, {
    type: 'noul', instructions: `Aspect: ${FACETS[facet].need}. Is this skill directly useful for this aspect of this task, without contradicting it? Skill ${skill.name}: ${skill.description.slice(0, 600)}`,
  } satisfies Question])));
  const ranked = finalists.map((f, i) => ({ ...f, p: second[`f${i}`]?.noul ?? 0 })).filter(f => f.p >= FITS).sort((a, b) => b.p - a.p);
  const chosen = new Map<Facet, Skill>();
  for (const { facet, skill } of ranked) {
    if (!chosen.has(facet) && ![...chosen.values()].some(s => s.path === skill.path)) chosen.set(facet, skill);
  }
  return [...chosen.values()];
}

export interface InterpretInput { /** Pose une question à l'IA de l'utilisateur ; absent = analyse locale seulement. */ think?: (prompt: string) => Promise<string>;
  task: string; previous?: string; dirs: string[]; role?: Role; level?: Level }

export async function interpret(input: InterpretInput, catalog: Catalog, config: Config, ask: Ask | null = jevAvailable() ? askJev : null):
  Promise<Decision & { warning?: string }> {
  // « continue » ou « corrige ça » n'ont de sens qu'avec la demande précédente.
  const state = input.previous ? `Previous request: ${input.previous}\nCurrent request: ${input.task}` : input.task;
  const { facets, ...guess } = analyse(input.task);
  let decision: Decision = { ...guess, skills: [] }, wanted = facets, warning: string | undefined;
  if (ask) {
    try {
      const a = await ask(state, {
        role: { type: 'choice', instructions: 'Which kind of work is this task?', criteria: ROLES },
        level: { type: 'score', instructions: 'How difficult is this task for a coding assistant?', criteria: LEVELS },
        parallel: { type: 'noul', instructions: 'Does the current request contain at least two substantial, independent pieces of work that two people could do at the same time without editing the same files?' },
        several: { type: 'noul', instructions: 'Is the user telling the assistant to organise its own work with several agents or AIs, or to do the work in parallel? Answer no if parallelism is only a feature of the software to build. The text may contain many typos.' },
        ...Object.fromEntries(Object.entries(FACETS).map(([id, f]) =>
          [`need_${id}`, { type: 'noul', instructions: `Does carrying out this task clearly require ${f.need}?` } satisfies Question])),
      });
      const role = input.role ?? (a.role?.choice as Role);
      if (!(role in ROLES)) throw new Error('unexpected answer');
      const level = (1 + Math.min(2, Math.max(0, Math.round(a.level?.score ?? 1)))) as Level;
      const need = (id: Facet) => a[`need_${id}`]?.noul ?? 0;
      const needed = (Object.keys(FACETS) as Facet[]).filter(id => need(id) >= NEEDED).sort((x, y) => need(y) - need(x)).slice(0, MAX_SKILLS);
      // Une petite tâche n'a pas besoin de skill : en charger un la ralentirait.
      let skills: Skill[] = [];
      if (role !== 'quick') {
        try {
          await catalog.pending;
          skills = await pickSkills(state, needed, domains => catalog.list(input.dirs, domains), ask);
        } catch (e) { warning = t().skillsDown((e as Error).message); }
      }
      decision = { role, level, skills, parallel: (a.parallel?.noul ?? 0) >= SPLIT || (a.several?.noul ?? 0) >= SPLIT, source: 'jev' };
    } catch (e) {
      warning = t().jevDown((e as Error).message);
    }
  }
  if (decision.source !== 'jev') {
    // Une tâche simple reconnue sans ambiguïté ne mérite pas d'attendre une IA.
    if (input.think && !(decision.level === 1 && !input.previous)) {
      try {
        const thought = parseThought(await input.think(thinkPrompt(state, ROLES, LEVELS)));
        if (thought) { decision = { ...thought, skills: [], source: 'ai' }; wanted = thought.facets; }
      } catch (e) { warning = t().thinkDown((e as Error).message); }
    }
    if (decision.role !== 'quick' && decision.level > 1) {
      await catalog.pending.catch(() => {});
      decision.skills = matchSkills(wanted, catalog.list(input.dirs), input.task);
    }
  }
  if (input.role) decision.role = input.role;
  if (input.level) decision.level = input.level;
  const required = config.requiredSkills[decision.role] ?? [];
  if (required.length) {
    const all = catalog.list(input.dirs).filter(s => required.includes(s.name));
    decision.skills = [...all, ...decision.skills.filter(s => !required.includes(s.name))];
  }
  decision.skills = decision.skills.slice(0, Math.max(MAX_SKILLS, required.length));
  return { ...decision, ...(warning && { warning }) };
}

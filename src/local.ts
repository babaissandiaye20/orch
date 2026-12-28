/** Compréhension sans service extérieur : mots-clés français et anglais, et recherche de skills par BM25. */
import type { DOMAINS } from './catalog.js';
import type { Decision, Level, Role, Skill } from './types.js';

const word = (s: string) => new RegExp(`(?<![\\p{L}])(${s})(?![\\p{L}])`, 'iu');
/** Aspects possibles d'une demande, et les domaines du catalogue où chercher. */
export const FACETS = {
  style: { need: 'a visual style or art direction', domains: ['visual', 'frontend'], search: 'modern visual design style ui', words: word('style|design|look|moderne?|minimal\\p{L}*|glassmorphism|brutalis\\p{L}*|thème|theme|couleurs?|colou?rs?|maquette') },
  motion: { need: 'animation, transitions or scroll effects', domains: ['visual', 'frontend'], search: 'scroll animation motion gsap', words: word('anim\\p{L}*|transitions?|scroll|parallax\\p{L}*|motion|gsap') },
  '3d': { need: '3D scenes, WebGL or shaders', domains: ['visual', 'frontend'], search: 'three.js 3d webgl scene', words: word('3d|three\\.?js|webgl|webgpu|shaders?|r3f') },
  ui: { need: 'building interface components or pages in code', domains: ['frontend'], search: 'frontend web interface components', words: word('ui|pages?|landing|composants?|components?|formulaires?|forms?|interface|react|vue|angular|svelte|css|html|site|frontend|dashboard') },
  backend: { need: 'server code, an API or business rules', domains: ['backend'], search: 'backend api server development', words: word('api|endpoints?|backend|serveur|server|rest|graphql|nestjs|laravel|django|fastapi|spring|express|auth\\p{L}*|login|jwt|webhooks?') },
  data: { need: 'a database, SQL, data pipelines or machine learning', domains: ['data'], search: 'database schema sql design', words: word('sql|postgres\\p{L}*|mysql|mongo\\p{L}*|bases? de données|database|requêtes?|quer(?:y|ies)|schéma|schema|migrations?|etl|pandas') },
  ai: { need: 'building a feature that uses an LLM', domains: ['ai'], search: 'llm application rag agent prompt', words: word('llm|rag|prompts?|embeddings?|chatbot|mcp|langchain|openai|gpt') },
  architecture: { need: 'architecture or technology decisions', domains: ['architecture'], search: 'software architecture patterns decision', words: word('architecture|microservices?|hexagonale?|hexagonal|diagrammes?|diagrams?|monolithe?|ddd|cqrs') },
  debugging: { need: 'finding the cause of an existing bug', domains: ['quality'], search: 'debugging root cause systematic', words: word('bugs?|bogue|erreurs?|errors?|crash\\p{L}*|plante\\p{L}*|exceptions?|marche pas|broken|fails?|failing|debug\\p{L}*') },
  testing: { need: 'writing or fixing automated tests', domains: ['quality'], search: 'automated testing unit tests patterns', words: word('tests?|tdd|jest|pytest|junit|vitest|playwright|coverage|couverture') },
  review: { need: 'reviewing or cleaning up existing code', domains: ['quality'], search: 'code review refactoring clean code', words: word('revue|review|relis|relire|audit\\p{L}*|refactor\\p{L}*|nettoie\\p{L}*|clean ?up') },
  security: { need: 'a security check or protection', domains: ['security'], search: 'security vulnerability audit owasp', words: word('sécuri\\p{L}*|secur\\p{L}*|vulnérab\\p{L}*|vulnerab\\p{L}*|xss|csrf|owasp|injections?') },
  devops: { need: 'deployment, CI/CD, containers or cloud infrastructure', domains: ['devops'], search: 'docker kubernetes deployment ci cd', words: word('docker\\p{L}*|kubernetes|k8s|helm|ci/cd|ci|deploy\\p{L}*|déploi\\p{L}*|terraform|ansible|nginx|pipelines?') },
  mobile: { need: 'a mobile app, desktop app or game', domains: ['mobile'], search: 'mobile app development', words: word('mobile|android|ios|flutter|react native|expo|swift|kotlin|jeux?|game|unity') },
  marketing: { need: 'marketing, SEO or sales work', domains: ['marketing'], search: 'seo marketing content', words: word('seo|marketing|ads?|publicité|newsletter|campagnes?|campaigns?') },
  documents: { need: 'producing a document, slides, spreadsheet or PDF', domains: ['documents'], search: 'document slides spreadsheet pdf', words: word('pdf|slides?|powerpoint|excel|docx?|présentation|spreadsheet|tableur') },
  business: { need: 'product, finance, legal or strategy work', domains: ['business'], search: 'product strategy business', words: word('business|pricing|contrats?|contracts?|juridique|legal|finances?|stratégie|strategy|roadmap') },
  research: { need: 'searching the web or comparing sources', domains: ['research'], search: 'web research comparison', words: word('recherche\\p{L}*|research|compar\\p{L}*|veille|benchmark') },
  automation: { need: 'automating a third-party app', domains: ['automation'], search: 'workflow automation integration', words: word('zapier|n8n|automati[sz]\\p{L}*|slack|notion|trello|gmail') },
} satisfies Record<string, { need: string; domains: (keyof typeof DOMAINS)[]; search: string; words: RegExp }>;
export type Facet = keyof typeof FACETS;

const KEYWORDS: [Role, RegExp][] = [
  ['review', word('revue|review|relis|relire|audit\\p{L}*|vérifie\\p{L}*|check')],
  ['quick', word('renomme\\p{L}*|rename|typo|faute|readme|commit|bump')],
  ['architecture', word('architecture|microservices?|hexagonale?|hexagonal|diagrammes?|diagrams?')],
  ['design', word('ui|design|landing|hero|css|anim\\p{L}*|maquette|mockup|couleurs?|colou?rs?|portfolio|3d')],
  ['research', word('recherche\\p{L}*|research|compare\\p{L}*|comparatif|veille|marché|benchmark')],
];
const HARD = word('concurren\\p{L}*|race|deadlock|sécurité|security|intermittent\\p{L}*|parfois|sometimes|migrat\\p{L}*|refactor\\p{L}*|distribu\\p{L}*|paiements?|payments?|chiffrement|encryption|from scratch');

/** « continue », « retest claude est dispo », « voila contiue » : aucun sujet propre, il est dans les demandes d'avant. */
export function isFollowUp(task: string): boolean {
  const go = /^(cont[iu]\p{L}*|repren\p{L}*|re-?test\p{L}*|r[eé]?-?essa\p{L}*|retry|resume|encore|again|suite)$/iu;
  const filler = /^(voil[aà]|ok|oui|yes|stp|svp|please|maintenant|now|la|le|ce|it|the|on|go|bon|est|is|and|et|car|dispo\p{L}*|disp\p{L}*|available|back|revenue?|travail|work|claude|kiro|opencode|agy|antigravity|tu|peux?|vas|y)$/iu;
  const words = task.split(/[^\p{L}-]+/u).filter(Boolean);
  return words.some(w => go.test(w)) && words.every(w => go.test(w) || filler.test(w));
}

/** Demande explicite de travailler à plusieurs, fautes de frappe comprises. */
const SEVERAL = /\bparall?[eèé]?l+\p{L}*|en m[eê]me temps|at the same time|(plusieurs|several|multiple|deux|two) (ia|ai|agent)s?/iu;

export function analyse(task: string): Omit<Decision, 'skills'> & { facets: Partial<Record<Facet, string>> } {
  const role = KEYWORDS.find(([, rx]) => rx.test(task))?.[0] ?? 'logic';
  const level: Level = role === 'quick' ? (task.length > 400 ? 2 : 1) : role === 'architecture' || HARD.test(task) ? 3 : 2;
  const facets = Object.fromEntries((Object.keys(FACETS) as Facet[]).filter(id => FACETS[id].words.test(task)).slice(0, 5).map(id => [id, FACETS[id].search]));
  // Liste numérotée : plusieurs travaux, peut-être indépendants ; le découpage le vérifiera.
  const parallel = SEVERAL.test(task) || role !== 'quick' && (task.match(/(?:^|\s)\d+[.)]\s/g)?.length ?? 0) >= 2;
  return { role, level, facets, parallel, source: 'local' };
}

const STOP = new Set('the and for with this that from when use using used user users skill skills your you are any all into des les une pour avec dans sur est'.split(' '));
/** « Three.js » → threejs, three, js : les trois écritures existent dans les skills. */
const tokens = (text: string): string[] => text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').split(/[^\p{L}\p{N}.+#]+/u)
  .flatMap(w => { const parts = w.split('.').filter(Boolean); return parts.length > 1 ? [...parts, parts.join('')] : parts; })
  .map(w => w.length > 3 ? w.replace(/s$/, '') : w).filter(w => w.length > 1 && !STOP.has(w));

/** Index BM25 : un mot rare pèse plus qu'un mot courant ; le nom du skill compte triple. */
export function searcher(skills: Skill[]) {
  const docs = skills.map(skill => {
    const name = tokens(skill.name), words = [...name, ...name, ...name, ...tokens(skill.description.slice(0, 600))], count = new Map<string, number>();
    for (const w of words) count.set(w, (count.get(w) ?? 0) + 1);
    return { skill, name: new Set(name), count, length: words.length };
  });
  const average = docs.reduce((n, d) => n + d.length, 0) / (docs.length || 1), frequency = new Map<string, number>();
  for (const d of docs) for (const w of d.count.keys()) frequency.set(w, (frequency.get(w) ?? 0) + 1);
  const idf = (term: string) => { const df = frequency.get(term) ?? 0; return Math.log(1 + (docs.length - df + 0.5) / (df + 0.5)); };
  return {
    /** Skills qui couvrent au moins la moitié du sujet (en poids de mots), du plus proche au moins proche. */
    search(query: string): { skill: Skill; name: Set<string>; score: number; covered: number }[] {
      const terms = [...new Set(tokens(query))].filter(w => frequency.has(w)), total = terms.reduce((n, w) => n + idf(w), 0);
      return docs.map(({ skill, name, count, length }) => {
        let score = 0, covered = 0;
        for (const term of terms) {
          const tf = count.get(term);
          if (!tf) continue;
          covered += idf(term) / total;
          score += idf(term) * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * length / average));
        }
        return { skill, name, score, covered };
      }).filter(r => r.score > 0).sort((x, y) => y.score - x.score);
    },
    /** Technos citées (« NestJS ») : mots assez rares qui figurent dans le nom d'un skill. */
    technologies(task: string): string[] {
      return [...new Set(tokens(task))].filter(w => w.length > 2 && (frequency.get(w) ?? 99) <= Math.max(2, docs.length * 0.03) && docs.some(d => d.name.has(w)));
    },
  };
}

/** Un skill par techno citée (deux au plus), puis un par aspect, comme avec Jev. */
export function matchSkills(facets: Partial<Record<Facet, string>>, skills: Skill[], task = ''): Skill[] {
  const queries = Object.values(facets), { search, technologies } = searcher(skills), chosen: Skill[] = [];
  if (!queries.length) return [];
  const add = (skill?: Skill) => { if (skill && !chosen.includes(skill)) chosen.push(skill); };
  for (const tech of technologies(task).slice(0, 2)) {
    // Le skill doit aussi toucher un des aspects : « text » ou « add » ne sont pas des technos.
    const related = new Set(queries.flatMap(q => search(q).filter(r => r.covered >= 0.25).map(r => r.skill)));
    add(search(`${tech} ${queries.join(' ')}`).find(r => r.name.has(tech) && related.has(r.skill))?.skill);
  }
  for (const query of queries) add(search(query).find(r => r.covered >= 0.5 && !chosen.includes(r.skill))?.skill);
  return chosen;
}

/** Question posée à l'IA de l'utilisateur quand Jev n'est pas là. */
export const thinkPrompt = (state: string, roles: Record<string, string>, levels: string[]) => `Classify the request below for a coding orchestrator. Do not do the work and use no tools. Answer only with one JSON object:
{"role": "...", "level": 1, "parallel": false, "facets": {"...": "3 to 6 English search keywords"}}

role, one of:
${Object.entries(roles).map(([id, text]) => `- ${id}: ${text}`).join('\n')}
level:
${levels.map((text, i) => `- ${i + 1}: ${text}`).join('\n')}
parallel: true only if it contains at least two substantial, independent pieces of work that never touch the same files, or if the user asks for several agents or for the work to be done in parallel.
facets: only what the work clearly requires, 0 to 4, among:
${Object.entries(FACETS).map(([id, f]) => `- ${id}: ${f.need}`).join('\n')}

Request:
${state.slice(0, 6000)}`;

export function parseThought(output: string): (Pick<Decision, 'role' | 'level' | 'parallel'> & { facets: Partial<Record<Facet, string>> }) | null {
  try {
    const d = JSON.parse(/\{[\s\S]*\}/.exec(output)?.[0] ?? '');
    const roles = ['architecture', 'logic', 'design', 'quick', 'review', 'research'];
    if (!roles.includes(d.role) || ![1, 2, 3].includes(d.level)) return null;
    const facets = Object.fromEntries(Object.entries(d.facets ?? {}).filter(([id, q]) => id in FACETS && typeof q === 'string').slice(0, 4).map(([id, q]) => [id, String(q).slice(0, 120)]));
    return { role: d.role, level: d.level, parallel: d.parallel === true, facets };
  } catch { return null; }
}

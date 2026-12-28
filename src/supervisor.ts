/** Superviseur : critères écrits avant le travail, puis contrôle du résultat par une autre IA. */
export interface Verdict { ok: boolean; problems: string[] }

export const criteriaPrompt = (task: string) => `Before the work starts, write the criteria that will tell whether it really succeeded.
Look at the project if needed, without changing anything. 3 to 7 criteria, concrete, checkable by reading the code, faithful to the request and adding nothing to it.
Answer only with a JSON array of sentences, in the language of the request.

Request:
${task}`;

export function parseCriteria(output: string): string[] {
  try {
    const list: unknown = JSON.parse(/\[[\s\S]*\]/.exec(output)?.[0] ?? '');
    return Array.isArray(list) ? list.filter(x => typeof x === 'string').slice(0, 7) : [];
  } catch { return []; }
}

export const verifyPrompt = (task: string, criteria: string[], report: string, diff: string, later: string[] = [], photo?: string) => `You are the supervisor: you check the work of another AI. Read-only, no shell commands; open the files you need.
Its report is not evidence: judge the code.

Request:
${task}
${criteria.length ? `\nCriteria set before the work:\n${criteria.map(c => `- ${c}`).join('\n')}\n` : '\nFirst work out from the request what must be true, then look at the result.\n'}
${later.length ? `Planned for the next round, so NOT a problem if missing now:\n${later.map(l => `- ${l}`).join('\n')}\n` : ''}${photo ? `Screenshot of the page after the changes: ${photo}\nOpen it if you can read images, and judge what the user would see.\n` : ''}Also check that nothing is faked:
- hard-coded values or special cases written to make a test pass;
- invented data, figures or API answers presented as real;
- tests removed, disabled or weakened; hidden errors;
- work announced in the report but missing from the code.

Report of the agent:
${report.slice(0, 6000)}

Changes:
${diff || '(no diff available: read the files mentioned)'}

Report only real problems, not style preferences, in the language of the request. End with a single JSON line:
{"ok": true, "problems": []}  or  {"ok": false, "problems": ["file:line — problem"]}`;

/** null si le superviseur n'a pas donné de verdict lisible : on le dit, on ne suppose pas que c'est bon. */
export function parseVerdict(output: string): Verdict | null {
  for (const match of [...output.matchAll(/\{[^{}]*"ok"[^{}]*\}/g)].reverse()) {
    try {
      const v = JSON.parse(match[0]);
      if (typeof v.ok !== 'boolean') continue;
      const problems = Array.isArray(v.problems) ? v.problems.map(String) : [];
      return { ok: v.ok && !problems.length, problems };
    } catch { /* essaie le précédent */ }
  }
  return null;
}

export const fixPrompt = (task: string, problems: string[]) => `A supervisor checked the work done for the request below and reports these problems.
Check each one in the code and fix the real cause (never the test or the display to hide it). If a point is wrong, say why.

Problems:
${problems.map(p => `- ${p}`).join('\n')}

Original request:
${task}`;

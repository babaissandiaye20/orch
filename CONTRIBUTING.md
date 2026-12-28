# Contributing

Thanks for helping. orch is small on purpose: read `src/scheduler.ts` (how a task picks a CLI and a model) and `src/session.ts` (how agents run) first.

## Setup

```sh
git clone https://github.com/babaissandiaye20/orch && cd orch
npm install
npm test        # builds with tsc, then runs node --test
```

Node.js 22.13 or later. The tests never call a real AI.

## Where help is welcome

- **Model rating** (`src/providers.ts`, `estimate`): better power and task-fit estimates per model, ideally learned from real results (`journal.success`).
- **New CLIs**: a CLI is a "sheet" in `src/clis.ts` (`SHEETS`), or `~/.config/orch/clis.json` for your own.
- **Skill install** (`/skills add`, `SKILL_AGENTS` in `src/panels.ts`): names used by `npx skills -a`.
- macOS and Windows: orch is tested on Linux only so far.

## Rules

- One pull request per change, with a test.
- Never commit keys or tokens. Keys live in the user's environment or `~/.config/orch/keys.json`, never in the repository.

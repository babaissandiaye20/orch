# How orch works

The details behind the [README](../README.md).

## Understanding your task

`orch` needs to know the type of work, its difficulty and which skills would help. It uses the first of these that you have:

1. **Jev**, if you add a TypeSafe key in `/settings`: the most precise choice of skills. Optional.
2. **Your own cheapest AI**: one short question. Skills are then found by a search on your computer.
3. **Local analysis**, without any AI: instant, but less precise. Used if the AI does not answer, for simple tasks, or if you choose it in `/settings`.

One CLI is enough. With a single CLI, the check is done by another of its models, or in a fresh session, and `orch` tells you so.

## How a task is placed

The scheduler follows the ideas of [kube-scheduler](https://kubernetes.io/docs/concepts/scheduling-eviction/kube-scheduler/). It does not need Kubernetes.

| Kubernetes | orch |
|---|---|
| Node | a CLI with a model |
| Pod | a task: type, difficulty, skills |
| Filter | installed, not paused, able to do this type of task |
| Score | difficulty 40, relevance 30, past success 30, rotation 40, load 25, skills 15, price 10, exploration 6 |
| Taint with an expiry | pause after a used-up quota, a refused key or an unknown model |
| Readiness probe | a real question sent to the model |
| Node heartbeat | every 5 minutes: sign-in and model list, without tokens; a paused AI gets a real question and returns as soon as it answers |
| `nodeName` | `/model`: your choice is never overridden |

Each model is rated on its own: its power (1 to 3) is estimated from its models.dev card and its name, so a small or "flash" model is never treated as a frontier one, even when it sits in the "hard" slot of a CLI. Relevance is the CLI's rank for the task type, scaled by that power.

Rotation shares the work, but only between models close enough to the best one: 60 % of its competence for an easy task (free OpenCode models, agy… all take turns), 80 % for a medium one, 95 % for a hard one. A weaker model never jumps ahead of a stronger one on a hard task.

orch learns from every run. Each run keeps its difficulty, skills, duration and tokens, then the verdicts that come later: review passed or not, automatic check passed or not, change accepted or refused by you. A run counts as a success only if none of them said no. A model with no runs starts at 70 %, and a model with few runs stays close to that and gets a small exploration bonus, so it can prove itself. Skills learn too: once a skill has 3 runs with a model, its real success with that model replaces the guess.

## Starting ratings for models

Every night, a GitHub workflow (`.github/workflows/scores.yml`) rebuilds `data/scores.json` from the [Arena leaderboard dataset](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset) (CC BY 4.0). `data/aliases.json` maps orch's model names to Arena's. orch downloads the file at start when its copy is older than 24 hours, and `/status` shows its age.

Each task type draws on several Arena tables, weighted:

| Task type | Tables (weight) |
|---|---|
| code and logic | Agent Arena task outcome on code (3), agent capability on code (2), text coding (2), bash reliability (1), tool hallucination (1), tool efficiency on code (1) |
| architecture | text hard prompts (2), text expert (2), agent capability on work (1), agent task outcome on work (1) |
| design | Code Arena webdev (3), webdev React (1), agent task outcome on code (1) |
| review | text coding (2), text hard prompts (1), agent steerability (1), tool hallucination (1) |
| research | search (3), text expert (1), agent task outcome on work (1) |
| small tasks | tool efficiency on code (2), text overall (1), agent task outcome on chat (1) |

Agent Arena tables come from real coding-agent sessions, which is the work orch's agents do. Text and search use Arena's style-controlled tables, so long, heavily formatted answers don't earn extra points.

Each table score is cautious. orch takes the unfavourable end of the 95% confidence interval instead of the mean, so a model with few votes ranks below an equally rated model with many. Scores run from 0 at the 10th percentile to 1 for the best model. When a name covers several settings (Low, High, Max), the plain name gets their median, because the default setting is rarely Max. orch then averages the tables that know the model, plus a neutral 0.5 counted as one table, so a model measured by one or two tables stays near the middle. The file also keeps Agent Arena's median output tokens and cost per task, which orch uses to compare token efficiency until you have runs of your own.

Models Arena does not rank (internal names, some free models) are rated from their name. Your own runs always come first.

## Testing models no benchmark rates

```sh
orch bench                                          # every model you use that has no public rating
orch bench opencode:opencode/iceman-free kiro-cli:glm-5   # the ones you pick
```

`orch bench` gives each model five small tasks whose result a program checks, with no AI as judge: write a function that passes its tests, fix a bug, find the faulty line, edit a JSON file, build a form page. Results go into your journal like real runs, so orch uses them right away to choose models. The tasks hold none of your data, so you can run them on free models.

Two of the tasks run code the model wrote. orch runs that code only inside a sandbox with no network, no access to your files and none of your environment variables: bubblewrap, or docker with the `node:22-alpine` image (`docker pull node:22-alpine`). Without one, those two tasks are skipped. orch also rewrites the check files before checking, so a model can't pass by editing its own test. A run that stops on a CLI error (quota, unknown model name) isn't recorded, because it says nothing about the model.

## How skills are rated

A skill is text an AI will follow, so orch checks it before offering it, then measures whether it helps.

**Safety check.** When orch reads a skill (SKILL.md, its scripts and references), it looks for hidden Unicode text (tag characters, reading-direction overrides), phrases that tell the AI to drop its instructions or hide things from you, decoded code piped to a shell, commands that erase your home folder, and uploads of your private files (`~/.ssh`, `~/.aws/credentials`, orch's keys). A blocked skill is never offered to an AI. A trap phrase fully inside quotes, as security skills quote what to watch for, puts the skill on hold instead: it is not loaded until you run `orch skills allow <name>`, and any change to its folder puts it back on hold. A command stays blocked even when it is presented as an example. Warnings such as `curl … | sh` in install steps are listed in `orch doctor`. On 1,766 real skills, the check blocked none of them by mistake.

**Measured gain.** For each type of task, orch compares the same model with and without the skill: success rate with it, minus success rate without it. Comparing per model keeps a skill from looking good only because it was used with the best model. The token cost comes off: doubling the tokens for the same result costs 10 points. Once the comparison covers at least 6 runs, a skill that loses more than 5 points is no longer loaded, and orch says so. Skills you assign to a `/team` member are always loaded.

**Controlled test.** `orch bench --skill <name> [cli:model]` runs each task twice on the same model, without and then with the skill, so the skill is the only thing that changes. Results go into your journal, so the rule above uses them right away.

## How shared results reach the ratings

`orch share <url>` is optional and sends numbers and names of models and skills, never your prompts or files. Shared results never feed the published ratings directly. They wait on the stats server, which only releases a result (`GET /v1/vetted`) once at least 3 installs have measured it 3 times each. Every install gets one vote and the median wins, so one sender can't move a rating by sending more runs. Install ids can be forged, so a person has the last word: the nightly robot opens a pull request on `data/shared.json`, and the ratings only read the merged file. Anyone can host the server.

## Sharing your statistics

```sh
orch export > runs.json
```

The file holds numbers, task types, model and skill names only: no task text, no file names, no paths, no project names. Send it to the maintainers to help tune the scores (see issue #4).

To test the shared pipeline on your machine:

```sh
orch stats-server              # http://127.0.0.1:7878, data in ~/.config/orch/stats-server.db
orch share http://127.0.0.1:7878
curl http://127.0.0.1:7878/v1/report
```

`POST /v1/runs` keeps only runs of the exact expected shape and ignores those already received. `GET /v1/report` gives, per model, task type and difficulty: runs, quality (real success rate), `sure` (the Wilson lower bound at 90 %, low when runs are few), median duration and tokens; and per model and skill, the success with and without that skill (`lift`). The server listens on 127.0.0.1 only, unless `ORCH_STATS_HOST` says otherwise.

`/why` shows the scores without running anything. `/status` shows the nodes, `/check` asks each of their models a real question.

## The protected copy

Agents work in a **protected copy** of your folder, with or without git. `orch` compiles it, another AI reviews it, then you see the changes file by file and accept, refuse, or ask for a correction. You can run the tests from that screen. Refused or interrupted work is kept as a patch.

| Mode (Shift+Tab) | |
|---|---|
| ask (default) | you approve the changes |
| accept | changes are applied without asking |
| plan | an agent proposes a plan and changes nothing |
| auto (`/mode` only) | any command is allowed, changes are applied without asking |

Press **Tab** to see the agents while they work: ←→ to switch, `d` for what each one has changed.

When a Claude Code or Kiro agent wants to run a command that is not already allowed, `orch` shows you the exact command: yes, always in this session, no, or no with an instruction. The agent waits, then continues. Antigravity refuses such commands by itself. OpenCode runs its commands without asking in the auto mode only.

The copy is not a sandbox: a command run by an agent can still reach the rest of your computer. `orch` warns you if the project itself changed during the work. 

No git in the folder? Nothing to do: `orch` keeps its own copy in `~/.config/orch/shadow` and creates no `.git` in your folder. `.env` files, `node_modules` and what your `.gitignore` lists are left out. Run `git init` whenever you like: `orch` then uses your repository. Your home folder, very big folders (over 20,000 files or 500 MB) and folders holding several projects cannot be copied: there the agents work in the folder itself, each on its own files, and nothing protects your files from a bad change. Prefer working inside a project. `/forget` also deletes these copies.

## What else it does

- **Skills**: one catalog for all CLIs, Claude Code plugins included, updated when you add a skill. One skill per aspect of the task.
- **Several agents**: from medium difficulty, a planner decides whether independent parts can run at the same time. Each runs in its own git worktree, then the changes are merged; parts that touch the same files go to the same agent. On a conflict nothing is overwritten: the patch is kept and its path shown.
- **Supervisor**: for medium and hard tasks that can write, another CLI (when you have one) looks for gaps and faked results (hard-coded values, invented data, weakened tests) and can ask for a fix. It reads the code; the compilation is run by `orch` itself.
- **Goes to the end**: after you accept a round, `orch` starts the next one with what remains of your request, and shares it between several agents when it can. It stops when you refuse, when nothing changes any more, or after 8 rounds.
- **Uses all your AIs**: the one that worked the most in the last 24 hours gives its place to the others; hard tasks still go to the strongest. Free OpenCode models are discovered and replace each other.
- **You see everything**: files added (+), changed (~) or deleted (−) while the agent works, tokens or credits per agent, totals in `/usage`.
- **Survives failures**: a network error is retried (3 tries, growing delays); without internet it waits up to 15 minutes and resumes; an agent that stays silent is stopped and replaced; the number of simultaneous agents follows the free memory.
- **Memory per project**: each agent gets the history of what the others did.
- **Sessions**: `/history` lists the conversations of the current folder, git or not, in every CLI; *Other folders* opens the rest, folder by folder. Read one, continue it in its own CLI, or give it to `orch` as context. Session files are only read, never changed.
- **Languages**: English and French, in `/settings`.

## Start a project with a team

`/team your idea` (or `orch team "your idea"`) has roles write short documents in `docs/team`, before any code:

1. the **analyst** writes the needs and their acceptance criteria → you approve or correct;
2. the **database designer** and the **UI/UX designer** work at the same time from the approved needs;
3. another agent reads all the documents once. If two of them contradict each other, only the roles concerned answer and correct theirs: at most 3 questions, a single round → you approve;
4. the development starts from the approved documents, with the usual checks.

- Correct a document by hand, then `/team`: only what depends on it is written again.
- Each role is a file in `~/.config/orch/team`: edit it, delete it, or add yours (`title`, `writes`, `after`, `role`, `skills`, then the instructions). Skills are chosen for each role as for any task; those you name are always used.
- For a small task, do not use a team: one agent is faster and cheaper.

## Add your own tools

- **AIs.** orch proposes any known CLI it finds at startup (Codex, Gemini, Qwen, Kimi, MiMo, Cursor, Pi, Goose). `/clis` adds or removes one. For another CLI, describe it in `~/.config/orch/clis.json`: `{ "mine": { "args": ["run"], "readonly": ["--plan"], "model": ["-m", "{model}"] } }`.
- **MCP servers.** Put them in `~/.config/orch/mcp.json` (same format as Claude Code, `${VARIABLE}` allowed): Claude, OpenCode and Kiro receive them when they start. `/mcp` opens each server, says why it fails, and shares those of Claude Code. Antigravity keeps its own list (`agy mcp add`). Kiro receives them only in the modes where it can ask you; OpenCode uses their tools without asking. A project's `.mcp.json` is not passed on by orch.
- **Hooks.** `~/.config/orch/hooks.json` runs your commands at `start`, `beforeApproval`, `waiting`, `applied` and `done`: `{ "beforeApproval": ["npm run lint"] }`. A failing `beforeApproval` is sent back to the agent.
- **Pages.** When a web page changes, orch opens it in headless Chrome or Chromium, sends its errors back to the agent and keeps a screenshot in `~/.config/orch/captures`.

## Keep it healthy

- `/doctor` (or `orch doctor`): computer, AIs, MCP servers, skills and settings, checked without tokens, with what to do for each problem.
- `/update`: new versions are looked up once a day and proposed; each CLI installs its own.
- `/reload`: reads skills and CLIs again. Hooks and MCP servers are read at each use.

## Start a project with a team

`/team your idea` (or `orch team "your idea"`) has roles write short documents in `docs/team`, before any code:

1. the **analyst** writes the needs and their acceptance criteria → you approve or correct;
2. the **database designer** and the **UI/UX designer** work at the same time from the approved needs;
3. another agent reads all the documents once. If two of them contradict each other, only the roles concerned answer and correct theirs: at most 3 questions, a single round → you approve;
4. the development starts from the approved documents, with the usual checks.

- Correct a document by hand, then `/team`: only what depends on it is written again.
- Each role is a file in `~/.config/orch/team`: edit it, delete it, or add yours (`title`, `writes`, `after`, `role`, `skills`, then the instructions). Skills are chosen for each role as for any task; those you name are always used.
- For a small task, do not use a team: one agent is faster and cheaper.

## Add your own tools

- **AIs.** orch proposes any known CLI it finds at startup (Codex, Gemini, Qwen, Kimi, MiMo, Cursor, Pi, Goose). `/clis` adds or removes one. For another CLI, describe it in `~/.config/orch/clis.json`: `{ "mine": { "args": ["run"], "readonly": ["--plan"], "model": ["-m", "{model}"] } }`.
- **MCP servers.** Put them in `~/.config/orch/mcp.json` (same format as Claude Code, `${VARIABLE}` allowed): Claude, OpenCode and Kiro receive them when they start. `/mcp` opens each server, says why it fails, and shares those of Claude Code. Antigravity keeps its own list (`agy mcp add`). Kiro receives them only in the modes where it can ask you; OpenCode uses their tools without asking. A project's `.mcp.json` is not passed on by orch.
- **Hooks.** `~/.config/orch/hooks.json` runs your commands at `start`, `beforeApproval`, `waiting`, `applied` and `done`: `{ "beforeApproval": ["npm run lint"] }`. A failing `beforeApproval` is sent back to the agent.
- **Pages.** When a web page changes, orch opens it in headless Chrome or Chromium, sends its errors back to the agent and keeps a screenshot in `~/.config/orch/captures`.

## Keep it healthy

- `/doctor` (or `orch doctor`): computer, AIs, MCP servers, skills and settings, checked without tokens, with what to do for each problem.
- `/update`: new versions are looked up once a day and proposed; each CLI installs its own.
- `/reload`: reads skills and CLIs again. Hooks and MCP servers are read at each use.

## Privacy and security

- With a TypeSafe key, your requests and the descriptions of your skills are sent to TypeSafe. The CLIs send your requests to their own providers, as usual.
- Keys pasted in `orch` are stored in plain text in `~/.config/orch/keys.json`, readable only by your user, and passed to OpenCode through the environment. OpenCode and the commands it runs can read them.
- The history is stored in plain text in `~/.config/orch`. `/forget` deletes it for the current project.
- The protected copy shares `node_modules` with your project, to build and test without reinstalling: a package that an agent installs or removes there also changes in your project. The copy guards your files; it is not a sandbox against a hostile program.
- `orch` runs the official programs unmodified and does not read how they sign in. To list or share MCP servers, it does read those of Claude Code in `~/.claude.json`, keys included; a server you share is passed with its keys to OpenCode and Kiro.
- Claude Code agents can also run the usual build and test commands (`npm test`, `go test`…). The `auto` mode allows any command. OpenCode gets `--auto` only in the auto mode.

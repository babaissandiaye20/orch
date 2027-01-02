# orch

orch runs your coding AIs from one terminal. You describe a task, orch picks an AI and a model for it, runs one or more agents, gets a second AI to check the result, and shows you the changes before they reach your project.

It works with Claude Code, OpenCode, Kiro, Antigravity and Codex, and with any provider you add to OpenCode (OpenRouter, Groq, Mistral…). orch drives the official CLIs, so you keep your own accounts.

> Early version, used daily on Linux. Windows and macOS are new: the automated tests pass on both, but few people have used it there yet. Report problems in [#6](https://github.com/babaissandiaye20/orch/issues/6).

## Quick start

You need Node.js 22.13 or later (`node -v`), git, and at least one AI CLI you're signed in to (see below).

```sh
npm install -g https://github.com/babaissandiaye20/orch/releases/latest/download/orch.tgz
cd my-project
orch
```

The first time, orch asks for your language (English, French, German or Chinese; Enter keeps English) and lists the AI CLIs installed on your computer. Tick the ones you want with Space and confirm with Enter. Then type what you want, for example:

```
add a contact form with validation and its tests
```

orch tells you when a new version is out. Type `/update` to install it, or run the install command again. Your results and settings are kept.

On Windows, use PowerShell with Node.js and [Git for Windows](https://git-scm.com/download/win) installed; the install command is the same. `orch bench` needs Docker there.

To build from source: `git clone https://github.com/babaissandiaye20/orch && cd orch && npm install && npm run build && npm install -g .`

## Install an AI CLI

Install at least one and sign in to it once. You can add more later with `/clis` inside orch.

| AI | Install (Linux / macOS) | Sign in | Note |
|---|---|---|---|
| OpenCode | `curl -fsSL https://opencode.ai/v2/install \| bash` | `opencode auth login` | has free models, easiest to start with |
| Kiro CLI | `curl -fsSL https://cli.kiro.dev/install \| bash` | `kiro-cli login` | free tier with a Kiro account |
| Claude Code | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login` | Claude subscription or API key |
| Antigravity | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy` | Google account |
| Codex | `npm install -g @openai/codex` | `codex login` | ChatGPT plan or OpenAI credit |

On Windows: `irm https://claude.ai/install.ps1 | iex` for Claude Code, `npm install -g @opencode/cli` for OpenCode.

Make sure the CLI works on its own before starting orch, for example with `opencode run "say OK"`. Your accounts and keys stay in each CLI; orch never sees them.

> Free models (OpenCode's `*-free` ones) may keep what you send them. For confidential code, type `/private` in orch and it won't use free models in that project.

## What happens when you ask something

1. orch works out the kind of task (code, design, review, research…), how hard it is on a scale of 1 to 3, and which skills apply.
2. It picks an AI and a model: a strong one for hard work, a small fast one for easy work. It also spreads tasks across your AIs so no single quota runs out first. The ratings come from public benchmarks refreshed every night, adjusted by how each model does on your own tasks, including how many tokens it spends.
3. When parts of the task don't depend on each other, it gives each one to a separate agent and runs them at the same time.
4. A second AI builds and tests the result, and sends it back for a fix if something breaks.
5. You review the changes file by file, then accept them, refuse them, or ask for a correction.

If an AI runs out of quota or fails, orch moves on to the next one.

## Everyday commands

| Command | What it does |
|---|---|
| `/btw <question>` | ask a side question while agents work, without stopping them |
| `/model` | choose an AI and model yourself, or go back to automatic |
| `/mode` (Shift+Tab) | set how often orch asks before changing things (see below) |
| `/private` | mark the project confidential so free models aren't used |
| `/agents` (Tab) | see what each agent is doing and has changed |
| `/status` | which AIs are ready or paused, and how fresh the ratings are |
| `/clis` | add or remove an AI |
| `/skills` | search skills; `/skills add owner/repo` installs one |
| `/team <idea>` | write the requirements, data and screens with you before coding |
| `/history` | past sessions of every CLI for this folder |
| `/doctor` | check that everything works, with what to fix |
| `/settings` | language and preferences |
| `/help` | all commands |

## Modes

| Mode | orch asks you… |
|---|---|
| ask (default) | to approve every change before it reaches your project |
| accept | nothing for file changes; still asks before running commands |
| plan | nothing, because agents only propose a plan and change no files |
| auto (`/mode` only) | nothing at all, and any command is allowed |

When an agent asks for a permission, the last choice, "Yes to everything from now on", switches to auto mode right away.

## PDFs and browser

Name a file in your request (`follow "~/Downloads/spec.pdf"`) and every AI can read it. orch extracts the text of PDFs itself, with `pdftotext` (included in Git for Windows, package `poppler-utils` on Ubuntu, `poppler` on macOS). A scanned PDF has no text: only an AI that opens PDFs itself, like Claude, can read it.

To let Claude, OpenCode and Kiro open pages, click and fill in forms, type `/mcp` and choose "Give the AIs a real browser". It needs Chrome, and uses an empty profile without your passwords.

Before an agent runs a command, orch shows you the exact command. You can answer yes, always (for this session only), or no.

## Privacy

- Your code goes to the AI providers you use, just as it would if you ran each CLI yourself.
- Free models, such as OpenCode's, may keep your prompts to train on. In client or confidential projects, type `/private`. orch will then use only models with a known price and refuse a free one even if you pick it yourself. Models that run on your own machine through Ollama, LM Studio or llama.cpp stay allowed, because nothing leaves it. Ollama's `cloud` models don't count as local.
- orch stores its history and settings as plain text in `~/.config/orch`. `/forget` deletes the current project's history.
- `orch export` writes out anonymous statistics (task types, model names, results, token counts) that you can share to improve the ratings. It leaves out your prompts, files and paths.

## Safety

Agents work in a copy of your project, so nothing changes until you accept. The copy doesn't isolate commands, though. A command an agent runs can still reach the rest of your computer, so read each one before you allow it. In your home folder, or a folder too big to copy, agents edit the files directly, so start orch from inside a project.

## Learn more

- [How orch works](docs/how-it-works.md) covers scheduling, ratings, the protected copy, teams, MCP servers and hooks.
- [Contributing](CONTRIBUTING.md) explains setup and tests, and where help is welcome.

Independent project, not affiliated with Anthropic, OpenAI, AWS, Google or OpenCode.

## Credits

orch borrows from other open-source projects:

- [T3 Code](https://github.com/pingdotgg/t3code) (MIT): the code that strips API keys and tokens from errors and history. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- [OpenBot](https://github.com/CopilotKit/OpenBot) (MIT): ideas for the audit trail and deny-by-default rules.
- [Arena leaderboard dataset](https://huggingface.co/datasets/lmarena-ai/leaderboard-dataset) (CC BY 4.0): the leaderboards behind model scores.

orch is not affiliated with any of these projects.

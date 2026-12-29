# orch

**One terminal for all your coding AIs.** You describe a task; orch picks the right AI and model, runs one or several agents, has another AI check the work, and shows you the changes before your project is touched.

Works with **Claude Code, OpenCode, Kiro, Antigravity and Codex**, plus any provider you add through OpenCode (OpenRouter, Groq, Mistral…). You keep your own accounts: orch only drives the official CLIs.

> Status: early version, tested on **Linux**. macOS and Windows are not supported yet ([#6](https://github.com/babaissandiaye20/orch/issues/6)).

## Quick start

You need **Node.js 22.13+** (`node -v`), **git**, and **at least one AI CLI signed in** (see below).

```sh
npm install -g github:babaissandiaye20/orch
cd my-project
orch
```

At the first start, orch lists the AI CLIs **installed on your computer** and lets you tick the ones to use (Space to tick, Enter to confirm). Then type what you want, for example:

```
add a contact form with validation and its tests
```

From the sources: `git clone https://github.com/babaissandiaye20/orch && cd orch && npm install && npm run build && npm install -g .`

## Install an AI CLI

Install one or more, sign in once, then run `orch` (or `/clis` inside orch to add one later).

| AI | Install (Linux / macOS) | Sign in | Note |
|---|---|---|---|
| **OpenCode** | `curl -fsSL https://opencode.ai/v2/install \| bash` | `opencode auth login` | free models included, good to start |
| **Kiro CLI** | `curl -fsSL https://cli.kiro.dev/install \| bash` | `kiro-cli login` | free tier with a Kiro account |
| **Claude Code** | `curl -fsSL https://claude.ai/install.sh \| bash` | `claude auth login` | Claude subscription or API key |
| **Antigravity** | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | `agy` | Google account |
| **Codex** | `npm install -g @openai/codex` | `codex login` | ChatGPT plan or OpenAI credit |

Check that it works on its own first, for example `opencode run "say OK"`. orch only drives these official CLIs: your accounts and keys stay with them.

> Free models (OpenCode `*-free`) may keep what you send them. For confidential code, type `/private` in orch: it then refuses free models for that project.

## What happens when you ask something

1. **orch understands the task**: its type (code, design, review, research…), its difficulty (1 to 3) and the skills that help.
2. **It picks the AI and the model**: a strong model for hard work, a small fast one for easy work, and it shares the load so that all your AIs are used. Ratings come from public benchmarks, updated every night, then from your own results.
3. **It splits the work when it can**: independent parts run at the same time, one agent each.
4. **Another AI checks the result**, builds and tests it, and sends it back for a fix if needed.
5. **You see the changes file by file** and accept, refuse, or ask for a correction.

If an AI is out of quota or fails, orch switches to the next one by itself.

## Everyday commands

| Command | What it does |
|---|---|
| `/btw <question>` | quick side question while agents work, without stopping them |
| `/model` | choose an AI and model yourself, or go back to automatic |
| `/mode` (Shift+Tab) | how much orch asks you before changing things (see below) |
| `/private` | confidential project: free models are never used here |
| `/agents` (Tab) | see what each agent is doing and has changed |
| `/status` | which AIs are ready or paused, and how fresh the ratings are |
| `/clis` | add or remove an AI |
| `/skills` | search skills; `/skills add owner/repo` installs one |
| `/team <idea>` | write the needs, data and screens with you before coding |
| `/history` | past sessions of every CLI for this folder |
| `/doctor` | check that everything works, with what to fix |
| `/help` | all commands |

## Modes

| Mode | orch asks you… |
|---|---|
| **ask** (default) | to approve every change before it reaches your project |
| **accept** | nothing for file changes; still asks before running commands |
| **plan** | nothing: agents only propose a plan and change no file |
| **auto** (`/mode` only) | nothing at all: any command is allowed |

When an agent wants to run a command, orch shows the exact command and you answer yes, always (for this session), or no.

## Privacy

- Your code is sent to the AI providers you use, as with each CLI on its own.
- **Free models** (for example OpenCode's free ones) may keep your prompts to train their models. Use `/private` in client or confidential projects: orch then only uses models with a known price, and refuses a free one even if you pick it.
- orch keeps its history and settings in `~/.config/orch`, in plain text. `/forget` deletes the history of the current project.
- `orch export` writes your anonymous statistics (task types, model names, results, no text, no paths) if you want to share them to improve the ratings.

## Safety

Agents work in a **copy** of your project, so nothing changes until you accept. This copy is not a sandbox: a command an agent runs can still reach your computer, so read commands before allowing them. In your home folder or a folder too big to copy, agents work directly in the folder: work inside a project instead.

## Learn more

- [How orch works](docs/how-it-works.md): scheduling, ratings, the protected copy, teams, MCP servers, hooks.
- [Contributing](CONTRIBUTING.md): setup, tests, where help is welcome.

Independent project, not affiliated with Anthropic, OpenAI, AWS, Google or OpenCode.

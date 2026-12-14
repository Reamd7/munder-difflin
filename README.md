<div align="center">

<img src="./docs/media/og-landing.png" alt="Munder Difflin: coolest app to use agents. Run an office of AI agents on subscriptions you already pay for." width="900">

# Munder Difflin

### Coolest app to use agents

Use the subscriptions you already pay for to run an office of AI agents on your own computer.<br>
Works with Claude, ChatGPT, Grok, Gemini and more. Free and open source.

<p>
  <a href="./LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-F4D35E.svg?style=flat-square&labelColor=6E1423"></a>
  <a href="./CHANGELOG.md"><img alt="Version: 0.6.0" src="https://img.shields.io/badge/version-0.6.0-F4D35E.svg?style=flat-square&labelColor=6E1423"></a>
  <img alt="Platform: macOS | Windows | Linux" src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-F4F1EA.svg?style=flat-square&labelColor=6E1423">
  <a href="./CONTRIBUTING.md"><img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-F4D35E.svg?style=flat-square&labelColor=6E1423"></a>
  <a href="https://discord.gg/SEDzP5ZPk5"><img alt="Discord" src="https://img.shields.io/badge/Discord-join%20the%20office-F4D35E.svg?style=flat-square&labelColor=6E1423"></a>
</p>

</div>

<img src="./docs/screenshots/classic/floor.png" alt="The office floor: Michael, the orchestrator, and a team of agents at their desks" width="1240">

## What it is

Munder Difflin is a desktop app that runs a team of AI agents as an office you can watch. You hire
agents, give each one a role, a face and a model, and hand them work in plain words: research,
writing, analysis, planning, support, operations, and code too. They plan it, do it and report back.

- **Your subscriptions.** Each agent runs the real CLI you already use, signed in with your own plan.
  We do not sell model access.
- **Your computer.** Agents, memory and tasks are plain files in a folder you choose. Open them,
  back them up or delete them.
- **One person to talk to.** Michael, the orchestrator, takes your request and hands each piece to
  the right agent.

This repository is **Munder Difflin Classic**, MIT licensed. Releases ship as source code: you build
the app yourself (it takes a few minutes, see [Build from source](#build-from-source)).

## Engines

Fourteen first-class engines work side by side in one office, plus any command of your own. Each
agent picks its own, so one office can mix them.

<p>
  <a href="https://docs.claude.com/en/docs/claude-code"><kbd>Claude Code</kbd></a>
  <a href="https://github.com/openai/codex"><kbd>Codex</kbd></a>
  <a href="https://github.com/google-gemini/gemini-cli"><kbd>Gemini CLI</kbd></a>
  <a href="https://antigravity.google/docs/cli-overview"><kbd>Antigravity</kbd></a>
  <a href="https://x.ai/cli"><kbd>Grok</kbd></a>
  <a href="https://www.kimi.com/code"><kbd>Kimi Code</kbd></a>
  <a href="https://github.com/QwenLM/qwen-code"><kbd>Qwen</kbd></a>
  <a href="https://opencode.ai/docs"><kbd>OpenCode</kbd></a>
  <a href="https://github.com/charmbracelet/crush"><kbd>Crush</kbd></a>
  <a href="https://pi.dev/docs/latest"><kbd>Pi</kbd></a>
  <a href="https://github.com/can1357/oh-my-pi"><kbd>Oh My Pi (omp)</kbd></a>
  <a href="https://docs.devin.ai/"><kbd>Devin CLI</kbd></a>
  <a href="https://docs.github.com/copilot/concepts/agents/about-copilot-cli"><kbd>GitHub Copilot</kbd></a>
  <a href="https://cursor.com/docs/cli/install"><kbd>Cursor</kbd></a>
  <kbd>+ any custom command</kbd>
</p>

API keys and local models (Ollama, LM Studio, vLLM) go in **Settings → Agents & Models**. Antigravity
automatically discovers installed models via `agy models` (with arbitrary custom model names supported),
and CLI subprocesses automatically inherit configured, environment, or Windows system proxy settings
with `NO_PROXY=127.0.0.1,localhost,::1` enforced for local hooks and control loops. A missing CLI
shows as a card in the agent's terminal: **Install** runs the installer, you sign in inside the app,
and the agent starts.

## How the office works

```
  you ──►  Michael (orchestrator)  ──► assigns · routes · asks you only when it matters
                    │
        ┌───────────┼───────────┐
        ▼           ▼           ▼
     agent A ◄──► agent B ◄──► agent C      each: a real CLI process + memory + mailbox
        └───────────┴───────────┘
   shared hive: memory · mailboxes · task board · event log   (plain files, local git)
```

1. **Every agent is a real terminal process** (`node-pty`, shown with xterm.js) with its own
   folder, memory and mailbox, and a character at a desk on the floor.
2. **Agents talk through the hive**, a local git repository of plain files. An agent writes to its
   `outbox/`, the app delivers to the recipient's `inbox/`, and only the app commits.
3. **Michael runs the floor.** He handles routine requests himself and puts anything that needs you
   (spend, deletions, a change of scope) in **Ask me**.
4. **Guard rails.** A circuit breaker watches every agent for loops, error storms and runaway spend,
   and you can set a token cap for each agent.

The full design is in [`HIVE.md`](./HIVE.md), [`SPEC.md`](./SPEC.md),
[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md), and
[`docs/SUPERAGENT_ALIGNMENT.md`](./docs/SUPERAGENT_ALIGNMENT.md).

## Super-Agent capabilities (`feat/superagent-architecture`)

On the `feat/superagent-architecture` branch (`Reamd7/munder-difflin`), the office floor is extended
into a local-first, multi-engine, multi-machine **Super-Agent control plane** backed by SQLite WAL
(`harness.db`, Migrations v1–v4):

- **Unified Ingress, Thread-Batch Router & Outbox (SQLite v2).** Inbound traffic from **Feishu**,
  **Slack**, **GitHub**, **Webhook**, **CLI**, **A2A**, and scheduled **Routines** flows through a
  single deduplicated `Ingress` into a debounced per-thread `RouterEngine` paired with Michael (the
  LLM router brain). Active subscribed threads route straight to their Worker, out-of-scope asks can
  `handback`, lifecycle facts (e.g. PR merged / issue closed) close tickets automatically, and all
  outbound replies converge through an idempotent, retryable `Outbox` with global `Pause/Resume` and
  crash recovery. Channel configuration uses `RoutingPolicy` (`router | observe | pinned`).
- **Built-in SQLite FTS5 + CJK Memory.** Zero-dependency hybrid recall (FTS5 BM25 + CJK fallback +
  scope weighting + time decay) automatically syncs `memory.md` / `board.md` by SHA-256, records
  ticket `Episode` memories, supports non-destructive `supersede` versioning, and blocks untrusted
  external (`tainted`) content from promoting to high-priority rules.
- **Assignment Watchdog & Auto-Failover.** Fuses PTY heartbeats, `WorkerWakeWatchdog`, and
  `CircuitBreaker` signals with 4-class exemptions (HITL prompt, 1:1 hold, pause, active long turn),
  progressive `1/3 → 3/3` nudges, Windows process-tree cleanup (`taskkill /T /F`), automatic retry
  with previous branch context (`Attempt #2`), and Attention escalation on exhaustion.
- **Decoupled Control Center UI.** Top-bar status capsule + persistent `[Control Center (Router)] /
  [Worker]` switcher (`rightDockMode`), streamlined 7-tab Control Center, all-channel **Threads &
  Outbox**, and explicit **Hive Mail** disambiguation on worker panels.
- **Cross-Machine Remote CLI Clusters (SQLite v3).** Manage and dispatch agents to remote hosts from
  **Remote Machines** via **Scheme A (SSH direct + `-R` reverse tunnel + optional tmux)** or
  **Scheme B (SSH-less zero-dependency outbound daemon `resources/md-remote-worker.cjs`)**, with
  unified virtual PTY streaming, remote Hook ingestion, and `SSH:` / `NODE:` badges on the floor.
- **Verify-on-Stop Delivery Credibility & One-Click Acceptance (SQLite v4).** Intercepts worker
  `ready` reports via `md-work.cjs` to run real verification commands (rejecting shell exit-code
  masking like `|| true` or `| head`), auto-bounces failures back to the worker (up to 2 times)
  before surfacing `verify_failed` in **Attention**, captures git diff snapshots (locally or remotely
  via `repo.verify` / `repo.diff`), and provides one-click **Re-verify**, **Merge Worktree**,
  **Push & Create PR**, and **Reject / Rework** inside ticket details.
- **Router/God Permanent Employee Hiring.** Beyond ephemeral temps (`spawn-requests/`), the Router
  can hire lasting employees (local or remote) via `md-work hire` or `hive/hire-requests/<slug>.json`.

## What's in the box

| | |
|---|---|
| <img src="./docs/screenshots/classic/focus-mode.png" alt="Focus mode: one agent's live terminal fills the window" width="100%"> | <img src="./docs/screenshots/classic/agents.png" alt="The monitor tab: each agent's state, tokens, context, engine and model" width="100%"> |
| **Focus mode.** One agent fills the window: its live terminal, a note box to steer it, and stop after this step. | **Every agent at a glance.** The monitor tab shows each agent's state, tokens and context, and lets you switch its model and restart it. |
| <img src="./docs/screenshots/classic/terminal.png" alt="The Researcher's Claude Code terminal, checking a pricing page" width="100%"> | <img src="./docs/screenshots/classic/messages.png" alt="The Researcher's messages tab: a thread from Michael with a reply box" width="100%"> |
| **Real terminals.** Each agent is the real CLI in its own terminal. Here the Researcher checks a vendor's pricing page. | **Messages.** Michael hands work over in threads. Read them and reply from the agent's messages tab. |
| <img src="./docs/screenshots/classic/command-center.png" alt="The task board: to do, doing, blocked and done" width="100%"> | <img src="./docs/screenshots/classic/memory.png" alt="The memory tab: text search, semantic search and an agent's memory file" width="100%"> |
| **Kanban board.** Tasks move through to do, doing, blocked and done, each with its owner. | **Shared memory.** Search what the whole office knows, by exact text or by meaning, and open any agent's memory file. |
| <img src="./docs/screenshots/classic/triggers.png" alt="The triggers tab: a weekday schedule for the Researcher and a webhook" width="100%"> | <img src="./docs/screenshots/classic/add-agent.png" alt="The Add agent dialog: every engine and model" width="100%"> |
| **Triggers.** Schedules run a prompt on a clock. Webhooks let an outside system post work in. | **Hire in a few clicks.** Pick each agent's engine and model, or start from a briefing template. |
| <img src="./docs/screenshots/classic/settings-engines.png" alt="Settings, Prerequisites: each agent engine and whether it is ready" width="100%"> | <img src="./docs/screenshots/classic/configuration.png" alt="Settings, Agents and Models: local endpoints and default models" width="100%"> |
| **Prerequisites.** Each engine, and whether it is installed and signed in. | **Agents & Models.** Local endpoints and default models for the engines that bring their own, such as OpenCode on Ollama. |
| <img src="./docs/screenshots/classic/configuration-keys.png" alt="Settings, Integrations, AI providers: API keys, none set" width="100%"> | <img src="./docs/screenshots/classic/budgets.png" alt="Settings, Autonomy and Budgets: ask first, who may hire, circuit breaker" width="100%"> |
| **Keys.** API keys are stored encrypted and never shown again. Agents read them when they start. | **Autonomy & Budgets.** Ask first or run alone, who may hire, and a circuit breaker for runaway agents and spend. |

- **Slack.** Send work from a thread and the answer comes back in the same thread.
- **Keys and integrations.** Save a key once in Settings and give it to the agents that need it.
- **MCP servers and skills.** Add tools to an agent from the catalog or by hand.
- **Files, editor and git.** Browse and edit each agent's folder, and see its history.

## Build from source

You need:

- macOS 12+, Windows 10/11 or a modern Linux desktop
- **Node 22** (Node 20 works too; Node 26 cannot run the native rebuild). `nvm use` reads `.nvmrc`.
- A C/C++ toolchain for `node-pty`: `xcode-select --install` on macOS, Build Tools on Windows
- At least one engine CLI from the list above, signed in

```bash
git clone https://github.com/HarnessMD/munder-difflin.git
cd munder-difflin
nvm use
npm install        # rebuilds node-pty for Electron
npm run dev        # starts the app
```

The first run walks you through setup, then you land on the floor with Michael at his desk.

To make an app you can keep: `npm run dist` (current OS), or `dist:mac`, `dist:win`, `dist:linux`.
The result is not signed, so macOS may ask you to right click it and choose **Open**, and Windows may
ask you to choose **More info**, then **Run anyway**. When a newer release is out, the app tells you;
pull the new tag and run the same steps.

Other scripts: `npm run typecheck`, `npm run build`, `npm run preview`.

## Contributing

Start with [`CONTRIBUTING.md`](./CONTRIBUTING.md). Keep `npm run typecheck` green and build new UI
from the tokens in [`DESIGN.md`](./DESIGN.md).

> [!IMPORTANT]
> **Every pull request shows a before and an after**: screenshots, or a recording when something
> moves, under `### Before` and `### After` in the PR template. A PR without them does not merge.
> See [Evidence is mandatory](./CONTRIBUTING.md#evidence-is-mandatory).

Small, self contained work is in
[`good first issue`](https://github.com/HarnessMD/munder-difflin/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
Questions, bugs or your own office: [Discord](https://discord.gg/SEDzP5ZPk5). Everyone whose code is
in Munder Difflin is listed in [`CONTRIBUTORS.md`](./CONTRIBUTORS.md).

<a href="./CONTRIBUTORS.md">
  <img src="https://contrib.rocks/image?repo=HarnessMD/munder-difflin" alt="Munder Difflin contributors">
</a>

## Telemetry

A build sends anonymous usage counts (app opened, agent added, feature used) only when it was built
with an analytics key. A build from this repository has no key and sends nothing. Never prompts,
files or agent output. Details in [`TELEMETRY.md`](./TELEMETRY.md).

## Munder Difflin Pro

A paid edition with more, which is not open source, is at [munderdiffl.in](https://munderdiffl.in).

## License

The **source code** is [MIT](./LICENSE). The bundled pixel art is **Modern Interiors - RPG Tileset
[16X16]** by [LimeZu](https://limezu.itch.io/moderninteriors), used under its Complete Version
licence, which **requires credit to LimeZu**; it is carved out of the MIT grant in
[`LICENSE-ASSETS`](./LICENSE-ASSETS). The Office cast is drawn in code (`portraitArt.ts`), not LimeZu
art. See [`ATTRIBUTION.md`](./src/renderer/src/assets/ATTRIBUTION.md).

*Munder Difflin* is a parody and is not affiliated with NBC's *The Office* or Dunder Mifflin.

## Acknowledgements

- [LimeZu](https://limezu.itch.io/) for the *Modern Interiors* tilesets.
- [`shahar061/the-office`](https://github.com/shahar061/the-office) for the office tileset and map vendoring.
- [Pixi.js](https://pixijs.com/), [xterm.js](https://xtermjs.org/), [node-pty](https://github.com/microsoft/node-pty), [electron-vite](https://electron-vite.org/) and [CodeMirror](https://codemirror.net/).
- *The Office* (US), for Munder Difflin, Inc.

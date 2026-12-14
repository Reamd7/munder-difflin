# Architecture, project structure and design system

_Moved out of the README so that document can do its job of explaining the product._
_This is the contributor's map. Start here before your first pull request._

## Architecture

Three cooperating planes feed one renderer:

```
┌─────────────────────────────────────────────────────────────────────────┐
│                       Electron Renderer (React)                         │
│   ┌──────────────────┐    ┌────────────────────────────────────────┐    │
│   │ Office Floor      │    │ Decoupled Control Center (7 tabs) /   │    │
│   │ (Pixi.js)        │    │ Worker Terminal, Files, Git, Delivery  │    │
│   └─────────▲────────┘    └──────────────────▲─────────────────────┘    │
│             │ avatar & watchdog state        │ pty / superagent / remote│
└─────────────┼────────────────────────────────┼──────────────────────────┘
              │ IPC (contextBridge: window.cth)
       ┌──────┴──────────┐   ┌─────────────────┴────────┐   ┌─────────────┴───────────┐
       │ Super-Agent &   │   │  Terminal Plane          │   │ Remote Execution Plane  │
       │ Event Plane     │   │  node-pty local PTYs     │   │ Scheme A: SSH + -R      │
       │ Ingress/Router  │   │  + proxyEnv + agyModels  │   │ Scheme B: WS Gateway +  │
       │ Watchdog/Outbox │   │  + fs + git              │   │ md-remote-worker.cjs    │
       │ SQLite v1-v4    │   └────────────▲─────────────┘   └────────────▲────────────┘
       │ hooks / hive    │                │ stdin / stdout               │ virtual PTY / RPC
       └────────▲────────┘                └──────────────┬───────────────┘
                │ hook payloads & md-work /work/*        │
                └────────────────────────────────────────┤
                   ┌─────────────────────────────────────┴────────────────┐
                   │ claude / codex / agy / omp / devin / pi / opencode … │
                   └──────────────────────────────────────────────────────┘
```

- **Terminal plane.** The main process owns a `PtyManager` that spawns local agents as `node-pty`
  processes (with `proxyEnv.ts` auto-resolving configured/env/Windows system proxy + `NO_PROXY`) and
  mounts virtual PTYs for remote agents, streaming output over per-id IPC (`pty:data:<id>`). The
  renderer talks only through a typed `window.cth` bridge ([`src/preload/index.ts`](../src/preload/index.ts)),
  which also exposes sandboxed filesystem, git, Super-Agent, and remote-machine helpers.
- **Super-Agent & Hive / event plane.** `hive.ts` is the on-disk multi-agent layer; `hookServer.ts`
  receives local and remote lifecycle payloads; `src/main/superagent/*` provides the pure,
  Electron-free Super-Agent control plane (`SuperAgentRuntime`: `Ingress`, `ThreadBatchRouter`,
  `SuperAgentOutbox`, `SuperAgentMemory`, `AssignmentWatchdog`, `VerifyDeliveryService`,
  `PermanentHireService`, and channel adapters for Feishu/Slack/GitHub/Webhook/CLI/A2A) backed by
  SQLite WAL (`src/main/db.ts`, Migrations v1–v4) and the cross-CLI `resources/md-work.cjs` shim.
- **Remote execution plane.** `src/main/remote/*` (`RemoteExecutionManager`, `sshDriver.ts`,
  `gateway.ts`, `store.ts`) dispatches agents onto remote machines via Scheme A (SSH direct with `-R`
  loopback tunnel and optional `tmux`) or Scheme B (SSH-less outbound WebSocket daemon
  `resources/md-remote-worker.cjs`), including remote Hook forwarding and `repo.verify` / `repo.diff`.

## Project structure

```
src/
  main/                      Electron main process (Node)
    index.ts                 window, IPC handlers, quit guard
    pty.ts                   node-pty manager (spawn/write/resize/kill/stream)
    hive.ts                  on-disk multi-agent layer (memory, mailboxes, router)
    hooks.ts                 hook server + provider hook shims (`cth-hook`, `agy-hook`)
    memory.ts                semantic memory layer (CLI wrapper, degrade-to-noop)
    config.ts                harness config persistence + home setup
    transcript.ts            reads ~/.claude/projects/ JSONL transcripts for real token/cost telemetry
    telemetry.ts             live OTel collector + usage/cost feed for observability
    usage.ts / pricing.ts    UsageProvider seam + per-model cost attribution
    breaker.ts / control.ts  cost/runaway circuit breaker (steer/constrain/stop) + HITL gate / steer / stop
    reflect.ts               MemoryReflector — memory condensation
    db.ts                    SQLite durable store (WAL, Migrations v1-v4: kv/history, Super-Agent, remote_machines, verify/delivery)
    proxyEnv.ts              global proxy resolver (config > env > Windows registry) with loopback NO_PROXY guard
    agyModels.ts             dynamic local `agy models` discovery & userData cache
    superagent/              Electron-free Super-Agent control plane (100% Node-testable)
      sqliteAdapter.ts       unified adapter for Electron better-sqlite3 & Node 22 node:sqlite
      memory.ts              FTS5 + CJK hybrid recall, Markdown SHA-256 sync, episodes, supersede, taint guard
      ingress.ts             normalized multi-channel ingress, dedupe, noise filter, lifecycle_fact fast-path
      router.ts              per-thread batching, subscribed direct routing, handback, Ticket/Assignment transactions
      outbox.ts              idempotent outbound delivery, Observe approvals, backoff retry, gone/dead_letter
      watchdog.ts            Assignment health sampling, 4-class exemptions, nudges, process-tree kill & retry
      verifyDelivery.ts      Verify-on-Stop anti-masking runner, auto-bounce, diff snapshot, merge/PR/rework
      permanentHire.ts       Router/God permanent employee hiring (local & remote)
      channels.ts & channels/ Feishu, Slack, GitHub, Webhook, CLI, A2A & iMessage adapters
      runtime.ts             SuperAgentRuntime facade + local authenticated `/work/*` HTTP endpoint
    remote/                  Cross-machine CLI cluster execution
      store.ts               SQLite v3 remote_machines repository
      sshDriver.ts           Scheme A: SSH direct PTY + `-R` tunnel + optional tmux + remote verify/diff
      gateway.ts             Scheme B: WebSocket gateway for SSH-less `md-remote-worker.cjs` daemons
      manager.ts             RemoteExecutionManager facade (probe, spawn, virtual PTY, verify/diff)
    github.ts                GitHub issue + CI run ingestion via the gh CLI
    shellEnv.ts              resolve PATH and shell env for child processes
    fs.ts / git.ts           sandboxed filesystem + git bridges
  shared/                    shared provider registry (14 engines incl. omp/devin), RoutingPolicy, Super-Agent & Remote DTOs
  preload/                   contextBridge → typed window.cth API
  renderer/src/
    App.tsx                  top-level layout, status capsule & decoupled Control Center / Worker dock switcher
    design/                  tokens.css / tokens.ts / global.css (design source of truth)
    components/              PixelPanel, AgentDetailPanel, CommandBar, ApprovalsPanel, MemoryPanel (SQLite ready), …
    CommandCenterPanel,      decoupled 7-tab Router control surface (Terminal/Threads/Tickets/Attention/Workers/Memory/Triggers)
    RemoteMachinesPanel,     cross-machine SSH & SSH-less node management UI
    TicketDeliverySection,   Verify-on-Stop status, diff viewer & one-click Merge / PR / Rework controls
    triggers/SuperAgentChannelsSection,  CLI proxy, Feishu, CLI & A2A channel configuration
    ToolWaterfall,           per-agent tool-span waterfall for the observability view
    TasksKanban,             dependency-aware kanban board merged with SQLite tickets & attempt badges
    ThreadsPanel,            internal Hive Mail conversation viewer (disambiguated from external Threads)
    MessageQueueComposer,    park messages for a busy agent
    scene/office/            Pixi office floor: OfficeFloor, Character, Camera, cast, pathfinding, …
    store/ · hooks/          zustand store (`rightDockMode`), `useModelCatalog`, event loop, PTY parser
    assets/                  tilesets, maps, character sheets (see ATTRIBUTION.md)
resources/                   bundled zero-dep shims: `md-work.cjs`, `md-cli.cjs`, `md-remote-worker.cjs`, `md-secret.cjs`
docs/                        `SUPERAGENT_ALIGNMENT.md`, `ARCHITECTURE.md`, `logo.png`, `banner.png`, landing page
docs/media/                  `og.png` (social previews) + rendered Remotion clips
landing-remotion/            Remotion project that renders the landing page's "how it works" clips
HIVE.md · SPEC.md · DESIGN.md   multi-agent · terminal/event · visual design
docs/message-queue.md        who may type into an agent's terminal, and when
```

<div align="right">(<a href="#munder-difflin">↑ back to top</a>)</div>

## Design system

The aesthetic is **Animal Crossing × Earthbound × SNES menu UI** — pixel-snapped, chunky, friendly.
[`DESIGN.md`](../DESIGN.md) is canonical; every component derives from its tokens. The Munder Difflin
brand layers a **Dunder-Mifflin maroon** (`#6E1423`) and **gold** (`#F4D35E`) on top for logo and
chrome. The 15 avatars are the cast of *The Office*, differentiated by hair/skin/shirt recipes.


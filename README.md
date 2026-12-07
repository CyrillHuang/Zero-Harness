# Zero Harness

English | [中文](README_zh.md)

A lightweight terminal AI coding agent built with TypeScript and [`@deepseek-ai/cordis`](https://github.com/deepseek-ai/deepseek-harness).

## Benchmark (Terminal-Bench 4.1)

Evaluated on all **63 CPU-only tasks** via official Harbor (`DeepSeek V4.1 Flash`, `effort=max`, single-run Pass@1):

| Agent | Passed | Pass Rate | KV Cache Hit | Errors |
| :--- | :---: | :---: | :---: | :---: |
| **Zero Harness** | **21 / 63** | **33.3%** | **99.5%** | **0** |
| `@deepseek-ai/dsh` | 19 / 63 | 30.2% | 99.7% | 3 |
| *Claude Code (official 5-trial ref)* | *123 / 315 (63 CPU)* | *39.0% (66: 38.5% ± 3.8%)* | *-* | *0* |

Interactive report & 63-task execution traces: **https://zero-harness-eval.cyrill5718.workers.dev/**

## Quick Start

Requires **Node.js >= 24** and **pnpm** (on Linux/WSL2, install `bubblewrap` for the default OS sandbox).

```bash
pnpm install
pnpm run zero
```

Or link globally to run `zero` directly in any project directory:

```bash
pnpm link --global
zero
```

Run `/provider` and `/model` inside the app to configure your API key and model. Headless mode is also supported via `zero -p "<prompt>" [--json]`.

## Features

- **Multi-Provider & Long-Context**: Supports DeepSeek (1M window for Flash/V4) and Qwen via `/provider`, `/model`, and `/effort`, with streaming SSE retry and prefix-stable KV cache management.
- **Safe Editing & Multimodal Tools**: Read-before-edit and external-change guards, unified diff previews, `/undo` rollback, persistent-`cwd` `bash` with head+tail spill, and native image `read`.
- **Sessions & Mid-turn Steer**: Append-only event-sourced sessions with crash recovery, observation masking & streaming compaction (`/compact`), and live steering while running.
- **MCP, Skills & Subagents**: Zero-dependency MCP client (`stdio`, `SSE`, `Streamable-HTTP`), progressive `SKILL.md` discovery, concurrent `explore` / `worker` subagents, and background `bash` jobs.

## Security

| Layer | Description |
| :--- | :--- |
| **Workspace Guard** | Restricts file tools to the active workspace |
| **L0 Rules** | User-configurable `deny` / `ask` / `allow` rules (`/permissions`) |
| **Approval Modes** | `/mode default` (ask before sensitive actions) or `/mode auto` (fail-closed LLM review) |
| **OS Sandbox** | `bwrap` (Linux) / `sandbox-exec` (macOS), default `workspace-write` and offline (`/sandbox`) |

## Commands

| Command | Description |
| :--- | :--- |
| `/provider` `/model` `/effort` | Switch provider, API key, model, and reasoning effort |
| `/mode` `/permissions` `/sandbox` | Configure approval mode, L0 rules, and OS sandbox |
| `/resume` `/clear` `/compact` `/undo` | Switch sessions, start fresh, compact context, or undo the last turn |
| `/rename` `/status` `/jobs` `/subagents` | Rename session and inspect runtime status, background jobs, and subagents |
| `/prompt` `/help` | Inspect the active system prompt and available commands |

## Development

```bash
pnpm run check
```

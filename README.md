# Zero Harness

English | [中文](README_zh.md)

A lightweight terminal AI coding agent built with TypeScript and [`@deepseek-ai/cordis`](https://github.com/deepseek-ai/deepseek-harness).

## Benchmark

Terminal-Bench 4.1 (63 CPU tasks, `DeepSeek V4.1 Flash`, `effort=max`):

| Agent | Passed | Pass Rate |
| :--- | :---: | :---: |
| **Zero Harness** | **21 / 63** | **33.3%** |
| `@deepseek-ai/dsh` | 19 / 63 | 30.2% |
| *Claude Code (official 5-trial)* | *123 / 315* | *39.0%* |

Report & traces: https://zero-harness-eval.cyrill5718.workers.dev/

## Quick Start

Requires **Node.js >= 24** and **pnpm** (on Linux/WSL2, install `bubblewrap` for the default OS sandbox).

```bash
pnpm install
pnpm run zero
```

Or link globally to run `zero` directly in any project directory:

```bash
npm link
zero
```

Run `/provider` and `/model` inside the app to configure your API key and model. Headless mode: `zero -p "<prompt>" [--json]`.

## Features

- **Multi-Provider**: Supports DeepSeek and Qwen via `/provider`, `/model`, and `/effort`.
- **Safe Editing & Tools**: Read-before-edit guards, diff previews, `/undo` rollback, `bash`, and image `read`.
- **Sessions & Mid-turn Steer**: Persistent per-project sessions with crash recovery, context compaction (`/compact`), and live steering while running.
- **MCP, Skills & Subagents**: MCP, `SKILL.md` skills, concurrent `explore` / `worker` subagents, and background `bash` jobs.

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

# Zero Harness

[English](README.md) | 中文

基于 TypeScript 与 [`@deepseek-ai/cordis`](https://github.com/deepseek-ai/deepseek-harness) 构建的轻量级终端 AI 编程 Agent。

## 评测基准（Terminal-Bench 4.1）

基于官方 Harbor 框架在全部 **63 道 CPU-only 任务**上实测（`DeepSeek V4.1 Flash`，`effort=max`，单轮 Pass@1）：

| Agent | 通过数 | 通过率 | KV Cache 命中率 | 报错数 |
| :--- | :---: | :---: | :---: | :---: |
| **Zero Harness** | **21 / 63** | **33.3%** | **99.5%** | **0** |
| `@deepseek-ai/dsh` | 19 / 63 | 30.2% | 99.7% | 3 |
| *Claude Code（官方 5 轮参考）* | *123 / 315 (63 CPU)* | *39.0% (66 题: 38.5% ± 3.8%)* | *-* | *0* |

在线交互式报告与全部 63 题完整执行轨迹：**https://zero-harness-eval.cyrill5718.workers.dev/**

## 快速开始

需要 **Node.js >= 24** 和 **pnpm**（Linux/WSL2 下安装 `bubblewrap` 即可使用默认 OS 沙箱）。

```bash
pnpm install
pnpm run zero
```

也可以全局链接后，在任意项目目录下直接运行 `zero`：

```bash
pnpm link --global
zero
```

启动后在应用内使用 `/provider` 和 `/model` 配置 API Key 与模型；同时支持 `zero -p "<prompt>" [--json]` 非交互无头模式。

## 核心特性

- **多提供商与长上下文**：支持 DeepSeek（Flash/V4 原生 1M 窗口）与千问（Qwen），支持 `/provider`、`/model`、`/effort` 切换、SSE 中途断流自动重试及前缀稳定 KV Cache 保活。
- **安全编辑与多模态工具**：先读后改与外部改动防覆盖保护、统一 Diff 预览、`/undo` 回滚、跨调用持久化 `cwd` 的 `bash`（带头尾截断与全量落盘），以及原生图片 `read`。
- **事件溯源会话与运行中纠偏**：只追加事件日志 + 上下文投影架构，支持崩溃恢复、Observation Masking 与流式压缩（`/compact`），以及运行中直接插话纠偏。
- **MCP、Skills 与子 Agent**：零依赖 MCP Client（支持 `stdio` / `SSE` / `Streamable-HTTP`）、渐进式 `SKILL.md` 发现、只读 `explore` / 隔离 `worker` 子 Agent 并发及后台 `bash` 任务。

## 安全分层

| 层级 | 说明 |
| :--- | :--- |
| **工作区守卫** | 限制文件工具仅在当前工作区内操作 |
| **L0 规则** | 用户可自定义的 `deny` / `ask` / `allow` 规则（`/permissions`） |
| **审批模式** | `/mode default`（敏感操作询问）或 `/mode auto`（失败即拦截的自动评审） |
| **OS 沙箱** | `bwrap`（Linux）/ `sandbox-exec`（macOS），默认 `workspace-write` 且断网（`/sandbox`） |

## 常用命令

| 命令 | 说明 |
| :--- | :--- |
| `/provider` `/model` `/effort` | 切换服务商、API Key、模型与思考强度 |
| `/mode` `/permissions` `/sandbox` | 切换审批模式、管理 L0 规则、配置 OS 沙箱 |
| `/resume` `/clear` `/compact` `/undo` | 切换会话、清空重开、手动压缩上下文、撤销上一轮改动 |
| `/rename` `/status` `/jobs` `/subagents` | 重命名会话，查看状态、后台任务与子 Agent |
| `/prompt` `/help` | 查看当前系统提示词与命令帮助 |

## 开发与验证

```bash
pnpm run check
```

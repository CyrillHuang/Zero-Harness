import "./isolated-home.js"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { installAgentRuntime } from "../agent/runtime.js"
import { WorkspaceRegistry } from "../core/workspace.js"
import { llmPlugin } from "../llm/service.js"
import { SubagentService } from "../subagents/service.js"
import { saveApprovalMode } from "../tools/permission-rules.js"
import type { AssistantReply, Message } from "../types.js"

type ScriptedHandler = (messages: Message[]) => Promise<AssistantReply>

async function createTestHarness(provider = "shadow-test") {
  const ctx = new Context()
  await ctx.plugin(WorkspaceRegistry)
  await ctx.plugin(llmPlugin)
  await ctx.plugin(SubagentService)

  const queue: ScriptedHandler[] = []
  ctx.llm.registerAdapter(provider, {
    model: "shadow-model",
    contextWindow: 64_000,
    async call(messages) {
      const next = queue.shift()
      if (!next) throw new Error("Unexpected LLM call")
      return next(messages)
    },
  })

  const runtime = await installAgentRuntime(ctx, { provider })
  const root = runtime.context
  root.on("approval/request", async () => "allowed-once")

  return {
    ctx,
    root,
    queue,
    async close() {
      await ctx.subagents.close()
      await runtime.dispose()
      await ctx.fiber.dispose()
    },
  }
}

function runUserGit(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim()
}

saveApprovalMode("default")

// 1. Plain non-git workspace: bash mutations (CRLF overwrite, rm, chmod/+x, nested create)
{
  const ws = await mkdtemp(join(tmpdir(), "zero-shadow-git-bash-"))
  try {
    const crlfFile = join(ws, "notes.txt")
    const initialCrlf = "line1\r\nline2\r\n"
    await writeFile(crlfFile, initialCrlf, "utf8")

    const execFile = join(ws, "run.sh")
    const initialScript = "#!/bin/sh\necho ok\n"
    await writeFile(execFile, initialScript, "utf8")
    await chmod(execFile, 0o755)

    const victimFile = join(ws, "delete-me.txt")
    await writeFile(victimFile, "original victim\n", "utf8")

    const harness = await createTestHarness()
    const session = harness.root.sessions.create({ cwd: ws, name: "Bash Undo" })
    harness.root.sessions.select(session.sessionId)

    harness.queue.push(
      async () => ({
        role: "assistant",
        text: "",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "bash-mutate-1",
            name: "bash",
            arguments: JSON.stringify({
              command: [
                "printf 'mutated\\n' > notes.txt",
                "rm delete-me.txt",
                "printf '#!/bin/sh\\necho hacked\\n' > run.sh",
                "mkdir -p gen/sub && printf 'created by bash\\n' > gen/sub/out.txt",
              ].join(" && "),
              description: "Mutate workspace files via bash",
            }),
          },
        ],
      }),
      async () => ({ role: "assistant", text: "Done.", finishReason: "stop" }),
    )

    await harness.root.agent.run({ userText: "Mutate files with bash" })
    assert.equal(await readFile(crlfFile, "utf8"), "mutated\n")
    assert.equal(existsSync(victimFile), false)
    assert.equal(existsSync(join(ws, "gen", "sub", "out.txt")), true)

    const undo = await harness.root.agent.undoLastTurn()
    assert.equal(undo.undone, true)
    if (undo.undone) {
      assert.equal(undo.turn, 1)
      assert.equal(undo.untrackedBashCount, 0)
      assert.deepEqual(
        [...undo.restoredFiles].sort(),
        ["delete-me.txt", join("gen", "sub", "out.txt"), "notes.txt", "run.sh"].sort(),
      )
    }

    assert.equal(await readFile(crlfFile, "utf8"), initialCrlf)
    assert.equal(await readFile(victimFile, "utf8"), "original victim\n")
    assert.equal(await readFile(execFile, "utf8"), initialScript)
    assert.equal((await stat(execFile)).mode & 0o111, 0o111)
    assert.equal(existsSync(join(ws, "gen", "sub", "out.txt")), false)
    assert.equal(existsSync(join(ws, "gen")), false)

    await harness.close()
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
}

// 2. Cross-restart /undo: restart runtime cleanly, restore session from JSONL, revert bash + write changes
{
  const ws = await mkdtemp(join(tmpdir(), "zero-shadow-git-restart-"))
  try {
    const appFile = join(ws, "app.ts")
    await writeFile(appFile, "export const v = 1\n", "utf8")

    const harness1 = await createTestHarness()
    const session1 = harness1.root.sessions.create({ cwd: ws, name: "Restart Undo" })
    const sessionId = session1.sessionId
    harness1.root.sessions.select(sessionId)

    harness1.queue.push(
      async () => ({
        role: "assistant",
        text: "",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "bash-restart-1",
            name: "bash",
            arguments: JSON.stringify({
              command: "printf 'export const v = 2\\n' > app.ts && printf 'temp\\n' > extra.log",
              description: "Modify app.ts and add extra.log",
            }),
          },
        ],
      }),
      async () => ({ role: "assistant", text: "Updated to v2.", finishReason: "stop" }),
    )

    await harness1.root.agent.run({ userText: "Update v to 2" })
    assert.equal(await readFile(appFile, "utf8"), "export const v = 2\n")
    assert.equal(existsSync(join(ws, "extra.log")), true)
    await harness1.close()

    // Brand-new runtime (zero in-memory snapshots) restores the session and undoes Turn 1
    const harness2 = await createTestHarness()
    const restored = await harness2.root.sessions.restore(sessionId)
    harness2.root.sessions.select(restored.sessionId)

    const undo = await harness2.root.agent.undoLastTurn()
    assert.equal(undo.undone, true, "Shadow Git snapshot persisted in JSONL must survive restart")
    if (undo.undone) {
      assert.equal(undo.turn, 1)
      assert.equal(undo.untrackedBashCount, 0)
      assert.deepEqual([...undo.restoredFiles].sort(), ["app.ts", "extra.log"])
    }
    assert.equal(await readFile(appFile, "utf8"), "export const v = 1\n")
    assert.equal(existsSync(join(ws, "extra.log")), false)
    assert.equal(restored.messages().length, 0)

    await harness2.close()
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
}

// 3. Real Git repository isolation + .gitignore & default excludes protection
{
  const ws = await mkdtemp(join(tmpdir(), "zero-shadow-git-realrepo-"))
  try {
    runUserGit(ws, ["init", "--quiet"])
    await writeFile(join(ws, ".gitignore"), ".env\n*.secret\n", "utf8")
    await writeFile(join(ws, "tracked.ts"), "export const a = 1\n", "utf8")
    await writeFile(join(ws, "staged.ts"), "export const s = 1\n", "utf8")
    runUserGit(ws, ["add", ".gitignore", "tracked.ts", "staged.ts"])
    runUserGit(ws, ["commit", "--quiet", "-m", "initial commit"])

    // Pre-existing user staged edit + unstaged edit + ignored files (.env & node_modules)
    await writeFile(join(ws, "staged.ts"), "export const s = 2 // staged by user\n", "utf8")
    runUserGit(ws, ["add", "staged.ts"])
    await writeFile(join(ws, "tracked.ts"), "export const a = 2 // unstaged by user\n", "utf8")
    await writeFile(join(ws, ".env"), "SECRET_TOKEN=keep-me\n", "utf8")
    await mkdir(join(ws, "node_modules", "demo"), { recursive: true })
    await writeFile(join(ws, "node_modules", "demo", "index.js"), "module.exports = 42\n", "utf8")

    const headBefore = runUserGit(ws, ["rev-parse", "HEAD"])
    const logCountBefore = runUserGit(ws, ["rev-list", "--count", "HEAD"])
    const cachedDiffBefore = runUserGit(ws, ["diff", "--cached"])

    const harness = await createTestHarness()
    const session = harness.root.sessions.create({ cwd: ws, name: "Real Git Repo" })
    harness.root.sessions.select(session.sessionId)

    harness.queue.push(
      async () => ({
        role: "assistant",
        text: "",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "bash-git-1",
            name: "bash",
            arguments: JSON.stringify({
              command: "printf 'export const a = 999\\n' > tracked.ts && printf 'export const s = 999\\n' > staged.ts && printf 'new\\n' > agent-added.ts",
              description: "Agent edits in real git repo",
            }),
          },
        ],
      }),
      async () => ({ role: "assistant", text: "Done.", finishReason: "stop" }),
    )

    await harness.root.agent.run({ userText: "Touch tracked and staged files" })
    const undo = await harness.root.agent.undoLastTurn()
    assert.equal(undo.undone, true)

    // User's real .git must be 100% untouched
    assert.equal(runUserGit(ws, ["rev-parse", "HEAD"]), headBefore)
    assert.equal(runUserGit(ws, ["rev-list", "--count", "HEAD"]), logCountBefore)
    assert.equal(runUserGit(ws, ["diff", "--cached"]), cachedDiffBefore)

    // Working tree restored to user's exact pre-turn state; ignored files untouched
    assert.equal(await readFile(join(ws, "tracked.ts"), "utf8"), "export const a = 2 // unstaged by user\n")
    assert.equal(await readFile(join(ws, "staged.ts"), "utf8"), "export const s = 2 // staged by user\n")
    assert.equal(existsSync(join(ws, "agent-added.ts")), false)
    assert.equal(await readFile(join(ws, ".env"), "utf8"), "SECRET_TOKEN=keep-me\n")
    assert.equal(await readFile(join(ws, "node_modules", "demo", "index.js"), "utf8"), "module.exports = 42\n")

    await harness.close()
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
}

// 4. Empty workspace + Unicode/spaces filename creation & rollback
{
  const ws = await mkdtemp(join(tmpdir(), "zero-shadow-git-empty-"))
  try {
    const harness = await createTestHarness()
    const session = harness.root.sessions.create({ cwd: ws, name: "Empty Unicode" })
    harness.root.sessions.select(session.sessionId)

    const unicodePath = join("中文 目录", "hello world.txt")
    harness.queue.push(
      async () => ({
        role: "assistant",
        text: "",
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: "write-unicode-1",
            name: "write",
            arguments: JSON.stringify({
              path: unicodePath,
              content: "你好世界\n",
            }),
          },
        ],
      }),
      async () => ({ role: "assistant", text: "Created unicode file.", finishReason: "stop" }),
    )

    await harness.root.agent.run({ userText: "Create unicode file in empty dir" })
    assert.equal(await readFile(join(ws, unicodePath), "utf8"), "你好世界\n")

    const undo = await harness.root.agent.undoLastTurn()
    assert.equal(undo.undone, true)
    if (undo.undone) {
      assert.deepEqual(undo.restoredFiles, [unicodePath])
    }
    assert.equal(existsSync(join(ws, unicodePath)), false)
    assert.equal(existsSync(join(ws, "中文 目录")), false)

    await harness.close()
  } finally {
    await rm(ws, { recursive: true, force: true })
  }
}

// 5. Graceful fallback to in-memory TurnUndoTracker when git binary is unavailable
{
  const ws = await mkdtemp(join(tmpdir(), "zero-shadow-git-fallback-"))
  const prevGitBin = process.env.ZERO_SHADOW_GIT_BIN
  process.env.ZERO_SHADOW_GIT_BIN = "/nonexistent/zero-missing-git"
  try {
    const target = join(ws, "fallback.ts")
    await writeFile(target, "export const x = 1\n", "utf8")

    const harness = await createTestHarness()
    const session = harness.root.sessions.create({ cwd: ws, name: "Fallback Undo" })
    harness.root.sessions.select(session.sessionId)

    harness.queue.push(
      async () => ({
        role: "assistant",
        text: "",
        finishReason: "tool_calls",
        toolCalls: [
          { id: "fb-read", name: "read", arguments: JSON.stringify({ path: "fallback.ts" }) },
          {
            id: "fb-edit",
            name: "edit",
            arguments: JSON.stringify({ path: "fallback.ts", oldText: "x = 1", newText: "x = 2" }),
          },
        ],
      }),
      async () => ({ role: "assistant", text: "Edited fallback.ts.", finishReason: "stop" }),
    )

    await harness.root.agent.run({ userText: "Edit without git" })
    assert.equal(await readFile(target, "utf8"), "export const x = 2\n")

    const undo = await harness.root.agent.undoLastTurn()
    assert.equal(undo.undone, true)
    if (undo.undone) {
      assert.deepEqual(undo.restoredFiles, ["fallback.ts"])
    }
    assert.equal(await readFile(target, "utf8"), "export const x = 1\n")

    await harness.close()
  } finally {
    if (prevGitBin === undefined) {
      delete process.env.ZERO_SHADOW_GIT_BIN
    } else {
      process.env.ZERO_SHADOW_GIT_BIN = prevGitBin
    }
    await rm(ws, { recursive: true, force: true })
  }
}

console.log("shadow-git-undo: all 5 scenarios passed")

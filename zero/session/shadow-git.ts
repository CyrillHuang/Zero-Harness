import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { shadowSnapshotDir } from "./storage-path.js"

const DEFAULT_CAPTURE_TIMEOUT_MS = 5_000
const DEFAULT_RESTORE_TIMEOUT_MS = 15_000
const TREE_HASH_PATTERN = /^[0-9a-f]{40,64}$/

const DEFAULT_SHADOW_EXCLUDES = [
  ".git/",
  "node_modules/",
  ".pnpm-store/",
  ".venv/",
  "venv/",
  "__pycache__/",
  ".pytest_cache/",
  ".mypy_cache/",
  ".next/",
  ".nuxt/",
  "dist/",
  "build/",
  "target/",
  ".cache/",
].join("\n") + "\n"

const GIT_ISOLATION_FLAGS = [
  "-c", "core.autocrlf=false",
  "-c", "core.safecrlf=false",
  "-c", "core.quotepath=false",
  "-c", "core.fsmonitor=false",
  "-c", "core.untrackedCache=false",
  "-c", "gc.auto=0",
] as const

export type ShadowGitOptions = Readonly<{
  env?: NodeJS.ProcessEnv
  gitBin?: string
  captureTimeoutMs?: number
  restoreTimeoutMs?: number
  signal?: AbortSignal
}>

export type ShadowRestoreResult = Readonly<{
  restoredFiles: string[]
}>

/** 校验是否为合法的 Git tree SHA 字符串。 */
export function isValidSnapshotTree(value: unknown): value is string {
  return typeof value === "string" && TREE_HASH_PATTERN.test(value)
}

const repoQueues = new Map<string, Promise<void>>()

function withRepoLock<T>(shadowDir: string, operation: () => Promise<T>): Promise<T> {
  const previous = repoQueues.get(shadowDir) ?? Promise.resolve()
  const next = previous.then(operation, operation)
  const tail = next.then(() => undefined, () => undefined)
  repoQueues.set(shadowDir, tail)
  tail.finally(() => {
    if (repoQueues.get(shadowDir) === tail) {
      repoQueues.delete(shadowDir)
    }
  })
  return next
}

/**
 * 在独立 Shadow Git 裸仓库中拍摄工作区当前快照，返回不可变 tree SHA。
 * 无 git、超时或目录异常时返回 undefined，供调用方无缝降级到内存快照。
 */
export async function captureWorkspaceSnapshot(
  cwd: string,
  options: ShadowGitOptions = {},
): Promise<string | undefined> {
  const workTree = resolve(cwd)
  const env = options.env ?? process.env
  const gitBin = resolveGitBin(options, env)
  const timeoutMs = options.captureTimeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS
  const shadowDir = shadowSnapshotDir(workTree, env)

  return withRepoLock(shadowDir, async () => {
    try {
      options.signal?.throwIfAborted()
      const info = await stat(workTree)
      if (!info.isDirectory()) return undefined

      await ensureShadowRepo(shadowDir, env, gitBin, timeoutMs, options.signal)
      const indexFile = join(shadowDir, "index")
      await runGit(
        ["add", "-A"],
        { gitBin, env, shadowDir, workTree, indexFile, timeoutMs, signal: options.signal },
      )
      const treeHash = (
        await runGit(
          ["write-tree"],
          { gitBin, env, shadowDir, workTree, indexFile, timeoutMs, signal: options.signal },
        )
      ).trim()
      return isValidSnapshotTree(treeHash) ? treeHash : undefined
    } catch (error) {
      if (options.signal?.aborted) throw error
      return undefined
    }
  })
}

/**
 * 基于 diff-tree 将工作区精准还原至指定 baselineTree：
 * - M/D/T 路径通过临时索引 checkout-index 还原原字节与权限位；
 * - A 路径仅删除本轮新增文件并清理变空的父目录；
 * - 不执行 git clean，.env / node_modules / .git 等忽略内容完全不受影响。
 */
export async function restoreWorkspaceSnapshot(
  cwd: string,
  baselineTree: string,
  options: ShadowGitOptions = {},
): Promise<ShadowRestoreResult> {
  if (!isValidSnapshotTree(baselineTree)) {
    throw new Error(`Invalid snapshot tree hash: ${baselineTree}`)
  }

  const workTree = resolve(cwd)
  const env = options.env ?? process.env
  const gitBin = resolveGitBin(options, env)
  const timeoutMs = options.restoreTimeoutMs ?? DEFAULT_RESTORE_TIMEOUT_MS
  const shadowDir = shadowSnapshotDir(workTree, env)

  return withRepoLock(shadowDir, async () => {
    const indexFile = join(shadowDir, "index")

    // 确认基线 tree 对象仍然存在于影子仓库中。
    await runGit(
      ["cat-file", "-e", `${baselineTree}^{tree}`],
      { gitBin, env, shadowDir, workTree, indexFile, timeoutMs },
    )

    // 先拍下当前工作区快照，再按两棵树的精确 diff 还原。
    await runGit(
      ["add", "-A"],
      { gitBin, env, shadowDir, workTree, indexFile, timeoutMs },
    )
    const currentTree = (
      await runGit(
        ["write-tree"],
        { gitBin, env, shadowDir, workTree, indexFile, timeoutMs },
      )
    ).trim()

    if (currentTree === baselineTree) {
      return { restoredFiles: [] }
    }

    const diffRaw = await runGit(
      ["diff-tree", "-r", "--name-status", "--no-renames", "-z", baselineTree, currentTree],
      { gitBin, env, shadowDir, workTree, indexFile, timeoutMs },
    )
    const { toRestore, toDelete } = parseDiffTreeZ(diffRaw)

    // 先删除新增文件并回收空父目录，确保文件与目录同名替换时检出不冲突。
    for (const relPath of toDelete) {
      const fullPath = resolveInsideWorkTree(workTree, relPath)
      if (!fullPath) continue
      await unlink(fullPath).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      })
      await cleanupEmptyAncestors(fullPath, workTree)
    }

    if (toRestore.length > 0) {
      const tempIndex = join(shadowDir, `restore-${randomUUID()}.index`)
      try {
        await runGit(
          ["read-tree", baselineTree],
          { gitBin, env, shadowDir, workTree, indexFile: tempIndex, timeoutMs },
        )
        const stdin = Buffer.from(`${toRestore.join("\0")}\0`, "utf8")
        await runGit(
          ["checkout-index", "-f", "--stdin", "-z"],
          { gitBin, env, shadowDir, workTree, indexFile: tempIndex, timeoutMs, stdin },
        )
      } finally {
        await rm(tempIndex, { force: true }).catch(() => undefined)
      }
    }

    // 刷新持久索引，保持下一轮 Turn 快照的 lstat 缓存命中。
    await runGit(
      ["add", "-A"],
      { gitBin, env, shadowDir, workTree, indexFile, timeoutMs },
    ).catch(() => undefined)

    const restoredFiles = [...toRestore, ...toDelete]
      .map((relPath) => relPath.split("/").join(sep))
      .sort()
    return { restoredFiles }
  })
}

async function ensureShadowRepo(
  shadowDir: string,
  env: NodeJS.ProcessEnv,
  gitBin: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const headFile = join(shadowDir, "HEAD")
  if (!existsSync(headFile)) {
    await mkdir(shadowDir, { recursive: true })
    await runGit(["init", "--bare", "--quiet", shadowDir], {
      gitBin,
      env,
      timeoutMs,
      signal,
    })
  }
  const excludeFile = join(shadowDir, "info", "exclude")
  if (!existsSync(excludeFile) || !existsSync(join(shadowDir, ".zero-initialized"))) {
    await mkdir(join(shadowDir, "info"), { recursive: true })
    await writeFile(excludeFile, DEFAULT_SHADOW_EXCLUDES, "utf8")
    await writeFile(join(shadowDir, ".zero-initialized"), "1\n", "utf8")
  }
}

function parseDiffTreeZ(raw: string): { toRestore: string[]; toDelete: string[] } {
  const tokens = raw.split("\0")
  const toRestore: string[] = []
  const toDelete: string[] = []
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i]
    const filePath = tokens[i + 1]
    if (!status || !filePath) continue
    if (status === "A") {
      toDelete.push(filePath)
    } else if (status === "M" || status === "D" || status === "T") {
      toRestore.push(filePath)
    }
  }
  return { toRestore, toDelete }
}

function resolveInsideWorkTree(workTree: string, gitRelPath: string): string | undefined {
  const candidate = resolve(workTree, gitRelPath.split("/").join(sep))
  const rel = relative(workTree, candidate)
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return undefined
  }
  return candidate
}

async function cleanupEmptyAncestors(filePath: string, workTree: string): Promise<void> {
  let current = dirname(filePath)
  while (current !== workTree) {
    const rel = relative(workTree, current)
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      break
    }
    try {
      await rmdir(current)
    } catch {
      break
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
}

function resolveGitBin(options: ShadowGitOptions, env: NodeJS.ProcessEnv): string {
  const explicit = options.gitBin?.trim() || env.ZERO_SHADOW_GIT_BIN?.trim()
  return explicit || "git"
}

type RunGitOptions = Readonly<{
  gitBin: string
  env: NodeJS.ProcessEnv
  shadowDir?: string
  workTree?: string
  indexFile?: string
  timeoutMs: number
  stdin?: Buffer
  signal?: AbortSignal
}>

function runGit(args: readonly string[], options: RunGitOptions): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(options.signal.reason ?? new Error("Shadow git aborted"))
      return
    }

    const fullArgs: string[] = [...GIT_ISOLATION_FLAGS]
    if (options.shadowDir) {
      fullArgs.push("--git-dir", options.shadowDir)
    }
    if (options.workTree) {
      fullArgs.push("--work-tree", options.workTree)
    }
    fullArgs.push(...args)

    const childEnv: NodeJS.ProcessEnv = {
      ...options.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      ...(options.indexFile ? { GIT_INDEX_FILE: options.indexFile } : {}),
    }
    delete childEnv.GIT_DIR
    delete childEnv.GIT_WORK_TREE

    const child = spawn(options.gitBin, fullArgs, {
      ...(options.workTree ? { cwd: options.workTree } : {}),
      env: childEnv,
      stdio: [options.stdin ? "pipe" : "ignore", "pipe", "pipe"],
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let settled = false

    const cleanup = () => {
      clearTimeout(timer)
      options.signal?.removeEventListener("abort", onAbort)
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      child.kill("SIGKILL")
      rejectPromise(options.signal?.reason ?? new Error("Shadow git aborted"))
    }
    options.signal?.addEventListener("abort", onAbort, { once: true })

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      child.kill("SIGKILL")
      rejectPromise(new Error(`Shadow git timed out after ${options.timeoutMs}ms: git ${args[0] ?? ""}`))
    }, options.timeoutMs)

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk))
    child.on("error", (error) => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(error)
    })
    child.on("close", (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (code === 0) {
        resolvePromise(Buffer.concat(stdoutChunks).toString("utf8"))
      } else {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim()
        rejectPromise(new Error(`Shadow git exited with code ${code ?? -1}: ${stderr}`))
      }
    })

    if (options.stdin && child.stdin) {
      child.stdin.on("error", () => undefined)
      child.stdin.end(options.stdin)
    }
  })
}

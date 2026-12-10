export * as AntigravityIO from "./io.js"

import { Result } from "effect"
import { Readable, Writable } from "node:stream"
import { which } from "../../../../util/which.js"

// Everything that reaches outside opencode. Tests point `command` at a fake `agy`.
export interface Interface {
  // The executable and any arguments that come before `acp`, or undefined when Antigravity is not installed.
  // `binary` is the provider's own setting.
  readonly command: (binary?: string) => readonly string[] | undefined
  readonly env: () => Record<string, string | undefined>
}

export const real: Interface = {
  command: (binary) => {
    const found = binary || process.env.OPENCODE_AGY_PATH || which("agy") || which("antigravity")
    return found ? [found] : undefined
  },
  env: () => process.env,
}

const KILL_AFTER_MS = 2_000
// How long after agy exits its last output is still read
const CLOSE_GRACE_MS = 500
const STDERR_TAIL = 4_000

export async function start(input: {
  readonly command: readonly string[]
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: Record<string, string | undefined>
}) {
  // Loaded on first use, so no child process module is pulled in where opencode cannot spawn. cross-spawn also runs
  // the `.cmd` shims some installs put on PATH on Windows.
  const { default: launch } = await import("cross-spawn")
  const child = launch(input.command[0]!, [...input.command.slice(1), ...input.args], {
    cwd: input.cwd,
    env: input.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    // agy starts a harness and shells of its own. Its own process group lets all of them be stopped together.
    detached: process.platform !== "win32",
  })
  const stdin = child.stdin!
  const output = child.stdout!
  const errors = child.stderr!
  let stderr = ""
  errors.setEncoding("utf8")
  errors.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL)
  })
  // A write after the process exits fails with EPIPE, which the ACP connection reports as closed.
  stdin.on("error", () => {})
  const exited = new Promise<string>((resolve) => {
    child.once("error", (error) => resolve(error.message))
    child.once("exit", (code, signal) => {
      const status = signal ? `signal ${signal}` : `exit code ${code}`
      // A process agy started can hold the pipes open after it, and then `close` never comes.
      const grace = setTimeout(() => {
        output.destroy()
        errors.destroy()
        resolve(status)
      }, CLOSE_GRACE_MS)
      child.once("close", () => {
        clearTimeout(grace)
        resolve(status)
      })
    })
  })
  const signalAll = (signal: NodeJS.Signals) => {
    const pid = child.pid
    if (!pid) return
    if (process.platform !== "win32") return void Result.try(() => process.kill(-pid, signal))
    if (child.exitCode !== null || child.signalCode !== null) return
    launch("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () =>
      child.kill(signal),
    )
  }
  return {
    // Node's web stream types and the DOM ones the ACP SDK names differ only in their declarations.
    stdin: Writable.toWeb(stdin) as WritableStream<Uint8Array>,
    stdout: Readable.toWeb(output) as unknown as ReadableStream<Uint8Array>,
    stderr: () => stderr,
    exited,
    kill: async () => {
      stdin.end()
      signalAll("SIGTERM")
      const force = setTimeout(() => signalAll("SIGKILL"), KILL_AFTER_MS)
      await exited
      clearTimeout(force)
      // Whatever agy left behind in its group
      signalAll("SIGKILL")
    },
  }
}

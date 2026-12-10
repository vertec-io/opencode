import { AntigravityIO } from "@opencode/core/plugin/provider/antigravity/agy/io"
import { expect, test } from "bun:test"
import { eventually } from "../../../lib/eventually"
import { Effect, Result } from "effect"

const alive = (pid: number) => Result.isSuccess(Result.try(() => process.kill(pid, 0)))

// Windows has no process group to signal, and taskkill cannot find the children of a process that already exited.
test.skipIf(process.platform === "win32")(
  "an exit is seen and its children stopped while they hold the pipes",
  async () => {
    const agy = await AntigravityIO.start({
      command: [
        process.execPath,
        "-e",
        `const child = Bun.spawn({ cmd: ["sleep", "60"], stdout: "inherit", stderr: "inherit" })
       process.stdout.write(String(child.pid))
       child.unref()`,
      ],
      args: [],
      cwd: import.meta.dir,
      env: process.env,
    })
    const reader = agy.stdout.getReader()
    const child = Number(new TextDecoder().decode((await reader.read()).value))
    expect(await agy.exited).toBe("exit code 0")
    await agy.kill()
    await Effect.runPromise(
      eventually(
        Effect.sync(() => alive(child)),
        (running) => !running,
      ),
    )
  },
)

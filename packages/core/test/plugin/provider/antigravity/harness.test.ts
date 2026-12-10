import { AntigravityACP } from "@opencode/core/plugin/provider/antigravity/agy/acp"
import { AntigravityError } from "@opencode/core/plugin/provider/antigravity/agy/errors"
import { AntigravityProbe } from "@opencode/core/plugin/provider/antigravity/agy/probe"
import { AntigravityHarness } from "@opencode/core/plugin/provider/antigravity/tools/harness"
import { QuotaExceededError } from "@opencode/ai/effect"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { readdir, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { tmpdir } from "../../../fixture/tmpdir"
import { testEffect } from "../../../lib/effect"
import { eventually } from "../../../lib/eventually"
import { PluginTestLayer } from "../../fixture"
import type { Event } from "./fixtures/fake-agy"
import { TestAgy } from "./lib/fake"

const it = testEffect(PluginTestLayer)

const refused = (code: string) => Object.assign(new Error(code), { code })

describe("Antigravity harness agent", () => {
  it.live("stops the turn and says why when agy runs a tool of its own", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [
          {
            events: [
              { type: "native_tool", id: "n1", title: "Read file", kind: "read", finish: false },
              { type: "wait_for_cancel" },
            ],
          },
        ],
      })
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel()
      const failed = yield* Effect.flip(TestAgy.step(model, TestAgy.prompt("go")))
      expect(String(failed.cause)).toContain("ignored OpenCode's harness agent")
      yield* eventually(agy.requests("session/cancel"), (cancels) => cancels.length > 0)
    }),
  )

  const allowed: Event[] = [
    { type: "native_tool", id: "n1", title: "Run manage_task", kind: "other" },
    { type: "native_tool", id: "n2", title: "Run list_resources", kind: "search" },
    { type: "native_tool", id: "n3", title: "Run read_resource", kind: "read" },
    { type: "native_tool", id: "n4", title: "Run mcp_github_search", kind: "search" },
    { type: "text", text: "finished" },
  ]

  it.live("lets the tools agy always keeps and other MCP servers' tools run", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({ turns: [{ events: allowed }] })
      yield* TestAgy.addPlugin(agy.io)
      const parts = yield* TestAgy.step(yield* TestAgy.languageModel(), TestAgy.prompt("go"))
      expect(parts.filter((part) => part.type === "tool-result")).toHaveLength(4)
    }),
  )

  it.live("refuses an agy older than the oldest one verified", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({ version: "1.5.9" })
      const error = yield* Effect.flip(
        Effect.tryPromise({
          try: (signal) => AntigravityProbe.run(AntigravityACP.connection(agy.io, {})!, signal),
          catch: AntigravityError.from,
        }),
      )
      expect(error.message).toContain("1.5.28 or newer, but version 1.5.9 is installed")
    }),
  )

  test("carries on when another process wrote the agent file first", async () => {
    await using tmp = await tmpdir()
    const flags = await AntigravityHarness.args({
      root: tmp.path,
      rename: async (from, to) => {
        await rename(from, to)
        // Left behind as if this call's own file had not moved
        await writeFile(from, "")
        throw refused("EPERM")
      },
    })
    const directory = path.join(tmp.path, ".agents", "agents", AntigravityHarness.AGENT)
    expect(flags).toContain(tmp.path)
    expect(await readdir(directory)).toEqual(["agent.md"])
  })

  test("fails, leaving no temporary file, when the agent file cannot be written", async () => {
    await using tmp = await tmpdir()
    const written = AntigravityHarness.args({
      root: tmp.path,
      rename: async () => {
        throw refused("EACCES")
      },
    })
    await expect(written).rejects.toMatchObject({ code: "EACCES" })
    expect(await readdir(path.join(tmp.path, ".agents", "agents", AntigravityHarness.AGENT))).toEqual([])
  })
})

describe("Antigravity errors", () => {
  const failure = (message: string) => AntigravityError.from({ code: -32603, message })
  const quota = (error: Error) => "reason" in error && error.reason instanceof QuotaExceededError

  test("tells a spent quota or rate limit from errors that only mention one", () => {
    for (const message of [
      "429 from the API",
      "Quota exceeded",
      "You exceeded your quota",
      "rate_limit_exceeded",
      "RESOURCE_EXHAUSTED",
      "Too many requests",
    ])
      expect(quota(failure(message))).toBe(true)
    for (const message of ["failed to generate limit", "disk quota exhaustion check", "cannot open /srv/quota/file"])
      expect(quota(failure(message))).toBe(false)
  })
})

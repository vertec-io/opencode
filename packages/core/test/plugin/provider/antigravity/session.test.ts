import { Credential } from "@opencode/core/credential"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Bus } from "@opencode/core/bus"
import { Integration } from "@opencode/core/integration"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity/provider"
import { AntigravityIntegration } from "@opencode/core/plugin/provider/antigravity/integration"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionStore } from "@opencode/core/session/store"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { describe, expect } from "bun:test"
import { Context, Effect, Layer, Result } from "effect"
import { chmod } from "node:fs/promises"
import path from "node:path"
import { tempGlobalLayer } from "../../../fixture/global"
import { offlineModels } from "../../../fixture/models"
import { tmpdirScoped } from "../../../fixture/tmpdir"
import { testEffect } from "../../../lib/effect"
import { eventually } from "../../../lib/eventually"
import type { Scenario } from "./fixtures/fake-agy"
import { TestAgy } from "./lib/fake"

// The whole stack: built-in plugins, the session runner, OpenCode's tools and permissions, and a fake `agy`.
const it = testEffect(Layer.empty)

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  SessionRestart.node,
  LocationServiceMap.node,
  SessionStore.node,
  KV.node,
  Credential.node,
])

const harness = Effect.fnUntraced(function* (
  scenario: Scenario,
  permissions: { action: string; resource: string; effect: "allow" | "deny" | "ask" }[] = [],
) {
  const dir = yield* tmpdirScoped()
  const agy = yield* TestAgy.fake(scenario)
  // The built-in plugin takes the executable from the provider's settings.
  const windows = process.platform === "win32"
  const binary = path.join(dir.path, windows ? "agy.cmd" : "agy")
  const [bun, script] = agy.io.command()!
  const env = agy.io.env()
  yield* Effect.promise(async () => {
    await Bun.write(
      binary,
      windows
        ? `@set "FAKE_AGY_SCRIPT=${env.FAKE_AGY_SCRIPT}"\r\n@set "FAKE_AGY_LOG=${env.FAKE_AGY_LOG}"\r\n@"${bun}" "${script}" %*\r\n`
        : `#!/bin/sh\nFAKE_AGY_SCRIPT='${env.FAKE_AGY_SCRIPT}' FAKE_AGY_LOG='${env.FAKE_AGY_LOG}' exec '${bun}' '${script}' "$@"\n`,
    )
    await chmod(binary, 0o755)
    await Bun.write(path.join(dir.path, "marker.txt"), "LILAC-HERON\n")
    await Bun.write(
      path.join(dir.path, "opencode.json"),
      JSON.stringify({
        experimental: { antigravity_agent: true },
        providers: { antigravity: { settings: { binary } } },
      }),
    )
  })
  const scope = yield* Effect.scope
  const global = yield* Layer.buildWithScope(tempGlobalLayer, scope)
  const context = yield* Layer.buildWithScope(
    AppNodeBuilder.build(nodes, [
      Database.node.replace(Database.configured({ path: ":memory:" })),
      Global.node.replace(Layer.succeedContext(global)),
      offlineModels,
    ]),
    scope,
  )
  yield* Context.get(context, Credential.Service).create({
    integrationID: Integration.ID.make(AntigravityProvider.ID),
    value: Credential.External.make({
      type: "external",
      methodID: Integration.MethodID.make(AntigravityIntegration.METHOD_ID),
    }),
  })
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const services = Context.get(context, LocationServiceMap.Service).get(location)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(services))
  yield* eventually(Model.Service.use((models) => models.all()).pipe(Effect.provide(services)), (models) =>
    models.some((model) => model.providerID === AntigravityProvider.ID),
  )
  const sessions = Context.get(context, Session.Service)
  const session = yield* sessions.create({
    location,
    // A titled session makes no side call, which would run the scenario in another process.
    title: "Antigravity test",
    model: Model.Ref.make({ providerID: AntigravityProvider.ID, id: Model.ID.make("gemini-3-pro") }),
  })
  // The built-in plugin's processes outlive the location, so delete the session and wait for every fake to exit.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      yield* sessions.remove(session.id)
      yield* eventually(agy.entries, (entries) => entries.every((entry) => !entry.pid || !alive(entry.pid)))
    }).pipe(Effect.orDie),
  )
  if (permissions.length > 0) yield* sessions.setPermissions({ sessionID: session.id, permissions })
  const assistant = Effect.map(sessions.context(session.id), (messages) =>
    messages.flatMap((message) => (message.type === "assistant" ? message.content : [])),
  )
  const prompt = (text: string) => sessions.prompt({ sessionID: session.id, text })
  const run = (text: string) => prompt(text).pipe(Effect.andThen(sessions.wait(session.id)))
  const outcomes = Effect.map(agy.entries, (entries) =>
    entries.flatMap((entry) => (entry.event === "permission" ? [entry.outcome.optionId ?? entry.outcome.outcome] : [])),
  )
  const permission = <A, E>(use: (service: Permission.Interface) => Effect.Effect<A, E>) =>
    Permission.Service.use(use).pipe(Effect.provide(services))
  // The login check opens a session too, but without OpenCode's tools.
  const chats = Effect.map(agy.requests("session/new"), (all) => all.filter((params) => params.mcpServers.length > 0))
  return { agy, sessions, session, assistant, prompt, run, outcomes, permission, chats }
})

const alive = (pid: number) => Result.isSuccess(Result.try(() => process.kill(pid, 0)))

const shell: Scenario = {
  turns: [
    {
      events: [
        {
          type: "native_tool",
          id: "native-1",
          title: "Run command",
          kind: "execute",
          rawInput: { CommandLine: "echo hi" },
          output: "hi",
          permission: true,
        },
        { type: "text", text: "after" },
      ],
    },
  ],
}

describe("Antigravity sessions", () => {
  it.live("runs OpenCode's own tool for agy and hands the result back to the same turn", () =>
    Effect.gen(function* () {
      const test = yield* harness({
        turns: [
          {
            events: [
              { type: "text", text: "reading" },
              { type: "mcp_tool", name: "read", arguments: { path: "marker.txt" } },
              { type: "text", text: "done" },
            ],
          },
        ],
      })
      yield* test.run("Read marker.txt")
      const content = yield* test.assistant
      expect(content.flatMap((part) => (part.type === "text" ? [part.text] : []))).toEqual(["reading", "done"])
      const tools = content.flatMap((part) => (part.type === "tool" ? [part] : []))
      expect(tools).toHaveLength(1)
      expect(tools[0]).toMatchObject({ name: "read", state: { status: "completed" } })
      const result = (yield* test.agy.entries).find((entry) => entry.event === "mcp_tool")?.result
      expect(result.isError).toBe(false)
      expect(JSON.stringify(result.content)).toContain("LILAC-HERON")
      expect(yield* test.chats).toHaveLength(1)
    }),
  )

  it.live("shows agy's own tools as already run, and replays nothing on the next message", () =>
    Effect.gen(function* () {
      const test = yield* harness(shell)
      yield* test.run("go")
      const tool = (yield* test.assistant).find((part) => part.type === "tool")
      expect(tool).toMatchObject({
        name: "antigravity_execute",
        executed: true,
        state: { status: "completed", input: { CommandLine: "echo hi" } },
      })
      expect(yield* test.outcomes).toEqual(["allow_once"])
      yield* test.run("again")
      const chat = (yield* test.agy.requests("session/prompt")).filter((params) =>
        params.prompt.some((block: { text?: string }) => block.text === "again"),
      )
      expect(chat.map((params) => params.prompt)).toEqual([[{ type: "text", text: "again" }]])
    }),
  )

  it.live("rejects agy's tool when a permission rule denies it", () =>
    Effect.gen(function* () {
      const test = yield* harness(shell, [{ action: "shell", resource: "*", effect: "deny" }])
      yield* test.run("go")
      expect(yield* test.outcomes).toEqual(["reject_once"])
      expect((yield* test.assistant).find((part) => part.type === "tool")).toMatchObject({
        state: { status: "error" },
      })
    }),
  )

  it.live("does not let a rule for one command allow another chained to it", () =>
    Effect.gen(function* () {
      const test = yield* harness(
        {
          turns: [
            {
              events: [
                {
                  type: "native_tool",
                  id: "native-1",
                  title: "Run command",
                  kind: "execute",
                  rawInput: { CommandLine: "echo hi && rm -rf x" },
                  permission: true,
                },
              ],
            },
          ],
        },
        [
          { action: "shell", resource: "*", effect: "allow" },
          { action: "shell", resource: "rm *", effect: "deny" },
        ],
      )
      yield* test.run("go")
      expect(yield* test.outcomes).toEqual(["reject_once"])
    }),
  )

  for (const reply of ["once", "reject"] as const) {
    it.live(`asks the user about agy's tool, who replies ${reply}`, () =>
      Effect.gen(function* () {
        const test = yield* harness(shell, [{ action: "shell", resource: "*", effect: "ask" }])
        yield* test.prompt("go")
        const [asked] = yield* eventually(
          test.permission((service) => service.list()),
          (requests) => requests.length > 0,
        )
        expect(asked).toMatchObject({ action: "shell", resources: ["echo hi"], sessionID: test.session.id })
        yield* test.permission((service) => service.reply({ requestID: asked!.id, reply }))
        yield* test.sessions.wait(test.session.id)
        expect(yield* test.outcomes).toEqual([reply === "once" ? "allow_once" : "reject_once"])
        // A plain rejection also ends agy's turn.
        const cancels = yield* test.agy.requests("session/cancel")
        expect(cancels).toHaveLength(reply === "once" ? 0 : 1)
      }),
    )
  }

  it.live("interrupting the session cancels agy's turn and the next message continues it", () =>
    Effect.gen(function* () {
      const test = yield* harness({
        turns: [
          { events: [{ type: "text", text: "started" }, { type: "wait_for_cancel" }] },
          { events: [{ type: "text", text: "continued" }] },
        ],
      })
      yield* test.prompt("go")
      yield* eventually(test.agy.entries, (entries) => entries.some((entry) => entry.sent === "session/update"))
      yield* test.sessions.interrupt(test.session.id)
      yield* test.sessions.wait(test.session.id).pipe(Effect.ignore)
      yield* eventually(test.agy.requests("session/cancel"), (cancels) => cancels.length === 1)

      yield* test.run("carry on")
      expect((yield* test.assistant).findLast((part) => part.type === "text")).toMatchObject({ text: "continued" })
      expect(yield* test.chats).toHaveLength(1)
      expect((yield* test.agy.requests("session/prompt")).at(-1)?.prompt).toEqual([{ type: "text", text: "carry on" }])
    }),
  )
})

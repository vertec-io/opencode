import type { LanguageModelV3Prompt } from "@ai-sdk/provider"
import { AIError } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Environment } from "@opencode/core/environment/index"
import { Integration } from "@opencode/core/integration"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { AntigravityError } from "@opencode/core/plugin/provider/antigravity/agy/errors"
import type { AntigravityIO } from "@opencode/core/plugin/provider/antigravity/agy/io"
import { ID, make } from "@opencode/core/plugin/provider/antigravity/index"
import { AntigravityRequestKind } from "@opencode/core/plugin/provider/antigravity/language-model/request-kind"
import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity/provider"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { eventually } from "../../../lib/eventually"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"
import { TestAgy } from "./lib/fake"

const it = testEffect(PluginTestLayer)
const integrationID = Integration.ID.make(AntigravityProvider.ID)

const storage = Effect.gen(function* () {
  return PluginHost.storage(yield* KV.Service, ID)
})

const connectionStatus = Effect.gen(function* () {
  const integrations = yield* Integration.Service
  return (yield* integrations.get(integrationID))?.connections[0]?.status
})

const signedOut = { auth: "required" as const }

// Counts how often the plugin looks for `agy`, which it does before every start.
function counted(io: AntigravityIO.Interface) {
  const count = { commands: 0 }
  return {
    count,
    io: {
      ...io,
      command: (binary?: string) => {
        count.commands++
        return io.command(binary)
      },
    },
  }
}

describe("AntigravityAgentPlugin", () => {
  it.live("skips where opencode cannot start local processes", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io).pipe(Effect.provideService(Environment.Service, Environment.bare()))
      const providers = yield* Provider.Service
      const integrations = yield* Integration.Service
      expect(yield* providers.get(AntigravityProvider.ID)).toBeUndefined()
      expect(yield* integrations.get(integrationID)).toBeUndefined()
    }),
  )

  it.live("does nothing while its flag is off", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      const io = counted(agy.io)
      yield* TestAgy.connect
      const host = yield* PluginHost.make(yield* Plugin.Service, ID)
      yield* make(io.io).effect(host)
      const providers = yield* Provider.Service
      const integrations = yield* Integration.Service
      expect(yield* providers.get(AntigravityProvider.ID)).toBeUndefined()
      expect(yield* integrations.get(integrationID)).toBeUndefined()
      expect(io.count.commands).toBe(0)
    }),
  )

  it.live("connecting lists agy's models with their thought levels as variants, without a model call", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      const io = counted(agy.io)
      yield* TestAgy.addPlugin(io.io)
      expect(yield* TestAgy.models).toEqual([])
      expect(io.count.commands).toBe(0)

      yield* TestAgy.connect
      const models = yield* eventually(TestAgy.models, (models) => models.length > 0)
      expect(models.map((model) => String(model.id))).toEqual(["gemini-3-pro", "gemini-3-flash"])
      expect(models.map((model) => model.name)).toEqual(["Gemini 3 Pro", "Gemini 3 Flash"])
      expect(models[1]?.variants).toEqual(
        ["low", "medium", "high"].map((effort) => ({ id: Model.VariantID.make(effort), settings: { effort } })),
      )
      expect(models[1]?.family).toBe(Model.Family.make("gemini-flash"))
      expect(yield* (yield* storage).get("models")).toHaveProperty("models.length", 2)
      expect(yield* agy.requests("session/prompt")).toEqual([])
      expect(yield* connectionStatus).toBeUndefined()
    }),
  )

  it.live("lists models an agent sends only in the unstable models field", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({ useModelsField: "only" })
      yield* TestAgy.addPlugin(agy.io)
      yield* TestAgy.connect
      const models = yield* eventually(TestAgy.models, (models) => models.length > 0)
      expect(models.map((model) => String(model.id))).toEqual(["gemini-3-pro", "gemini-3-flash"])
      yield* TestAgy.step(yield* TestAgy.languageModel("gemini-3-flash"), TestAgy.prompt("hi"))
      expect(yield* agy.requests("session/set_model")).toContainEqual(
        expect.objectContaining({ modelId: "gemini-3-flash" }),
      )
    }),
  )

  it.live("starts with the saved list without running agy", () =>
    Effect.gen(function* () {
      yield* (yield* storage).set("models", {
        models: [{ id: "saved", name: "Saved", efforts: ["high"], contextWindow: 200_000 }],
      })
      yield* TestAgy.connect
      const agy = yield* TestAgy.fake()
      const io = counted(agy.io)
      yield* TestAgy.addPlugin(io.io)
      expect((yield* TestAgy.models).map((model) => String(model.id))).toEqual(["saved"])
      // Checks run one at a time, so a startup check would be counted before the one that reconnecting causes.
      yield* TestAgy.connect
      yield* eventually(TestAgy.models, (models) => models.length > 1)
      expect(io.count.commands).toBe(1)
    }),
  )

  it.live("a chat that starts refreshes the saved model list", () =>
    Effect.gen(function* () {
      yield* (yield* storage).set("models", { models: [{ id: "gemini-3-pro", name: "Old", efforts: [] }] })
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io)
      yield* TestAgy.step(yield* TestAgy.languageModel(), TestAgy.prompt("hi"))
      const store = yield* storage
      const saved = yield* eventually(store.get("models"), (saved) => JSON.stringify(saved).includes("Flash"))
      expect(saved).toMatchObject({ models: [{ name: "Gemini 3 Pro" }, { name: "Gemini 3 Flash" }] })
    }),
  )
})

describe("AntigravityAgentPlugin errors", () => {
  it.live("a missing binary asks the user to install it, and fails a chat with the same message", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin({ ...agy.io, command: () => undefined })
      yield* TestAgy.connect
      const status = yield* eventually(connectionStatus, (status) => status !== undefined)
      expect(status).toMatchObject({
        status: "needs_auth",
        message: expect.stringContaining("Antigravity CLI (agy) not found"),
        url: "https://antigravity.google",
      })
      const model = yield* TestAgy.languageModel()
      const error = yield* TestAgy.step(model, TestAgy.prompt("hi")).pipe(Effect.flip)
      expect(String(error.cause)).toContain("Antigravity CLI (agy) not found")
    }),
  )

  it.live("a binary that cannot be started is reported", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin({ ...agy.io, command: () => ["/does/not/exist/agy"] })
      const model = yield* TestAgy.languageModel()
      const error = yield* TestAgy.step(model, TestAgy.prompt("hi")).pipe(Effect.flip)
      expect(String(error.cause)).toContain("Antigravity CLI stopped")
    }),
  )

  it.live("being signed out asks the user to run agy login", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake(signedOut)
      yield* TestAgy.addPlugin(agy.io)
      yield* TestAgy.connect
      const status = yield* eventually(connectionStatus, (status) => status !== undefined)
      expect(status).toMatchObject({ status: "needs_auth", message: expect.stringContaining("agy login") })
      const model = yield* TestAgy.languageModel()
      const error = yield* TestAgy.step(model, TestAgy.prompt("hi")).pipe(Effect.flip)
      expect(String(error.cause)).toContain("Run `agy login`")
      // It tried the saved sign-in before giving up.
      expect(yield* agy.requests("authenticate")).toContainEqual({ methodId: "oauth-personal" })
    }),
  )

  it.effect("a sign-in blocked for lack of a browser asks the user to run agy login", () =>
    Effect.sync(() => {
      const error = { code: -32603, message: "No browser is available here (no graphical display). Run it elsewhere." }
      expect(AntigravityError.opening(error)).toBeInstanceOf(AntigravityError.AuthRequired)
      expect(AntigravityError.from(error)).toBeInstanceOf(AntigravityError.AuthRequired)
    }),
  )

  it.live("an unreachable local harness is explained", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({ auth: "harness_unreachable" })
      yield* TestAgy.addPlugin(agy.io)
      yield* TestAgy.connect
      const status = yield* eventually(connectionStatus, (status) => status !== undefined)
      expect(status).toMatchObject({ message: expect.stringContaining("local harness") })
      const model = yield* TestAgy.languageModel()
      const error = yield* TestAgy.step(model, TestAgy.prompt("hi")).pipe(Effect.flip)
      expect(String(error.cause)).toContain("Its local runtime may be unreachable")
    }),
  )

  it.live("a rate limited prompt fails as spent quota, which is not retried", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [{ error: { code: -32603, message: "Internal error", data: "429 RESOURCE_EXHAUSTED" } }],
      })
      yield* TestAgy.addPlugin(agy.io)
      const error = yield* TestAgy.step(yield* TestAgy.languageModel(), TestAgy.prompt("one")).pipe(Effect.flip)
      expect(error.cause).toBeInstanceOf(AIError)
      expect(error.cause).toMatchObject({
        reason: { _tag: "QuotaExceeded", message: "Antigravity: Internal error: 429 RESOURCE_EXHAUSTED" },
      })
    }),
  )

  it.live("a failed turn reports agy's error and the next message replays the history", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({ turns: [{ error: { code: -32603, message: "boom" } }] })
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel()
      const error = yield* TestAgy.step(model, TestAgy.prompt("one")).pipe(Effect.flip)
      expect(String(error.cause)).toContain("boom")
      expect(yield* (yield* storage).get("sessions/ses_a")).toBeUndefined()

      yield* agy.write({})
      yield* TestAgy.step(model, [
        ...TestAgy.prompt("one"),
        { role: "assistant", content: [{ type: "text", text: "partial" }] },
        { role: "user", content: [{ type: "text", text: "two" }] },
      ])
      expect(yield* agy.requests("session/new")).toHaveLength(2)
      const asked = (yield* agy.requests("session/prompt")).at(-1)?.prompt
      expect(asked).toContainEqual({ type: "text", text: "one" })
      expect(asked.at(-1)).toEqual({ type: "text", text: "two" })
    }),
  )
})

describe("AntigravityAgentPlugin chat", () => {
  it.live("streams reasoning and text, maps usage, and selects the model and thought level", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [
          {
            events: [
              { type: "thought", text: "Think" },
              { type: "text", text: "Hello " },
              { type: "text", text: "there" },
              { type: "usage", used: 42, size: 1000 },
            ],
          },
        ],
      })
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel("gemini-3-flash")
      const parts = yield* TestAgy.step(model, TestAgy.prompt("hi"), { effort: "low" })
      expect(TestAgy.text(parts, "reasoning-delta")).toBe("Think")
      expect(TestAgy.text(parts)).toBe("Hello there")
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
        usage: { inputTokens: { total: 42 } },
      })
      expect(
        (yield* agy.requests("session/set_config_option")).map((params) => [params.configId, params.value]),
      ).toEqual([
        ["model", "gemini-3-flash"],
        ["thought_level", "low"],
      ])
      const [created] = yield* agy.requests("session/new")
      expect(created._meta.antigravity.systemPrompt.append).toContain("Antigravity harness")
      expect(created.mcpServers).toMatchObject([{ type: "http", name: "opencode" }])
      expect(new URL(created.mcpServers[0].url).hostname).toBe("127.0.0.1")
      const [asked] = yield* agy.requests("session/prompt")
      expect(asked.prompt).toEqual([{ type: "text", text: "hi" }])
    }),
  )

  it.live("an MCP call ends the step and its result continues the same agy turn", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [
          {
            events: [
              { type: "mcp_tool", name: "lookup", arguments: { key: "a" } },
              { type: "text", text: "done" },
            ],
          },
        ],
      })
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel()
      const prompt = TestAgy.prompt("look it up")
      const first = yield* TestAgy.step(model, prompt)
      const call = first.find((part) => part.type === "tool-call")
      if (call?.type !== "tool-call") throw new Error("Expected a tool call")
      expect(first.filter((part) => part.type === "tool-call")).toHaveLength(1)
      expect(call).toMatchObject({ toolName: "lookup", input: '{"key":"a"}' })
      expect(call.providerExecuted).toBeUndefined()
      expect(first.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })

      const next: LanguageModelV3Prompt = [
        ...prompt,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "lookup", input: { key: "a" } }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: call.toolCallId,
              toolName: "lookup",
              output: { type: "text", value: "LILAC-HERON" },
            },
          ],
        },
      ]
      expect(TestAgy.text(yield* TestAgy.step(model, next))).toBe("done")
      expect(yield* agy.requests("session/prompt")).toHaveLength(1)
      expect((yield* agy.entries).find((entry) => entry.event === "mcp_tool")?.result).toMatchObject({
        content: [{ type: "text", text: "LILAC-HERON" }],
        isError: false,
      })
    }),
  )

  it.live("aborting a request cancels agy's turn, and the session keeps working", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [
          { events: [{ type: "text", text: "started" }, { type: "wait_for_cancel" }] },
          { events: [{ type: "text", text: "continued" }] },
        ],
      })
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel()
      const abort = new AbortController()
      const request = TestAgy.step(model, TestAgy.prompt("hi"), { signal: abort.signal }).pipe(Effect.exit)
      yield* Effect.all(
        [
          request,
          eventually(agy.entries, (entries) => entries.some((entry) => entry.sent === "session/update")).pipe(
            Effect.andThen(Effect.sync(() => abort.abort())),
          ),
        ],
        { concurrency: 2 },
      )
      yield* eventually(agy.requests("session/cancel"), (cancels) => cancels.length === 1)
      const parts = yield* TestAgy.step(model, [
        ...TestAgy.prompt("hi"),
        { role: "assistant", content: [{ type: "text", text: "started" }] },
        { role: "user", content: [{ type: "text", text: "carry on" }] },
      ])
      expect(TestAgy.text(parts)).toBe("continued")
      expect(yield* agy.requests("session/new")).toHaveLength(1)
      expect((yield* agy.requests("session/prompt")).at(-1)?.prompt).toEqual([{ type: "text", text: "carry on" }])
    }),
  )

  it.live("reports agy's tool in the step where it finishes, after OpenCode's tool boundary", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [
          {
            events: [
              { type: "native_tool", id: "n1", title: "Run command", kind: "other", finish: false },
              { type: "mcp_tool", name: "lookup", arguments: { key: "a" } },
              { type: "finish_tool", id: "n1", output: "exit 1", status: "failed" },
              { type: "text", text: "done" },
            ],
          },
        ],
      })
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel()
      const prompt = TestAgy.prompt("go")
      const first = yield* TestAgy.step(model, prompt)
      const call = first.find((part) => part.type === "tool-call")
      if (call?.type !== "tool-call") throw new Error("Expected a tool call")
      expect(first.flatMap((part) => (part.type === "tool-call" ? [part.toolName] : []))).toEqual(["lookup"])
      expect(first.some((part) => part.type === "tool-result")).toBe(false)

      const parts = yield* TestAgy.step(model, [
        ...prompt,
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "lookup", input: { key: "a" } }],
        },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: call.toolCallId,
              toolName: "lookup",
              output: { type: "text", value: "found" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "see this" },
            { type: "file", mediaType: "image/png", data: "aW1hZ2U=" },
          ],
        },
      ])
      expect(parts.find((part) => part.type === "tool-result")).toMatchObject({
        toolCallId: "n1",
        result: "exit 1",
        isError: true,
      })
      // What the user sent meanwhile reaches agy with the tool result, attachments included.
      expect((yield* agy.entries).find((entry) => entry.event === "mcp_tool")?.result.content).toEqual([
        { type: "text", text: "found" },
        { type: "text", text: "The user sent this while the tool ran:\nsee this" },
        { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
      ])
    }),
  )

  it.live("going back to the default variant restores agy's own thought level", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel()
      yield* TestAgy.step(model, TestAgy.prompt("one"), { effort: "low" })
      yield* TestAgy.step(model, [
        ...TestAgy.prompt("one"),
        { role: "assistant", content: [{ type: "text", text: "Hello from fake agy" }] },
        { role: "user", content: [{ type: "text", text: "two" }] },
      ])
      expect(
        (yield* agy.requests("session/set_config_option")).map((params) => [params.configId, params.value]),
      ).toEqual([
        ["thought_level", "low"],
        ["thought_level", "high"],
      ])
    }),
  )

  for (const method of ["session/resume", "session/load"] as const) {
    it.live(`after a restart, continues the saved agy session with ${method}`, () =>
      Effect.gen(function* () {
        const agy = yield* TestAgy.fake({ resume: method === "session/resume" })
        const registry = yield* TestAgy.addPlugin(agy.io)
        const model = yield* TestAgy.languageModel()
        const first = TestAgy.prompt("Remember COPPER-OTTER.")
        const reply = TestAgy.text(yield* TestAgy.step(model, first))
        const saved = yield* (yield* storage).get("sessions/ses_a")
        yield* registry.close()

        const parts = yield* TestAgy.step(model, [
          ...first,
          { role: "assistant", content: [{ type: "text", text: reply }] },
          { role: "user", content: [{ type: "text", text: "again" }] },
        ])
        // The replayed history of session/load is not part of the reply.
        expect(TestAgy.text(parts)).toBe(reply)
        expect(saved).toMatchObject({ sessionID: expect.stringContaining("fake-session-") })
        expect(yield* agy.requests(method)).toMatchObject(
          [saved as { sessionID: string }].map((record) => ({
            sessionId: record.sessionID,
          })),
        )
        expect(yield* agy.requests("session/new")).toHaveLength(1)
        expect((yield* agy.requests("session/prompt")).at(-1)?.prompt).toEqual([{ type: "text", text: "again" }])
      }),
    )
  }

  it.live("a changed history starts a new agy session with a transcript", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel()
      yield* TestAgy.step(model, TestAgy.prompt("one"))
      yield* TestAgy.step(model, [
        { role: "user", content: [{ type: "text", text: "edited" }] },
        { role: "assistant", content: [{ type: "text", text: "reply" }] },
        { role: "user", content: [{ type: "text", text: "two" }] },
      ])
      expect(yield* agy.requests("session/new")).toHaveLength(2)
      const asked = (yield* agy.requests("session/prompt")).at(-1)?.prompt
      expect(asked[0].text).toStartWith("<conversation-checkpoint>")
      expect(asked.at(-1)).toEqual({ type: "text", text: "two" })
    }),
  )

  it.live("side calls run without tools and save nothing", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake({
        turns: [{ events: [{ type: "native_tool", id: "n1", title: "Run", kind: "other", permission: true }] }],
      })
      yield* TestAgy.addPlugin(agy.io)
      const model = yield* TestAgy.languageModel()
      yield* TestAgy.step(model, TestAgy.prompt("title"), { kind: "title" })
      expect((yield* agy.requests("session/new"))[0].mcpServers).toEqual([])
      expect((yield* agy.entries).find((entry) => entry.event === "permission")?.outcome).toEqual({
        outcome: "selected",
        optionId: "reject_once",
      })
      expect((yield* (yield* storage).scan({ prefix: "sessions/" })).entries).toEqual([])
    }),
  )

  it.live("deleting a session removes what was saved for it", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io)
      const location = yield* Location.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ location: { directory: location.directory } })
      yield* TestAgy.step(yield* TestAgy.languageModel(), TestAgy.prompt("hi"), { sessionID: session.id })
      const store = yield* storage
      expect(yield* store.get(`sessions/${session.id}`)).toBeDefined()
      yield* sessions.remove(session.id)
      yield* eventually(store.scan({ prefix: "sessions/" }), (saved) => saved.entries.length === 0)
    }),
  )

  it.live("tags requests by kind and never retries a turn", () =>
    Effect.gen(function* () {
      const agy = yield* TestAgy.fake()
      yield* TestAgy.addPlugin(agy.io)
      const hooks = yield* PluginHooks.Service
      const location = yield* Location.Service
      const sessions = yield* Session.Service
      const session = yield* sessions.create({ location: { directory: location.directory } })
      const model = Model.Ref.make({ providerID: AntigravityProvider.ID, id: Model.ID.make("gemini-3-pro") })
      const base = { sessionID: session.id, agent: Agent.ID.make("build"), model }
      const request = yield* hooks.trigger("session", "model.request", {
        ...base,
        kind: "title",
        headers: {},
      })
      expect(request.headers).toEqual({ [AntigravityRequestKind.HEADER]: "title" })
      const retry = yield* hooks.trigger("session", "retry", {
        ...base,
        error: { type: "provider", message: "overloaded" },
        attempt: 1,
        decision: { retry: true, delay: 1000 },
      })
      expect(retry.decision).toEqual({ retry: false })
    }),
  )
})

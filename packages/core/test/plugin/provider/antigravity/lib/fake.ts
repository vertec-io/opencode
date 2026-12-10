export * as TestAgy from "./fake"

import type {
  LanguageModelV3,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import { AISDK } from "@opencode/core/aisdk"
import { Credential } from "@opencode/core/credential"
import { Flag } from "@opencode/core/flag"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import type { AntigravityIO } from "@opencode/core/plugin/provider/antigravity/agy/io"
import { AntigravitySessions } from "@opencode/core/plugin/provider/antigravity/agy/sessions"
import { ID, make } from "@opencode/core/plugin/provider/antigravity/index"
import { AntigravityIntegration } from "@opencode/core/plugin/provider/antigravity/integration"
import { AntigravityRequestKind } from "@opencode/core/plugin/provider/antigravity/language-model/request-kind"
import { AntigravityProvider } from "@opencode/core/plugin/provider/antigravity/provider"
import { Provider } from "@opencode/core/provider"
import { Context, Effect, Layer } from "effect"
import path from "node:path"
import { tmpdirScoped } from "../../../../fixture/tmpdir"
import type { Scenario } from "../fixtures/fake-agy"

export const FIXTURE = path.join(import.meta.dir, "../fixtures/fake-agy.ts")

// A fake `agy` whose scenario can change between processes, with the log of what it received.
export const fake = Effect.fn(function* (scenario?: Scenario) {
  const tmp = yield* tmpdirScoped()
  const script = path.join(tmp.path, "scenario.json")
  const log = path.join(tmp.path, "agy.jsonl")
  const write = (next: Scenario) => Effect.promise(() => Bun.write(script, JSON.stringify(next)))
  yield* write(scenario ?? {})
  const io: AntigravityIO.Interface = {
    command: () => [process.execPath, FIXTURE],
    env: () => ({ ...process.env, FAKE_AGY_SCRIPT: script, FAKE_AGY_LOG: log }),
  }
  const entries = Effect.promise(async () => {
    const file = Bun.file(log)
    if (!(await file.exists())) return []
    return (await file.text())
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  })
  // The login check runs its own process in a scratch folder, in the background. Its requests are left out.
  const requests = (method: string) =>
    Effect.map(entries, (all) => {
      const scratch = (cwd: string | undefined) => !!cwd && path.basename(cwd).startsWith("opencode-antigravity-")
      const probes = new Set(all.filter((e) => e.event === "session" && scratch(e.cwd)).map((e) => e.sessionId))
      return all
        .filter((entry) => entry.method === method)
        .map((entry) => entry.params)
        .filter((params) => !scratch(params.cwd) && !probes.has(params.sessionId))
    })
  return { io, log, write, entries, requests }
})

// The registry outlives the plugin's scope in opencode, so each test closes its own, as an exiting opencode would.
export const addPlugin = Effect.fn(function* (io: AntigravityIO.Interface) {
  const registry = AntigravitySessions.registry()
  yield* Effect.addFinalizer(() => registry.close())
  const host = yield* PluginHost.make(yield* Plugin.Service, ID)
  const flags = Context.get(yield* Layer.build(Flag.testLayer([], { overrides: "antigravity_agent" })), Flag.Service)
  yield* make(io, registry).effect(host).pipe(Effect.provideService(Flag.Service, flags))
  return registry
})

export const connect = Effect.gen(function* () {
  const credentials = yield* Credential.Service
  return yield* credentials.create({
    integrationID: Integration.ID.make(AntigravityProvider.ID),
    value: Credential.External.make({
      type: "external",
      methodID: Integration.MethodID.make(AntigravityIntegration.METHOD_ID),
    }),
  })
})

export const models = Effect.gen(function* () {
  const service = yield* Model.Service
  return (yield* service.all()).filter((model) => model.providerID === AntigravityProvider.ID)
})

export const languageModel = Effect.fn(function* (modelID = "gemini-3-pro") {
  const aisdk = yield* AISDK.Service
  const sdk = yield* aisdk.runSDK({
    model: Model.Info.make({
      ...Model.Info.default(AntigravityProvider.ID, Model.ID.make(modelID)),
      modelID: Model.ID.make(modelID),
      package: Provider.aisdk(AntigravityProvider.PACKAGE),
    }),
    package: AntigravityProvider.PACKAGE,
    options: {},
  })
  return sdk.sdk.languageModel(modelID) as LanguageModelV3
})

export const tools: LanguageModelV3FunctionTool[] = [
  {
    type: "function",
    name: "lookup",
    description: "Look up a fixture marker by key.",
    inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
  },
]

export function prompt(text: string): LanguageModelV3Prompt {
  return [
    { role: "system", content: "You are a concise test assistant." },
    { role: "user", content: [{ type: "text", text }] },
  ]
}

export async function collect(stream: ReadableStream<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

export const step = (
  model: LanguageModelV3,
  prompt: LanguageModelV3Prompt,
  options: { sessionID?: string; kind?: string; effort?: string; signal?: AbortSignal } = {},
) =>
  Effect.tryPromise(async () => {
    const result = await model.doStream({
      prompt,
      tools,
      abortSignal: options.signal,
      headers: {
        [AntigravityRequestKind.SESSION_HEADER]: options.sessionID ?? "ses_a",
        [AntigravityRequestKind.HEADER]: options.kind ?? "primary",
      },
      providerOptions: options.effort ? { [AntigravityProvider.ID]: { effort: options.effort } } : undefined,
    })
    return collect(result.stream)
  })

export function text(
  parts: readonly LanguageModelV3StreamPart[],
  type: "text-delta" | "reasoning-delta" = "text-delta",
) {
  return parts.flatMap((part) => (part.type === type ? [part.delta] : [])).join("")
}

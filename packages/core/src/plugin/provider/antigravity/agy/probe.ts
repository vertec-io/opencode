export * as AntigravityProbe from "./probe.js"

import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { AntigravityACP } from "./acp.js"

export interface Model {
  readonly id: string
  readonly name: string
  readonly efforts: readonly string[]
  readonly contextWindow?: number
}

export interface Result {
  readonly version: string | undefined
  readonly models: readonly Model[]
  // When every model was last looked at; absent for a check cut short
  readonly checkedAt?: number
}

const DISCOVERY_TIMEOUT_MS = 30_000
// agy sends a model's context window in a usage_update a few milliseconds after the request that selected it, and
// sends none when the window stays the same.
const USAGE_WAIT_MS = 1_000

export function models(state: AntigravityACP.SessionState) {
  const option = AntigravityACP.select(state, "model")
  if (option) return option.options.map((item) => ({ id: item.value, name: item.name }))
  return (state.models?.availableModels ?? []).map((item) => ({ id: item.modelId, name: item.name ?? item.modelId }))
}

export const efforts = (state: AntigravityACP.SessionState) =>
  AntigravityACP.select(state, "thought_level")?.options.map((item) => item.value) ?? []

// The context window agy last reported
function windows(waitMs: number) {
  const seen: { size?: number; count: number; wake?: () => void } = { count: 0 }
  return {
    seen,
    update(size: number) {
      if (size <= 0) return
      seen.size = size
      seen.count++
      seen.wake?.()
    },
    // Resolves once an update later than the first `count` arrives, or after `waitMs`.
    after(count: number) {
      if (seen.count > count) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs)
        seen.wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    },
  }
}

const LIST_TIMEOUT_MS = 15_000

// Whether this agy is still `version` and signed in. Unlike `run`, it opens no session, which agy would save as an
// empty conversation. False means `run` has to look again.
export async function check(connection: AntigravityACP.Connection, version: string, signal?: AbortSignal) {
  const cwd = os.tmpdir()
  const agy = await AntigravityACP.connect({
    connection,
    cwd,
    signal,
    client: { sessionUpdate: () => {}, requestPermission: () => ({ outcome: { outcome: "cancelled" } }) },
  })
  try {
    if (agy.init.agentInfo?.version !== version || !agy.init.agentCapabilities?.sessionCapabilities?.list) return false
    // Listing needs the sign-in.
    return await AntigravityACP.within(agy.alive(agy.agent.listSessions({ cwd })), LIST_TIMEOUT_MS, "").then(
      () => true,
      () => false,
    )
  } finally {
    await agy.kill()
  }
}

// Opens a session in an empty folder and sends no prompt, so no model call is made.
export async function run(
  connection: AntigravityACP.Connection,
  signal?: AbortSignal,
  options: { readonly usageWaitMs?: number } = {},
): Promise<Result> {
  const usage = windows(options.usageWaitMs ?? USAGE_WAIT_MS)
  const cwd = await mkdtemp(path.join(os.tmpdir(), "opencode-antigravity-"))
  try {
    const agy = await AntigravityACP.connect({
      connection,
      cwd,
      signal,
      client: {
        sessionUpdate: (notification) => {
          if (notification.update.sessionUpdate === "usage_update") usage.update(notification.update.size)
        },
        requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
      },
    })
    try {
      const state = await AntigravityACP.open(agy, { cwd, authMethod: connection.authMethod, mcpServers: [] })
      const found: Model[] = models(state).map((model) => ({ ...model, efforts: [] }))
      // A model's thought levels and context window are only reported while it is selected. Models found before a
      // timeout keep theirs.
      const complete = await AntigravityACP.within(
        (async () => {
          await usage.after(0)
          // An agent that reported no window for the new session is not waited on again.
          const reports = usage.seen.count > 0
          const selected = AntigravityACP.select(state, "model")?.current ?? state.models?.currentModelId
          const current = { model: selected }
          for (const [index, model] of found.entries()) {
            const count = usage.seen.count
            await AntigravityACP.setModel(agy, state, model.id)
            // No update after a switch means the window did not change, so the last one still applies.
            if (reports && current.model !== model.id) await usage.after(count)
            current.model = model.id
            found[index] = { ...model, efforts: efforts(state), contextWindow: reports ? usage.seen.size : undefined }
          }
        })(),
        DISCOVERY_TIMEOUT_MS,
        "Antigravity model discovery timed out",
      ).then(
        () => true,
        () => false,
      )
      return {
        version: agy.init.agentInfo?.version,
        models: found,
        ...(complete ? { checkedAt: Date.now() } : {}),
      }
    } finally {
      await agy.kill()
    }
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

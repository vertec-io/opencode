export * as AntigravityProbe from "./probe.js"

import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { AntigravityACP } from "./acp.js"

export interface Model {
  readonly id: string
  readonly name: string
  readonly efforts: readonly string[]
}

export interface Result {
  readonly version: string | undefined
  readonly models: readonly Model[]
}

const DISCOVERY_TIMEOUT_MS = 30_000

export function models(state: AntigravityACP.SessionState) {
  const option = AntigravityACP.select(state, "model")
  if (option) return option.options.map((item) => ({ id: item.value, name: item.name }))
  return (state.models?.availableModels ?? []).map((item) => ({ id: item.modelId, name: item.name ?? item.modelId }))
}

export const efforts = (state: AntigravityACP.SessionState) =>
  AntigravityACP.select(state, "thought_level")?.options.map((item) => item.value) ?? []

// Opens a session in an empty folder and sends no prompt, so no model call is made.
export async function run(connection: AntigravityACP.Connection, signal?: AbortSignal): Promise<Result> {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "opencode-antigravity-"))
  try {
    const agy = await AntigravityACP.connect({
      connection,
      cwd,
      signal,
      client: {
        sessionUpdate: () => {},
        requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
      },
    })
    try {
      const state = await AntigravityACP.open(agy, { cwd, authMethod: connection.authMethod, mcpServers: [] })
      const found: Model[] = models(state).map((model) => ({ ...model, efforts: [] }))
      // A model's thought levels are only listed while it is selected. Models found before a timeout keep theirs.
      await AntigravityACP.within(
        (async () => {
          for (const [index, model] of found.entries()) {
            await AntigravityACP.setModel(agy, state, model.id)
            found[index] = { ...model, efforts: efforts(state) }
          }
        })(),
        DISCOVERY_TIMEOUT_MS,
        "Antigravity thought level discovery timed out",
      ).catch(() => {})
      return { version: agy.init.agentInfo?.version, models: found }
    } finally {
      await agy.kill()
    }
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}

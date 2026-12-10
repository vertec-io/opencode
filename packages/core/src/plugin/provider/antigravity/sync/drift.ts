export * as AntigravityDrift from "./drift.js"

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { AntigravityACP } from "../agy/acp.js"

// The most changed instruction text, in bytes, that is sent as a note instead of starting a new process.
const NOTE_LIMIT = 8_000

// What an agy process is started with. Only a new process can change it.
export interface Launch {
  readonly settings: string
  readonly directory: string
  readonly role: string
  readonly model: string
  readonly system: string
  readonly tools: ReadonlyMap<string, { readonly description: string; readonly schema: string }>
}

export function launch(input: {
  readonly settings: AntigravityACP.Settings
  readonly directory: string
  readonly role?: string
  readonly model: string
  readonly system: string
  readonly tools: readonly LanguageModelV3FunctionTool[]
}): Launch {
  return {
    settings: JSON.stringify(input.settings),
    directory: input.directory,
    role: input.role ?? "",
    model: input.model,
    system: input.system,
    tools: new Map(
      input.tools.map((tool) => [
        tool.name,
        { description: tool.description ?? "", schema: JSON.stringify(tool.inputSchema) },
      ]),
    ),
  }
}

export interface Changes {
  // Why the process has to be replaced. Empty when it can keep running.
  readonly restart: string[]
  readonly toolsAdded: string[]
  readonly toolsRemoved: string[]
  readonly toolsChanged: string[]
  // What to tell agy about drift the running process can live with
  readonly note?: string
}

const blocks = (system: string) => system.split(/\n{2,}/).filter(Boolean)

const missing = (from: string, other: string) => {
  const known = new Set(blocks(other))
  return blocks(from).filter((block) => !known.has(block))
}

// `started` is what the process runs with, `told` what agy has been told since, and `next` what is asked for now.
export function changes(started: Launch, told: Launch, next: Launch): Changes {
  const toolsAdded = [...next.tools.keys()].filter((name) => !started.tools.has(name))
  const toolsRemoved = [...started.tools.keys()].filter((name) => !next.tools.has(name))
  const toolsChanged = [...next.tools].flatMap(([name, tool]) => {
    const old = started.tools.get(name)
    return old && old.schema !== tool.schema ? [name] : []
  })
  const size = [...missing(next.system, started.system), ...missing(started.system, next.system)].reduce(
    (total, block) => total + Buffer.byteLength(block),
    0,
  )
  const restart = [
    ...(started.settings !== next.settings ? ["settings"] : []),
    ...(started.directory !== next.directory ? ["directory"] : []),
    ...(started.role !== next.role ? ["agent"] : []),
    // A model alone is switched on the running process. Instructions that name it cannot be.
    ...(started.model !== next.model && started.system !== next.system ? ["model"] : []),
    // agy lists tools when it starts, so only a new process can call these.
    ...(toolsAdded.length > 0 ? ["tools-added"] : []),
    ...(toolsRemoved.length > 0 ? ["tools-removed"] : []),
    ...(toolsChanged.length > 0 ? ["tool-schema"] : []),
    ...(size > NOTE_LIMIT ? ["system"] : []),
  ]
  const result = { restart, toolsAdded, toolsRemoved, toolsChanged }
  if (restart.length > 0) return result
  const added = missing(next.system, told.system)
  const removed = missing(told.system, next.system)
  const described = [...next.tools].filter(([name, tool]) => told.tools.get(name)?.description !== tool.description)
  if (added.length === 0 && removed.length === 0 && described.length === 0) return result
  const note = [
    "<system-update>",
    "OpenCode changed your instructions after this session started.",
    ...(added.length > 0 ? ["Now in effect:", ...added] : []),
    ...(removed.length > 0 ? ["No longer in effect:", ...removed] : []),
    ...described.map(([name, tool]) => `The description of the tool \`${name}\` is now:\n${tool.description}`),
    "</system-update>",
  ].join("\n\n")
  return { ...result, note }
}

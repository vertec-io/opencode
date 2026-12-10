export * as AntigravityNativeTools from "./native.js"

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { SessionUpdate, ToolCallContent, ToolCallStatus, ToolKind } from "@agentclientprotocol/sdk"
import { ToolNames } from "../../claude-agent/tools/names.js"
import { AntigravityToolServer } from "./server.js"

export type Update = Extract<SessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>

export interface Call {
  readonly id: string
  // OpenCode's own tool, called through MCP. OpenCode shows and runs it itself.
  readonly opencode: boolean
  readonly title: string
  readonly kind: ToolKind
  readonly input: Record<string, unknown>
  readonly locations: readonly string[]
  readonly content: readonly ToolCallContent[]
  readonly output: unknown
  readonly status: ToolCallStatus
}

// What agy's own file, shell, search and web tools are
const OWN_KINDS = new Set<ToolKind>(["read", "edit", "delete", "move", "execute", "search", "fetch"])
// agy keeps these whatever its agent's tool list says.
const KEPT_TOOLS = /\b(?:list_resources|read_resource|manage_task)\b/

// Whether the call is one of the tools agy's harness agent leaves out. MCP tools of the user's agy profile are not.
export function isOwnTool(call: Call) {
  if (call.opencode || !OWN_KINDS.has(call.kind) || KEPT_TOOLS.test(call.title)) return false
  return typeof call.input.ServerName !== "string" && !/^(?:(?:Run |Running )?mcp_|MCP Tool )/.test(call.title.trim())
}

export const isDone = (call: Call) => call.status === "completed" || call.status === "failed"

// An update only carries the fields that changed.
export function merge(
  previous: Call | undefined,
  update: Omit<Update, "sessionUpdate">,
  tools: readonly LanguageModelV3FunctionTool[],
): Call {
  const input =
    typeof update.rawInput === "object" && update.rawInput !== null && !Array.isArray(update.rawInput)
      ? (update.rawInput as Record<string, unknown>)
      : (previous?.input ?? {})
  const title = update.title ?? previous?.title ?? "tool"
  const kind = update.kind ?? previous?.kind ?? "other"
  return {
    id: update.toolCallId,
    opencode: previous?.opencode || isOpenCode(title, kind, input, tools),
    title,
    kind,
    input,
    locations: update.locations?.map((location) => location.path) ?? previous?.locations ?? [],
    content: update.content ?? previous?.content ?? [],
    output: update.rawOutput ?? previous?.output,
    status: update.status ?? previous?.status ?? "pending",
  }
}

// Whether OpenCode may allow this call without asking. Only agy's two titles that name the MCP server count: a tool of
// the same name from another server in the user's agy profile must not pass.
export function isTrusted(
  title: string,
  input: Record<string, unknown>,
  tools: readonly LanguageModelV3FunctionTool[],
) {
  if (typeof input.CommandLine === "string") return false
  const proxied = /^MCP Tool ([\w-]+)\??$/.exec(title.trim())?.[1]
  const tool = proxied
    ? input.ServerName === AntigravityToolServer.NAME && (input.ToolName ?? proxied) === proxied
      ? proxied
      : undefined
    : new RegExp(`^Run mcp_${AntigravityToolServer.NAME}_([\\w-]+)\\??$`).exec(title.trim())?.[1]
  return tools.some((item) => ToolNames.short(item.name) === tool)
}

// Whether the call mirrors one OpenCode already shows. Looser than `isTrusted`, because some agy versions title an MCP
// call "Running <tool>", naming no server.
function isOpenCode(
  title: string,
  kind: ToolKind,
  input: Record<string, unknown>,
  tools: readonly LanguageModelV3FunctionTool[],
) {
  if (new RegExp(`^(?:Run |Running )?mcp_${AntigravityToolServer.NAME}_[\\w-]+\\??$`).test(title.trim())) return true
  if (typeof input.ServerName === "string") return input.ServerName === AntigravityToolServer.NAME
  const name = /^(MCP Tool |Run |Running )([\w-]+)\??$/.exec(title.trim())
  if (!name) return false
  if (name[1] !== "MCP Tool " && kind !== "other") return false
  return tools.some((tool) => ToolNames.short(tool.name) === name[2])
}

export const name = (call: Call) => `antigravity_${call.kind}`

export function result(call: Call) {
  const parts = call.content.flatMap((item) => {
    if (item.type === "content") return item.content.type === "text" ? [item.content.text] : []
    if (item.type === "diff") return [`${item.path}\n${item.newText}`]
    return []
  })
  if (parts.length > 0) return parts.join("\n")
  if (typeof call.output === "string") return call.output
  return call.output === undefined || call.output === null ? "" : JSON.stringify(call.output)
}

export * as AntigravityPermission from "./permission.js"

import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk"
import { Effect } from "effect"
import { FileAccess } from "../../../../file-access.js"
import type { PermissionPolicy } from "../../../../permission/policy.js"
import { ShellPermissions } from "../../../../shell/permissions.js"
import type { AntigravityNativeTools } from "./native.js"

// agy's own tools stay inside agy, so each of its permission requests is checked against OpenCode's rules,
// under the action OpenCode's equivalent tool uses.
export interface Check {
  readonly action: string
  readonly resources: readonly string[]
  readonly save?: readonly string[]
}

// "stop" is a rejection that also ends the turn, as a plain rejection does for OpenCode's own tools.
export type Decision = "allow" | "reject" | "stop"

const COMMAND_LINE_KEYS = ["CommandLine", "command_line", "commandLine"]
const CWD_KEYS = ["Cwd", "cwd", "WorkingDirectory", "working_dir", "workingDir"]
const SEARCH_PATH_KEYS = ["SearchPath", "SearchDirectory", "DirectoryPath", "path", "Path"]
const PATH_KEYS = ["TargetFile", "target_file", "AbsolutePath", "absolute_path", "file_path", ...SEARCH_PATH_KEYS]
const PATTERN_KEYS = ["Query", "Pattern", "pattern"]
const URL_KEYS = ["url", "Url", "URL"]
const MCP_TITLE = /^(?:(?:Run |Running )?mcp_|MCP Tool )/
const SUBAGENT_TITLE = /^(?:(?:Run|Running) )?(?:\w+_subagents?|swarm)\??$/i
const WEB_SEARCH_TITLE = /^(?:(?:Run|Running) )?(?:search_web|web_search)\??$|^(?:web search|searching the web)\b/i
const FILE_KINDS = new Set(["read", "edit", "delete", "move"])

// Fails when the request cannot be checked, which rejects it.
export const checks = Effect.fn("AntigravityPermission.checks")(function* <E>(
  call: AntigravityNativeTools.Call,
  input: {
    readonly access: FileAccess.Interface
    readonly policy: Effect.Effect<PermissionPolicy.Policy, E>
  },
) {
  const first = (keys: readonly string[]) =>
    keys.map((key) => call.input[key]).find((value): value is string => typeof value === "string" && value !== "")
  const title = call.title.trim()
  const check = (action: string, resource: string, save = "*"): Check[] => [
    { action, resources: [resource], save: [save] },
  ]
  // What nothing here recognises. Only a rule that names `antigravity` allows it without asking.
  const unknown = () => check("antigravity", call.title, call.title)

  const command = first(call.kind === "execute" ? [...COMMAND_LINE_KEYS, "command"] : COMMAND_LINE_KEYS)
  if (command !== undefined)
    return yield* ShellPermissions.requests(input.access, {
      command,
      // agy runs commands in its own shell, not the one OpenCode is configured with.
      program: process.platform === "win32" ? "powershell" : "bash",
      target: yield* input.access.resolve({ path: first(CWD_KEYS) ?? ".", kind: "directory" }),
      policy: input.policy,
    })
  if (MCP_TITLE.test(title)) return unknown()

  if (FILE_KINDS.has(call.kind)) {
    const files = [...call.locations, ...call.content.flatMap((item) => (item.type === "diff" ? [item.path] : []))]
    const named = first(PATH_KEYS)
    const paths = new Set(files.length > 0 ? files : named === undefined ? [] : [named])
    // Without a path, no path rule could be applied.
    if (paths.size === 0) return yield* Effect.fail(new Error(`Antigravity named no file for: ${call.title}`))
    const targets = yield* Effect.forEach(paths, (path) => input.access.resolve({ path }))
    const action = call.kind === "read" ? "read" : "edit"
    return [
      ...external(targets),
      ...targets.map((target): Check => ({ action, resources: [target.resource], save: [FileAccess.always(target)] })),
    ]
  }
  if (SUBAGENT_TITLE.test(title) || Array.isArray(call.input.Subagents))
    return check("subagent", "antigravity", "antigravity")
  const query = first(["query", ...PATTERN_KEYS]) ?? call.title
  if (WEB_SEARCH_TITLE.test(title)) return check("websearch", query)
  if (call.kind === "execute") return yield* Effect.fail(new Error(`Antigravity named no command for: ${call.title}`))
  if (call.kind === "fetch") return check("webfetch", first(URL_KEYS) ?? call.title)
  if (call.kind !== "search") return unknown()

  const named = first(SEARCH_PATH_KEYS)
  const paths = new Set(call.locations.length > 0 ? call.locations : named === undefined ? [] : [named])
  const targets = yield* Effect.forEach(paths, (path) => input.access.resolve({ path }))
  return [
    ...external(targets),
    ...check("grep", query),
    // A bare query with nowhere to look may be a web search, so both rules apply.
    ...(paths.size === 0 && typeof call.input.query === "string" && first(PATTERN_KEYS) === undefined
      ? check("websearch", query)
      : []),
  ]
})

function external(targets: readonly FileAccess.Target[]): Check[] {
  const request = FileAccess.externalDirectoryRequest(targets)
  return request ? [request] : []
}

// Never "allow always": agy would stop asking, and OpenCode's rules would no longer apply.
export function response(request: RequestPermissionRequest, decision: Decision): RequestPermissionResponse {
  const kind = decision === "allow" ? "allow_once" : "reject_once"
  const option = request.options.find((option) => option.kind === kind)
  if (!option) return { outcome: { outcome: "cancelled" } }
  return { outcome: { outcome: "selected", optionId: option.optionId } }
}

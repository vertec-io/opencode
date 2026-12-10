export * as AntigravityHarness from "./harness.js"

import { Global } from "@opencode/util/global"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import path from "node:path"

// agy's own file, shell, web and subagent tools duplicate OpenCode's. The default agent cannot drop them, so agy runs
// a custom agent whose tool list is empty. MCP tools stay available.
export const AGENT = "opencode-harness"

const DEFINITION = `---
name: ${AGENT}
description: Runs agy with OpenCode's tools in place of its own.
mainAgent: true
subagent: false
hidden: true
inheritMcp: true
tools: []
---

# Instructions

Do all file, shell, search and web work with the tools of the opencode MCP server. The workspace directory named ${AGENT}
only configures this session. It is not part of the user's project, so never read, write or run anything in it.
`

// The flags that select the agent. agy finds it in a directory added to the workspace, so the user's own Antigravity
// configuration is left alone.
export async function args(options: { readonly root?: string; readonly rename?: typeof rename } = {}) {
  const root = options.root ?? path.join(Global.Path.cache, "antigravity", AGENT)
  const directory = path.join(root, ".agents", "agents", AGENT)
  const file = path.join(directory, "agent.md")
  const current = () => readFile(file, "utf8").catch(() => undefined)
  if ((await current()) !== DEFINITION) {
    await mkdir(directory, { recursive: true })
    // Renamed into place, so an agy that is starting never reads half a file.
    const next = `${file}.${crypto.randomUUID()}`
    await writeFile(next, DEFINITION)
    await (options.rename ?? rename)(next, file).catch(async (error: unknown) => {
      // Windows refuses to replace a file another process is reading. Another process may have written it by now.
      await rm(next, { force: true })
      if ((await current()) !== DEFINITION) throw error
    })
  }
  return ["--add-dir", root, "--agent", AGENT]
}

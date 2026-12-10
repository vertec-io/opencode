export * as AntigravityToolServer from "./server.js"

import type { LanguageModelV3FunctionTool } from "@ai-sdk/provider"
import type { McpServer } from "@agentclientprotocol/sdk"
import type { CallToolResult, Tool } from "@modelcontextprotocol/server"
import { randomBytes } from "node:crypto"
import type { IncomingMessage, ServerResponse } from "node:http"
import { ToolNames } from "../../claude-agent/tools/names.js"
import { AntigravityToolResult } from "./result.js"

export const NAME = "opencode"

export type Call = (name: string, input: unknown) => Promise<CallToolResult>

export type Interface = Awaited<ReturnType<typeof start>>

// agy only takes HTTP MCP servers, so OpenCode's tools are served on a loopback port behind a random token.
export async function start(tools: readonly LanguageModelV3FunctionTool[], call: Call) {
  // Loaded on first use, so opencode starts without loading the MCP SDK.
  const { Server, createMcpHandler } = await import("@modelcontextprotocol/server")
  const { createServer } = await import("node:http")
  const definitions = tools.map(
    (tool): Tool => ({
      name: ToolNames.short(tool.name),
      description: tool.description ?? "",
      inputSchema: tool.inputSchema as Tool["inputSchema"],
    }),
  )
  const handler = createMcpHandler(() => {
    const server = new Server({ name: NAME, version: "1.0.0" }, { capabilities: { tools: {} } })
    server.setRequestHandler("tools/list", async () => ({ tools: definitions }))
    server.setRequestHandler("tools/call", async (request) => {
      const tool = tools.find((tool) => ToolNames.short(tool.name) === request.params.name)
      if (!tool)
        return { isError: true, content: [{ type: "text" as const, text: "This tool is no longer available." }] }
      return AntigravityToolResult.bound(await call(tool.name, request.params.arguments ?? {}))
    })
    return server
  })
  const authorization = `Bearer ${randomBytes(32).toString("hex")}`

  async function serve(request: IncomingMessage, response: ServerResponse) {
    if (request.headers.authorization !== authorization) return void response.writeHead(401).end()
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const headers = new Headers()
    for (const [name, value] of Object.entries(request.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value)
    }
    const abort = new AbortController()
    response.on("close", () => abort.abort())
    const reply = await handler.fetch(
      new Request(`http://127.0.0.1${request.url ?? "/"}`, {
        method: request.method,
        headers,
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
        signal: abort.signal,
      }),
    )
    response.writeHead(reply.status, Object.fromEntries(reply.headers))
    response.flushHeaders()
    if (reply.body) {
      for await (const chunk of reply.body) response.write(chunk)
    }
    response.end()
  }

  const http = createServer((request, response) => {
    serve(request, response).catch(() => response.destroy())
  })
  // A call stays open while OpenCode runs the tool, which can take as long as a subagent or a permission prompt.
  http.requestTimeout = 0
  http.timeout = 0
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject)
    http.listen(0, "127.0.0.1", () => resolve())
  })
  http.unref()
  const address = http.address()
  if (address === null || typeof address === "string") throw new Error("The OpenCode tool server did not start")

  return {
    config: {
      type: "http",
      name: NAME,
      url: `http://127.0.0.1:${address.port}/mcp`,
      headers: [{ name: "Authorization", value: authorization }],
    } satisfies McpServer,
    close: async () => {
      http.closeAllConnections()
      await new Promise<void>((resolve) => http.close(() => resolve()))
      await handler.close()
    },
  }
}

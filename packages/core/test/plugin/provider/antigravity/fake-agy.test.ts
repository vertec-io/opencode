import { ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk"
import type { Client, SessionNotification } from "@agentclientprotocol/sdk"
import { createMcpHandler, Server } from "@modelcontextprotocol/server"
import { describe, expect, test } from "bun:test"
import path from "path"
import { tmpdir } from "../../../fixture/tmpdir"
import type { Scenario } from "./fixtures/fake-agy"

async function start(directory: string, scenario?: Scenario, client: Partial<Client> = {}) {
  const log = path.join(directory, "agy.log")
  const script = path.join(directory, "scenario.json")
  if (scenario) await Bun.write(script, JSON.stringify(scenario))
  const child = Bun.spawn({
    cmd: [process.execPath, path.join(import.meta.dir, "fixtures", "fake-agy.ts"), "acp"],
    env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_SCRIPT: scenario ? script : "" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  })
  const updates: SessionNotification["update"][] = []
  const connection = new ClientSideConnection(
    () => ({
      requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
      ...client,
      sessionUpdate: async (params) => {
        updates.push(params.update)
        await client.sessionUpdate?.(params)
      },
    }),
    ndJsonStream(
      new WritableStream<Uint8Array>({
        write: async (chunk) => {
          child.stdin.write(chunk)
          await child.stdin.flush()
        },
      }),
      child.stdout,
    ),
  )
  await connection.initialize({ protocolVersion: 1 })
  return {
    connection,
    updates,
    log: async () =>
      (await Bun.file(log).text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    // Stops the process when a test fails before closing it.
    [Symbol.asyncDispose]: async () => {
      child.kill()
      await child.exited
    },
    /** Closes stdin and returns the exit code. */
    close: () => {
      child.stdin.end()
      return child.exited
    },
  }
}

describe("fake agy", () => {
  test("streams the default reply and replays it after a restart", async () => {
    await using tmp = await tmpdir()
    await using agy = await start(tmp.path)
    const session = await agy.connection.newSession({ cwd: tmp.path, mcpServers: [] })
    expect(session.configOptions?.map((option) => option.id)).toEqual(["model", "mode", "thought_level"])
    expect(
      await agy.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hi" }] }),
    ).toEqual({ stopReason: "end_turn" })
    expect(agy.updates).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from fake agy" } },
    ])
    await agy.connection.extMethod("session/set_model", { sessionId: session.sessionId, modelId: "gemini-3-flash" })
    await expect(
      agy.connection.setSessionConfigOption({ sessionId: session.sessionId, configId: "model", value: "nope" }),
    ).rejects.toMatchObject({ code: -32602 })
    expect(await agy.close()).toBe(0)

    await using restarted = await start(tmp.path)
    await restarted.connection.loadSession({ sessionId: session.sessionId, cwd: tmp.path, mcpServers: [] })
    expect(restarted.updates.map((update) => update.sessionUpdate)).toEqual([
      "user_message_chunk",
      "agent_message_chunk",
    ])
    expect(await restarted.close()).toBe(0)
  })

  test("runs native and MCP tools, then waits for cancel", async () => {
    await using tmp = await tmpdir()
    const handler = createMcpHandler(() => {
      const server = new Server({ name: "echo", version: "1.0.0" }, { capabilities: { tools: {} } })
      server.setRequestHandler("tools/call", (request) =>
        Promise.resolve({ content: [{ type: "text" as const, text: `called ${request.params.name}` }] }),
      )
      return server
    })
    const authorization: (string | null)[] = []
    using http = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        authorization.push(request.headers.get("authorization"))
        return handler.fetch(request)
      },
    })
    const planned = Promise.withResolvers<void>()
    await using agy = await start(
      tmp.path,
      {
        turns: [
          {
            events: [
              { type: "native_tool", id: "shell", title: "run_command", kind: "execute", permission: true },
              { type: "mcp_tool", name: "echo" },
              { type: "read_file", path: "/probe.txt" },
              { type: "usage", used: 10, size: 100 },
              { type: "plan", entries: [{ content: "wait", priority: "low", status: "pending" }] },
              { type: "wait_for_cancel" },
              { type: "text", text: "never sent" },
            ],
          },
        ],
      },
      {
        readTextFile: () => ({ content: "probe" }),
        sessionUpdate: (params) => {
          if (params.update.sessionUpdate === "plan") planned.resolve()
        },
      },
    )
    const session = await agy.connection.newSession({
      cwd: tmp.path,
      mcpServers: [
        {
          type: "http",
          name: "opencode",
          url: http.url.href,
          headers: [{ name: "authorization", value: "Bearer secret" }],
        },
      ],
    })
    const result = agy.connection.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "go" }] })
    await planned.promise
    await agy.connection.cancel({ sessionId: session.sessionId })

    expect(await result).toEqual({ stopReason: "cancelled" })
    expect(agy.updates).toMatchObject([
      { sessionUpdate: "tool_call", toolCallId: "shell", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "shell", status: "failed" },
      { sessionUpdate: "tool_call", title: "Run mcp_opencode_echo" },
      {
        sessionUpdate: "tool_call_update",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "called echo" } }],
      },
      { sessionUpdate: "usage_update", used: 10, size: 100 },
      { sessionUpdate: "plan" },
    ])
    expect(authorization[0]).toBe("Bearer secret")
    expect(await agy.log()).toContainEqual({ event: "read_file", path: "/probe.txt", content: "probe" })
    expect(await agy.close()).toBe(0)
  })

  test("reports sign-in and harness failures", async () => {
    await using tmp = await tmpdir()
    for (const [auth, code] of [
      ["required", -32000],
      ["harness_unreachable", -32603],
    ] as const) {
      await using agy = await start(tmp.path, { auth })
      await expect(agy.connection.newSession({ cwd: tmp.path, mcpServers: [] })).rejects.toMatchObject({ code })
      expect(await agy.close()).toBe(0)
    }
  })
})

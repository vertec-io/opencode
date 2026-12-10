import { FileAccess } from "@opencode/core/file-access"
import { Permission } from "@opencode/core/permission"
import { PermissionPolicy } from "@opencode/core/permission/policy"
import { AntigravityNativeTools } from "@opencode/core/plugin/provider/antigravity/tools/native"
import { AntigravityPermission } from "@opencode/core/plugin/provider/antigravity/tools/permission"
import { describe, expect } from "bun:test"
import { Effect } from "effect"
import path from "node:path"
import { tmpdirScoped } from "../../../fixture/tmpdir"
import { testEffect } from "../../../lib/effect"
import { PluginTestLayer } from "../../fixture"

const it = testEffect(PluginTestLayer)

// What OpenCode's rules say about one of agy's requests, over an agent that allows everything else.
const decide = Effect.fn(function* (
  update: Omit<Parameters<typeof AntigravityNativeTools.merge>[1], "toolCallId" | "title"> & { title?: string },
  rules: Permission.Ruleset = [],
) {
  const policy = PermissionPolicy.fromRules([{ action: "*", resource: "*", effect: "allow" }], rules)
  const checks = yield* AntigravityPermission.checks(
    AntigravityNativeTools.merge(undefined, { toolCallId: "t", title: "tool", ...update }, []),
    { access: yield* FileAccess.Service, policy: Effect.succeed(policy) },
  )
  const effects = checks.map((check) => PermissionPolicy.evaluateAll(policy, check.action, check.resources))
  return {
    checks: checks.map((check) => [check.action, ...check.resources]),
    effect: effects.includes("deny") ? "deny" : effects.includes("ask") ? "ask" : "allow",
  }
})

const run = (command: string, input: Record<string, unknown> = {}) => ({
  kind: "execute" as const,
  rawInput: { CommandLine: command, ...input },
})

describe("Antigravity permissions", () => {
  it.live("checks every command of a compound shell line", () =>
    Effect.gen(function* () {
      const allow: Permission.Ruleset = [
        { action: "shell", resource: "*", effect: "ask" },
        { action: "shell", resource: "git status *", effect: "allow" },
      ]
      expect((yield* decide(run("git status"), allow)).effect).toBe("allow")
      const compound = yield* decide(run("git status && rm -rf x"), allow)
      expect(compound.checks).toEqual([["shell", "git status", "rm -rf x"]])
      expect(compound.effect).toBe("ask")
      const deny: Permission.Ruleset = [{ action: "shell", resource: "rm *", effect: "deny" }]
      expect((yield* decide(run("cd . && rm x"), deny)).effect).toBe("deny")
    }),
  )

  it.live("asks for the folders a command runs in or moves to outside the project", () =>
    Effect.gen(function* () {
      const outside = yield* tmpdirScoped()
      const resource = path.join(outside.path, "*").replaceAll("\\", "/")
      for (const request of [
        run("ls", { Cwd: outside.path }),
        run(`cd "${outside.path.replaceAll("\\", "/")}" && ls`),
      ]) {
        expect((yield* decide(request)).checks).toContainEqual(["external_directory", resource])
      }
    }),
  )

  it.live("rejects a command it cannot check", () =>
    Effect.gen(function* () {
      const deny: Permission.Ruleset = [{ action: "shell", resource: "rm *", effect: "deny" }]
      expect((yield* decide(run('rm "unterminated'), deny).pipe(Effect.exit))._tag).toBe("Failure")
      expect((yield* decide({ kind: "execute", title: "ls" }).pipe(Effect.exit))._tag).toBe("Failure")
    }),
  )

  it.live("checks files under read and edit, and rejects a call that names none", () =>
    Effect.gen(function* () {
      const outside = yield* tmpdirScoped()
      const file = path.join(outside.path, "a.txt")
      expect((yield* decide({ kind: "edit", locations: [{ path: "src/a.ts" }] })).checks).toEqual([
        ["edit", "src/a.ts"],
      ])
      expect((yield* decide({ kind: "read", rawInput: { AbsolutePath: file } })).checks).toEqual([
        ["external_directory", path.join(outside.path, "*").replaceAll("\\", "/")],
        ["read", file.replaceAll("\\", "/")],
      ])
      expect((yield* decide({ kind: "edit", title: "Edit file" }).pipe(Effect.exit))._tag).toBe("Failure")
      const search = yield* decide({ kind: "search", rawInput: { Query: "x", SearchPath: outside.path } })
      expect(search.checks.map((check) => check[0])).toEqual(["external_directory", "grep"])
    }),
  )

  it.live("uses the websearch and subagent actions for those tools", () =>
    Effect.gen(function* () {
      const deny: Permission.Ruleset = [
        { action: "websearch", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
      ]
      for (const request of [
        { kind: "search" as const, title: "Run search_web?", rawInput: { query: "q" } },
        { kind: "search" as const, title: "Web search", rawInput: { query: "q" } },
        { kind: "search" as const, rawInput: { query: "q" } },
        { kind: "other" as const, title: "Run invoke_subagent?" },
        { kind: "other" as const, title: "Running start_subagent" },
      ]) {
        expect((yield* decide(request, deny)).effect).toBe("deny")
      }
    }),
  )

  it.live("asks about tools it does not recognise unless a rule names antigravity", () =>
    Effect.gen(function* () {
      for (const request of [
        { kind: "other" as const, title: "Run something" },
        { kind: "execute" as const, title: "Run mcp_github_create_issue" },
        { kind: "read" as const, title: "MCP Tool read" },
      ]) {
        expect((yield* decide(request)).effect).toBe("ask")
        expect((yield* decide(request, [{ action: "antigravity", resource: "*", effect: "allow" }])).effect).toBe(
          "allow",
        )
      }
    }),
  )
})

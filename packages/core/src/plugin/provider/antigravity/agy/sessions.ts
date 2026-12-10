export * as AntigravitySessions from "./sessions.js"

import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { Effect, Fiber, Semaphore, SubscriptionRef } from "effect"
import { Fingerprint } from "../../claude-agent/sync/fingerprint.js"
import { ConvertToAcpPrompt } from "../language-model/convert-to-acp-prompt.js"
import { AntigravityHistory } from "../sync/history.js"
import { AntigravityRecord } from "../sync/record.js"
import type { AntigravityNativeTools } from "../tools/native.js"
import type { AntigravityPermission } from "../tools/permission.js"
import { AntigravityToolResult } from "../tools/result.js"
import { AntigravityACP } from "./acp.js"
import { AntigravityError } from "./errors.js"
import type { AntigravityIO } from "./io.js"
import { AntigravitySession } from "./session.js"
import type { AntigravityStatus } from "./status.js"

export const HANDOVER_MS = 10_000
export const IDLE_MS = 5 * 60_000

export interface Request {
  // Only primary calls have one. Side calls run in a throwaway process.
  readonly sessionID?: string
  readonly model: string
  readonly effort?: string
  readonly settings: AntigravityACP.Settings
  readonly system: string
  readonly prompt: LanguageModelV3Prompt
  readonly tools: readonly LanguageModelV3FunctionTool[]
  readonly emit: (event: AntigravitySession.Event) => void
}

export type Permit = (
  sessionID: string,
  call: AntigravityNativeTools.Call,
  signal: AbortSignal,
) => Promise<AntigravityPermission.Decision>

interface LiveProcess {
  readonly session: AntigravitySession.Interface
  // What needs a new process to change. Model and thought level change on the running one.
  readonly launch: string
  // MCP calls of a turn that waits for OpenCode to run them
  waiting?: string[]
}

interface Continuation {
  readonly results: Array<{ id: string; result: CallToolResult }>
}

interface Entry {
  readonly lock: Semaphore.Semaphore
  process?: LiveProcess
  record?: AntigravityRecord.Saved
  idle?: Fiber.Fiber<void, never>
  active?: Fiber.Fiber<unknown, unknown>
}

export interface Interface {
  readonly run: (request: Request) => Effect.Effect<void, Error>
  // OpenCode stopped running the session, so a turn still waiting for tool results will not get them.
  readonly idle: (sessionID: string) => Effect.Effect<void>
  // Stops the session's process in the background. Its agy session stays, so the next request resumes it.
  readonly retire: (sessionID: string) => Effect.Effect<void>
  // OpenCode deleted the session, so nothing can resume it.
  readonly remove: (sessionID: string) => Effect.Effect<void>
}

const launch = (request: Request) =>
  JSON.stringify([
    request.settings,
    request.system,
    request.tools.map((tool) => [tool.name, tool.description, tool.inputSchema]),
  ])

const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: AntigravityError.from })

export function registry() {
  const entries = new Map<string, Entry>()
  // Side calls share startup and draining with chats, but are tracked only until their request ends.
  const temporary = new Set<Entry>()
  let owners = 0
  let handover: Fiber.Fiber<void, never> | undefined

  const stop = Effect.fn("AntigravitySessions.stop")(function* (entry: Entry) {
    const process = entry.process
    if (!process) return
    entry.process = undefined
    yield* attempt(() => process.session.stop())
  }, Effect.uninterruptible)

  const armIdle = Effect.fn("AntigravitySessions.armIdle")(function* (entry: Entry, delay: number = IDLE_MS) {
    if (entry.idle) yield* Fiber.interrupt(entry.idle)
    entry.idle = yield* Effect.sleep(delay).pipe(
      Effect.andThen(entry.lock.withPermit(stop(entry))),
      Effect.catch((error) => Effect.logWarning(error)),
      Effect.forkDetach,
    )
  })

  const closeEntry = Effect.fn("AntigravitySessions.closeEntry")(function* (entry: Entry) {
    if (entry.active) yield* Fiber.interrupt(entry.active)
    // The active turn's finalizer can install a new idle timer.
    if (entry.idle) yield* Fiber.interrupt(entry.idle)
    yield* entry.lock.withPermit(stop(entry)).pipe(Effect.catch((error) => Effect.logWarning(error)))
  })

  const closeEntries = Effect.fn("AntigravitySessions.closeEntries")(function* () {
    for (const entry of [...entries.values(), ...temporary]) yield* closeEntry(entry)
    entries.clear()
  })

  const cancelHandover = Effect.fn("AntigravitySessions.cancelHandover")(function* () {
    if (!handover) return
    yield* Fiber.interrupt(handover)
    handover = undefined
  })

  const close = Effect.fn("AntigravitySessions.close")(function* () {
    yield* cancelHandover()
    yield* closeEntries()
  })

  const attach = Effect.fn("AntigravitySessions.attach")(function* (input: {
    readonly io: AntigravityIO.Interface
    readonly status: AntigravityStatus.Interface
    readonly storage: AntigravityRecord.Storage
    readonly directory: string
    readonly permit: Permit
  }) {
    const records = AntigravityRecord.make(input.storage)
    owners++
    yield* cancelHandover()
    const scope = yield* Effect.scope
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        owners--
        if (owners !== 0) return
        if (entries.size === 0 && temporary.size === 0) return
        handover = yield* Effect.sleep(HANDOVER_MS).pipe(Effect.andThen(closeEntries()), Effect.forkDetach)
      }),
    )

    const open = Effect.fn("AntigravitySessions.open")(function* (entry: Entry, request: Request) {
      if (entry.process) return entry.process
      const connection = AntigravityACP.connection(input.io, request.settings)
      if (!connection) {
        yield* input.status.report({ type: "missing" })
        return yield* Effect.fail(new Error(AntigravityError.MISSING))
      }
      const sessionID = request.sessionID
      // Interrupting the start stops the process. Once started, it is always recorded, so it is stopped later.
      const live = yield* Effect.uninterruptibleMask((restore) =>
        restore(
          Effect.tryPromise({
            try: (signal) =>
              AntigravitySession.start({
                connection,
                cwd: input.directory,
                system: request.system,
                tools: request.tools,
                resume: entry.record?.sessionID,
                permit:
                  sessionID === undefined ? undefined : (asked, aborted) => input.permit(sessionID, asked, aborted),
                signal,
              }),
            catch: AntigravityError.from,
          }),
        ).pipe(Effect.map((session): LiveProcess => (entry.process = { session, launch: launch(request) }))),
      ).pipe(
        Effect.tapError((error) =>
          error instanceof AntigravityError.AuthRequired
            ? input.status.report({ type: "unauthenticated" })
            : Effect.void,
        ),
      )
      // A chat that starts proves the last failed check is out of date, and lists what agy offers now.
      const state = yield* SubscriptionRef.get(input.status.state)
      if (state.type !== "ready" && state.type !== "checking") yield* input.status.refresh().pipe(Effect.forkIn(scope))
      return live
    })

    const turn = Effect.fn("AntigravitySessions.turn")(function* (
      entry: Entry,
      request: Request,
      start: number,
      continuation?: Continuation,
    ) {
      const live = yield* open(entry, request)
      const session = live.session
      // agy lost the session, so a new one gets the whole history.
      if (entry.record && entry.record.sessionID !== session.id) entry.record = undefined
      const from = entry.record ? start : 0

      let started = false
      let parked = false
      let failed = false
      const step = Effect.gen(function* () {
        yield* attempt(() => session.configure(request.model, request.effort))
        if (continuation) {
          for (const item of continuation.results) session.resolve(item.id, item.result)
        }
        if (!continuation) {
          // Without the system prompt extension, a new session receives it as part of its first message.
          const unsent = !session.appendsSystemPrompt && !session.resumed && !entry.record
          session.begin(
            ConvertToAcpPrompt.content(request.prompt, from, session.capabilities, {
              instructions: unsent ? request.system : undefined,
            }),
          )
        }
        started = true
        const called = yield* attempt(() => session.readStep(request.emit))
        parked = called.length > 0
        live.waiting = parked ? called : undefined
      })

      // A tool boundary ends only the OpenCode step; agy's turn waits for the results.
      const cancelUnlessParked = Effect.suspend(() => {
        if (parked) return Effect.void
        live.waiting = undefined
        return attempt(() => session.cancel()).pipe(Effect.catch((error) => Effect.logWarning(error)))
      })

      const saveRecord = Effect.gen(function* () {
        if (!request.sessionID || !started) return
        // After a failure we cannot tell what agy kept, so the next request replays the history.
        if (failed) {
          entry.record = undefined
          yield* stop(entry).pipe(Effect.catch((error) => Effect.logWarning(error)))
          return yield* records.remove(request.sessionID)
        }
        entry.record = {
          sessionID: session.id,
          history: AntigravityHistory.hashes(request.prompt, entry.record?.history),
        }
        yield* records.set(request.sessionID, entry.record)
      })

      yield* step.pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            failed = true
          }),
        ),
        Effect.ensuring(cancelUnlessParked),
        Effect.ensuring(saveRecord),
      )
    })

    const release = Effect.fn("AntigravitySessions.release")(function* (entry: Entry, request: Request) {
      entry.active = undefined
      if (!request.sessionID) {
        yield* stop(entry).pipe(Effect.catch((error) => Effect.logWarning(error)))
        temporary.delete(entry)
        return
      }
      // A turn waiting for tool results is still busy. idle() starts the timer once OpenCode stops the session.
      if (entry.process?.waiting) return
      yield* armIdle(entry)
    })

    const prepare = Effect.fn("AntigravitySessions.prepare")(function* (entry: Entry, request: Request) {
      // A launch change waits for a parked turn to end. A step without tools (the step limit) still restarts.
      if (entry.process) {
        const parked = entry.process.waiting && entry.process.session.running && request.tools.length > 0
        if (entry.process.session.ended || (entry.process.launch !== launch(request) && !parked)) yield* stop(entry)
      }
      if (!request.sessionID) return { start: 0 }
      if (!entry.record) entry.record = yield* records.get(request.sessionID)
      const seen = entry.record ? AntigravityHistory.unseen(request.prompt, entry.record.history) : undefined
      const fresh = Effect.fnUntraced(function* () {
        yield* stop(entry)
        entry.record = undefined
        return { start: 0 }
      })
      if (!seen) return yield* fresh()

      const live = entry.process
      if (live?.waiting && live.session.running) {
        const collected = AntigravityToolResult.collect(request.prompt, seen.after)
        const results = live.waiting.flatMap((id) => {
          const result = collected.results.get(id)
          return result ? [{ id, result }] : []
        })
        if (results.length !== live.waiting.length) return yield* fresh()
        if (!collected.aborted) {
          // ACP has no way to add input to a running turn, so a message sent meanwhile rides on the last result.
          const added = request.prompt
            .slice(seen.start ?? request.prompt.length)
            // Media a tool returned is already part of its result.
            .flatMap((message) => (message.role === "user" && !Fingerprint.isToolMedia(message) ? message.content : []))
          const text = added.flatMap((part) => (part.type === "text" ? [part.text] : []))
          const files = added.filter((part) => part.type === "file")
          const last = results.at(-1)!
          if (added.length > 0)
            last.result = {
              ...last.result,
              content: [
                ...last.result.content,
                { type: "text", text: `The user sent this while the tool ran:\n${text.join("\n")}` },
                ...AntigravityToolResult.convert({ type: "content", value: [] }, files).content,
              ],
            }
          return { start: seen.after, continuation: { results } }
        }
        // A stopped OpenCode turn needs a fresh agy turn, and after a launch change also a new process.
        yield* attempt(() => live.session.cancel())
        live.waiting = undefined
        if (live.launch !== launch(request)) yield* stop(entry)
      }
      if (seen.start === undefined) return yield* fresh()
      return { start: seen.start }
    })

    const entryFor = (request: Request) => {
      const existing = request.sessionID ? entries.get(request.sessionID) : undefined
      if (existing) return existing
      const entry: Entry = { lock: Semaphore.makeUnsafe(1) }
      if (!request.sessionID) {
        temporary.add(entry)
        return entry
      }
      entries.set(request.sessionID, entry)
      return entry
    }

    const run = Effect.fn("AntigravitySessions.run")(function* (request: Request) {
      const entry = entryFor(request)
      yield* entry.lock.withPermit(
        Effect.gen(function* () {
          if (entry.idle) {
            yield* Fiber.interrupt(entry.idle)
            entry.idle = undefined
          }
          entry.active = yield* Effect.withFiber(Effect.succeed)
          const prepared = yield* prepare(entry, request)
          yield* turn(entry, request, prepared.start, "continuation" in prepared ? prepared.continuation : undefined)
        }).pipe(Effect.ensuring(release(entry, request))),
      )
    })

    const idle = Effect.fn("AntigravitySessions.idle")(function* (sessionID: string) {
      const entry = entries.get(sessionID)
      // Other processes already have a timer, and a running request starts one when it ends.
      if (!entry?.process?.waiting || entry.active) return
      yield* armIdle(entry)
    })

    const retire = Effect.fn("AntigravitySessions.retire")(function* (sessionID: string) {
      const entry = entries.get(sessionID)
      if (!entry || entry.active) return
      yield* armIdle(entry, 0)
    })

    const remove = Effect.fn("AntigravitySessions.remove")(function* (sessionID: string) {
      const entry = entries.get(sessionID)
      entries.delete(sessionID)
      if (entry) yield* closeEntry(entry)
      yield* records.remove(sessionID)
    })

    return { run, idle, retire, remove } satisfies Interface
  })

  return { attach, close }
}

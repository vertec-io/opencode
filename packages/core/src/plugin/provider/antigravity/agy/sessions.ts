export * as AntigravitySessions from "./sessions.js"

import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { Effect, Fiber, Semaphore, SubscriptionRef } from "effect"
import { Fingerprint } from "../../claude-agent/sync/fingerprint.js"
import { ConvertToAcpPrompt } from "../language-model/convert-to-acp-prompt.js"
import { AntigravityHistory } from "../sync/history.js"
import { AntigravityDrift } from "../sync/drift.js"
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
  // The chat a compaction summarizes
  readonly compaction?: string
  // The agent's own instructions, which are part of `system`
  readonly role?: string
  // Set when tools are listed but must not run. It is the note that tells agy so.
  readonly noTools?: string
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
  readonly launch: AntigravityDrift.Launch
  // The launch as agy knows it, after the notes sent since it started
  told: AntigravityDrift.Launch
  // MCP calls of a turn that waits for OpenCode to run them
  waiting?: string[]
}

interface Continuation {
  readonly results: Array<{ id: string; result: CallToolResult }>
  readonly extra?: readonly string[]
  readonly files?: CallToolResult["content"]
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

const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: AntigravityError.from })

// A message that reached OpenCode's history while a tool ran. Not all of them are from the user.
function steering(text: string) {
  if (text.startsWith("<system-update>")) return "OpenCode sent this system update while the tool ran"
  if (text.startsWith("Instructions from: ")) return "OpenCode loaded these instructions while the tool ran"
  if (text.startsWith("<background-result ")) return "OpenCode delivered this notification while the tool ran"
  return "The user sent this while the tool ran"
}

// Joins neighbouring messages of one kind under one label.
function labelled(texts: readonly string[]) {
  return texts
    .reduce<Array<{ label: string; texts: string[] }>>((sections, text) => {
      const label = steering(text)
      const last = sections.at(-1)
      if (last?.label === label) {
        last.texts.push(text)
        return sections
      }
      sections.push({ label, texts: [text] })
      return sections
    }, [])
    .map((section) => `${section.label}:\n${section.texts.join("\n")}`)
    .join("\n")
}

// How a compaction continues the chat's agy session. Undefined when that session cannot take it.
function compactionStart(entry: Entry, request: Request, history: readonly string[]) {
  const seen = AntigravityHistory.unseen(request.prompt, history)
  // agy's reply to what it received comes next. Without it this summarizes only an older part of the chat, as a
  // background summary does, and would add a turn to a session the chat goes on using.
  if (!seen || !request.prompt.slice(seen.after).some((message) => message.role === "assistant")) return
  const live = entry.process?.session.ended ? undefined : entry.process
  if (live?.waiting && live.session.running) {
    const collected = AntigravityToolResult.collect(request.prompt, seen.after).results
    const results = live.waiting.flatMap((id) => {
      const result = collected.get(id)
      return result ? [{ id, result }] : []
    })
    if (results.length !== live.waiting.length) return
    // The waiting turn takes the request on its last result. Cancelling it instead would lose agy's prompt cache.
    const asked = request.prompt
      .slice(request.prompt.findLastIndex((message) => message.role === "tool") + 1)
      .flatMap((message) => (message.role === "user" && !Fingerprint.isToolMedia(message) ? message.content : []))
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
    return {
      parked: results,
      note: `OpenCode is compacting this conversation. Stop the task here, and reply now with what it asks for:\n${asked.join("\n")}`,
    }
  }
  if (live?.session.running) return
  // A stopped process may have been waiting for results agy never got.
  if (!live) return { from: seen.after }
  return seen.start === undefined ? undefined : { from: seen.start }
}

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

  // Replaces an agy process, saying why. The next request starts another, which resumes or replays.
  const restart = Effect.fn("AntigravitySessions.restart")(function* (
    entry: Entry,
    sessionID: string | undefined,
    details: Record<string, unknown> & { readonly reasons: readonly string[] },
  ) {
    if (!entry.process) return
    if (sessionID !== undefined) yield* Effect.logInfo("antigravity process restart", { sessionID, ...details })
    yield* stop(entry)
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

    const launchOf = (request: Request) => AntigravityDrift.launch({ ...request, directory: input.directory })

    const open = Effect.fn("AntigravitySessions.open")(function* (entry: Entry, request: Request) {
      if (entry.process) return entry.process
      const connection = AntigravityACP.connection(input.io, request.settings)
      if (!connection) {
        yield* input.status.report({ type: "missing" })
        return yield* Effect.fail(new Error(AntigravityError.MISSING))
      }
      const sessionID = request.sessionID ?? request.compaction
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
        ).pipe(
          Effect.map((session): LiveProcess => {
            const launch = launchOf(request)
            return (entry.process = { session, launch, told: launch })
          }),
        ),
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
      const next = launchOf(request)
      const drift = AntigravityDrift.changes(live.launch, live.told, next)
      // A change that needs a restart waits until the parked turn ends, and is not announced before.
      const note = drift.restart.length === 0 ? drift.note : undefined
      const notes = [note, request.noTools && `<system-update>\n${request.noTools}\n</system-update>`].filter(
        (text) => text !== undefined,
      )

      let started = false
      let parked = false
      let failed = false
      const step = Effect.gen(function* () {
        yield* attempt(() => session.configure(request.model, request.effort))
        if (continuation) {
          if (request.noTools !== undefined) session.disableTools()
          const last = continuation.results.length - 1
          const extra = [...(continuation.extra ?? []), ...notes]
          const files = continuation.files ?? []
          for (const [index, item] of continuation.results.entries()) {
            const bounded =
              index === last && extra.length > 0
                ? yield* attempt(() => AntigravityToolResult.bound(item.result, { extra }))
                : item.result
            const resolved =
              index === last && files.length > 0 ? { ...bounded, content: [...bounded.content, ...files] } : bounded
            session.resolve(item.id, resolved)
          }
        }
        if (!continuation) {
          // Without the system prompt extension, a new session receives it as part of its first message.
          const unsent = !session.appendsSystemPrompt && !session.resumed && !entry.record
          session.begin(
            [
              // agy joins neighbouring text blocks, so each note ends its own line.
              ...notes.map((text) => ({ type: "text" as const, text: `${text}\n` })),
              ...ConvertToAcpPrompt.content(request.prompt, from, session.capabilities, {
                instructions: unsent ? request.system : undefined,
              }),
            ],
            { noTools: request.noTools !== undefined },
          )
        }
        if (note !== undefined) {
          live.told = next
          yield* Effect.logInfo("antigravity instructions changed", {
            sessionID: request.sessionID,
            toolsChanged: drift.toolsChanged,
          })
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

    const release = Effect.fn("AntigravitySessions.release")(function* (entry: Entry, sessionID?: string) {
      entry.active = undefined
      if (sessionID === undefined) {
        yield* stop(entry).pipe(Effect.catch((error) => Effect.logWarning(error)))
        temporary.delete(entry)
        return
      }
      // A turn waiting for tool results is still busy. idle() starts the timer once OpenCode stops the session.
      if (entry.process?.waiting) return
      yield* armIdle(entry)
    })

    const prepare = Effect.fn("AntigravitySessions.prepare")(function* (entry: Entry, request: Request) {
      const next = launchOf(request)
      // A launch change waits for a parked turn to end.
      if (entry.process) {
        const live = entry.process
        const parked = live.waiting && live.session.running
        const drift = AntigravityDrift.changes(live.launch, live.told, next)
        if (live.session.ended) {
          yield* restart(entry, request.sessionID, { reasons: ["process-exited"] })
        }
        if (!live.session.ended && drift.restart.length > 0 && !parked) {
          yield* restart(entry, request.sessionID, {
            reasons: drift.restart,
            toolsAdded: drift.toolsAdded,
            toolsRemoved: drift.toolsRemoved,
            toolsChanged: drift.toolsChanged,
          })
        }
      }
      if (!request.sessionID) return { start: 0 }
      if (!entry.record) entry.record = yield* records.get(request.sessionID)
      const seen = entry.record ? AntigravityHistory.unseen(request.prompt, entry.record.history) : undefined
      const fresh = Effect.fnUntraced(function* (reason: string) {
        yield* restart(entry, request.sessionID, { reasons: [reason] })
        entry.record = undefined
        return { start: 0 }
      })
      if (entry.record?.stale) return yield* fresh("compaction")
      if (!seen) return yield* fresh("history")

      const live = entry.process
      if (live?.waiting && live.session.running) {
        const collected = AntigravityToolResult.collect(request.prompt, seen.after)
        const results = live.waiting.flatMap((id) => {
          const result = collected.results.get(id)
          return result ? [{ id, result }] : []
        })
        if (results.length !== live.waiting.length) return yield* fresh("missing-tool-results")
        if (!collected.aborted) {
          // ACP has no way to add input to a running turn, so a message sent meanwhile rides on the last result.
          const added = request.prompt
            .slice(seen.start ?? request.prompt.length)
            // Media a tool returned is already part of its result.
            .flatMap((message) => (message.role === "user" && !Fingerprint.isToolMedia(message) ? [message] : []))
          const texts = added.flatMap((message) => {
            const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
            return text ? [text] : []
          })
          const files = added.flatMap((message) => message.content).filter((part) => part.type === "file")
          const attachments =
            files.length > 0 ? AntigravityToolResult.convert({ type: "content", value: [] }, files).content : []
          return {
            start: seen.after,
            continuation: {
              results,
              ...(texts.length > 0 ? { extra: [labelled(texts)] } : {}),
              ...(attachments.length > 0 ? { files: attachments } : {}),
            },
          }
        }
        // A stopped OpenCode turn needs a fresh agy turn, and after a launch change also a new process.
        yield* attempt(() => live.session.cancel())
        live.waiting = undefined
        const drift = AntigravityDrift.changes(live.launch, live.told, next)
        if (drift.restart.length > 0) yield* restart(entry, request.sessionID, { reasons: drift.restart })
      }
      if (seen.start === undefined) return yield* fresh("no-new-input")
      return { start: seen.start }
    })

    // Runs a compaction as a turn of the chat's own agy session, whose prompt cache holds the whole history. The chat
    // then moves to a new session, because OpenCode's compacted history no longer matches this one.
    const summarize = Effect.fn("AntigravitySessions.summarize")(function* (
      entry: Entry,
      request: Request,
      sessionID: string,
      record: AntigravityRecord.Saved,
      start: NonNullable<ReturnType<typeof compactionStart>>,
    ) {
      if (entry.process?.session.ended) yield* restart(entry, sessionID, { reasons: ["process-exited"] })
      const live = yield* open(entry, request)
      const session = live.session
      if (session.id !== record.sessionID) {
        // agy lost the session, so there is no cached history to summarize.
        yield* stop(entry)
        entry.record = undefined
        yield* records.remove(sessionID)
        return false
      }
      // This session will hold a summary turn, so the chat moves to a fresh session next.
      entry.record = { ...record, stale: true }
      yield* records.set(sessionID, entry.record)
      yield* Effect.logInfo("antigravity compaction in session", { sessionID, agySessionID: session.id })
      yield* Effect.gen(function* () {
        yield* attempt(() => session.configure(request.model, request.effort))
        if (start.from !== undefined)
          session.begin(ConvertToAcpPrompt.content(request.prompt, start.from, session.capabilities), { noTools: true })
        if (start.parked) {
          live.waiting = undefined
          session.disableTools()
          const last = start.parked.length - 1
          for (const [index, item] of start.parked.entries()) {
            const resolved =
              index === last
                ? yield* attempt(() => AntigravityToolResult.bound(item.result, { extra: [start.note] }))
                : item.result
            session.resolve(item.id, resolved)
          }
        }
        yield* attempt(() => session.readStep(request.emit))
      }).pipe(
        Effect.tapError(
          Effect.fnUntraced(function* () {
            // After a failure we cannot tell what agy kept.
            yield* stop(entry).pipe(Effect.catch((error) => Effect.logWarning(error)))
            entry.record = undefined
            yield* records.remove(sessionID)
          }),
        ),
        Effect.ensuring(attempt(() => session.cancel()).pipe(Effect.catch((error) => Effect.logWarning(error)))),
      )
      // The pre-compaction session will not be reused, so release its process immediately.
      yield* stop(entry).pipe(Effect.catch((error) => Effect.logWarning(error)))
      return true
    })

    // False when the chat has no agy session that can take the compaction.
    const compact = Effect.fn("AntigravitySessions.compact")(function* (request: Request, sessionID: string) {
      // A busy chat means a background summary, which must not wait for it or interrupt it.
      if (entries.get(sessionID)?.active) return false
      const entry = entryFor(sessionID)
      return yield* entry.lock.withPermit(
        Effect.gen(function* () {
          entry.record ??= yield* records.get(sessionID)
          const record = entry.record
          const start = record && !record.stale ? compactionStart(entry, request, record.history) : undefined
          if (!record || !start) return false
          if (entry.idle) {
            yield* Fiber.interrupt(entry.idle)
            entry.idle = undefined
          }
          entry.active = yield* Effect.withFiber(Effect.succeed)
          return yield* summarize(entry, request, sessionID, record, start).pipe(
            Effect.ensuring(release(entry, sessionID)),
          )
        }),
      )
    })

    const entryFor = (sessionID: string | undefined) => {
      const existing = sessionID ? entries.get(sessionID) : undefined
      if (existing) return existing
      const entry: Entry = { lock: Semaphore.makeUnsafe(1) }
      if (!sessionID) {
        temporary.add(entry)
        return entry
      }
      entries.set(sessionID, entry)
      return entry
    }

    const run = Effect.fn("AntigravitySessions.run")(function* (asked: Request) {
      if (asked.compaction !== undefined && (yield* compact(asked, asked.compaction))) return
      // A compaction in its own process only writes text.
      const request = asked.compaction === undefined ? asked : { ...asked, compaction: undefined, tools: [] }
      const entry = entryFor(request.sessionID)
      yield* entry.lock.withPermit(
        Effect.gen(function* () {
          if (entry.idle) {
            yield* Fiber.interrupt(entry.idle)
            entry.idle = undefined
          }
          entry.active = yield* Effect.withFiber(Effect.succeed)
          const prepared = yield* prepare(entry, request)
          yield* turn(entry, request, prepared.start, "continuation" in prepared ? prepared.continuation : undefined)
        }).pipe(Effect.ensuring(release(entry, request.sessionID))),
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

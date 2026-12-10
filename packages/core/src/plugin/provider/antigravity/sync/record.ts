export * as AntigravityRecord from "./record.js"

import { Effect, Option, Schema } from "effect"

const Saved = Schema.Struct({
  // The ACP session that holds the conversation inside agy
  sessionID: Schema.String,
  // Fingerprints of the OpenCode history it has received
  history: Schema.Array(Schema.String),
  // agy's session lacks something a chat needs, so the next chat request replays the history into a new one.
  stale: Schema.optional(Schema.Boolean),
})
export type Saved = typeof Saved.Type

export interface Storage {
  readonly get: (key: string) => Effect.Effect<unknown>
  readonly set: (key: string, value: Saved) => Effect.Effect<void>
  readonly remove: (key: string) => Effect.Effect<void>
}

export function make(storage: Storage) {
  const key = (sessionID: string) => `sessions/${sessionID}`
  return {
    get: Effect.fn("AntigravityRecord.get")(function* (sessionID: string) {
      return Option.getOrUndefined(Schema.decodeUnknownOption(Saved)(yield* storage.get(key(sessionID))))
    }),
    set: (sessionID: string, record: Saved) => storage.set(key(sessionID), record),
    remove: (sessionID: string) => storage.remove(key(sessionID)),
  }
}

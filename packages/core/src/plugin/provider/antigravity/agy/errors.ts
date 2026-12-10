export * as AntigravityError from "./errors.js"

import { AIError, QuotaExceededError } from "@opencode/ai/effect"

export const MISSING =
  "Antigravity CLI (agy) not found. Install it from https://antigravity.google and make sure `agy` is on PATH."
export const SIGN_IN = "Antigravity CLI is not signed in. Run `agy login` in a terminal, then try again."

export class AuthRequired extends Error {
  readonly authRequired = true

  constructor(options?: ErrorOptions) {
    super(SIGN_IN, options)
  }
}

// ACP errors arrive as JSON-RPC error objects, with the useful detail often only in `data`.
function rpc(error: unknown) {
  if (typeof error !== "object" || error === null || !("code" in error) || typeof error.code !== "number") return
  const message = "message" in error && typeof error.message === "string" ? error.message : "Unknown error"
  const data = "data" in error && error.data !== undefined ? error.data : undefined
  return {
    code: error.code,
    message,
    detail: data === undefined ? message : `${message}: ${typeof data === "string" ? data : JSON.stringify(data)}`,
  }
}

// A spent quota or a rate limit that agy reports as a failed request instead of a refusal
const LIMITED =
  /\b429\b|\bquota (exceeded|exhausted)|\bexceeded (your )?quota|\brate[ _-]?limit|resource[ _-]?exhausted|too many requests/i

// agy 1.5 answers with an internal error when it has no sign-in and no display to open a browser on.
export function isAuthRequired(error: unknown) {
  const found = rpc(error)
  if (found?.code === -32603) return found.message.startsWith("No browser is available here")
  return found?.code === -32000
}

// agy answers session/new with "Internal error" when its runtime cannot reach its local harness.
export function opening(error: unknown) {
  if (error instanceof AuthRequired) return error
  if (isAuthRequired(error)) return new AuthRequired({ cause: error })
  const found = rpc(error)
  if (found?.code !== -32603) return from(error)
  return new Error(
    `Antigravity could not start a session (${found.detail}). Its local runtime may be unreachable: check that no firewall or proxy blocks connections to 127.0.0.1, then try again.`,
    { cause: error },
  )
}

export function from(error: unknown) {
  if (error instanceof Error && !("code" in error)) return error
  if (isAuthRequired(error)) return new AuthRequired({ cause: error })
  const found = rpc(error)
  if (found && (found.code === 429 || LIMITED.test(found.detail)))
    return new AIError({ reason: new QuotaExceededError({ message: `Antigravity: ${found.detail}`, cause: error }) })
  if (found) return new Error(`Antigravity: ${found.detail}`, { cause: error })
  return error instanceof Error ? error : new Error(String(error))
}

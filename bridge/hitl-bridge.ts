/**
 * modules/hitl-bridge.ts — server-side HITL permission bridge (OpenCode 2 V2).
 *
 * For agents in TARGET_AGENTS, an `ask` permission is delegated to hitl-core
 * (default http://127.0.0.1:7678): POST /approvals creates the review request,
 * then GET /approvals/{request_id} waits for a signed decision. The decision's
 * HMAC-SHA256 signature and locked fields are verified (canonical JSON, same
 * contract as hitl-sdk) before event.effect is set. A time-windowed policy
 * bypass returned inline by POST /approvals (`bypassed` + signed `response`)
 * applies immediately without polling, after the same verification. Timeout,
 * backend error, missing config or bad signature always fail closed to "deny".
 *
 * The session token is read from HITL_SESSION_TOKEN (or HITL_TOKEN) and
 * injected into OpenCode Web over its own authenticated SSE channel
 * (`rpc.hitl.session`), never hardcoded in the browser plugin.
 *
 * No conversation messages are injected by this module, so the hook standard's
 * `synthetic: true` message rule does not apply.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { Rpc } from "@opencode/plugin/rpc"
import { agentIn, trace } from "../lib/api.ts"

export const TARGET_AGENTS = ["Dona", "Jarvis"] as const

const DEFAULT_URL = "http://127.0.0.1:7678"
const DEFAULT_TIMEOUT_SEC = 600
const DEFAULT_POLL_MS = 500
const ALLOWED_STATUS = ["approved", "adjusted", "rejected"] as const
const LOCKED_FIELDS = ["action", "sessionID", "resources"]
const SECRET_KEY = /(token|secret|password|passwd|api[_-]?key|authorization|cookie|private[_-]?key)/i

const HitlSession = Rpc.define({
  id: "hitl",
  methods: {},
  events: {
    session: {
      schema: {
        type: "object",
        properties: {
          token: { type: "string" },
          url: { type: "string" },
        },
        required: ["token"],
        additionalProperties: false,
      },
    },
  },
})

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(",")}}`
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[truncated]"
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitize(item, depth + 1))
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY.test(key) ? "[redacted]" : sanitize(item, depth + 1)
    }
    return out
  }
  if (typeof value === "string" && value.length > 20000) return `${value.slice(0, 20000)}\n[truncated]`
  return value
}

function getPath(data: unknown, path: string): unknown {
  let cur: any = data
  for (const part of path.split(".")) {
    if (cur === null || typeof cur !== "object" || !(part in cur)) return undefined
    cur = cur[part]
  }
  return cur
}

function validateLocked(original: unknown, edited: unknown, locked: string[]): string | null {
  for (const path of locked) {
    if (canonical(getPath(original, path)) !== canonical(getPath(edited, path))) {
      return `locked field modified: ${path}`
    }
  }
  return null
}

function verifySignature(response: any, secret: string): boolean {
  if (!secret || typeof response?.signature !== "string" || response.signature.length !== 64) return false
  const body = {
    request_id: response.request_id,
    status: response.status,
    payload: response.payload,
    comment: response.comment ?? "",
    edited: response.edited ?? false,
    reviewer: response.reviewer ?? "",
    nonce: response.nonce,
    timestamp: response.timestamp,
  }
  const expected = createHmac("sha256", secret).update(canonical(body), "utf8").digest()
  const actual = Buffer.from(response.signature, "hex")
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function verifyDecision(
  response: any,
  requestId: string,
  original: any,
  locked: string[],
  secret: string,
): "allow" | "deny" {
  if (!ALLOWED_STATUS.includes(response?.status)) throw new Error(`invalid decision status: ${response?.status}`)
  if (response.request_id !== requestId) throw new Error("decision request_id mismatch")
  if (!verifySignature(response, secret)) throw new Error("invalid HITL signature")
  const lockError = validateLocked(original, response.payload, locked)
  if (lockError) throw new Error(lockError)
  return response.status === "approved" || response.status === "adjusted" ? "allow" : "deny"
}

function riskOf(action: string): "low" | "medium" | "high" | "critical" {
  if (/(rm|kill|sudo|deploy|publish|send|delete)/i.test(action)) return "high"
  return "medium"
}

function numericEnv(name: string, fallback: number): number {
  const raw = Number(process.env[name])
  return Number.isFinite(raw) && raw > 0 ? raw : fallback
}

async function api(
  url: string,
  path: string,
  token: string,
  method: "GET" | "POST",
  body?: unknown,
  timeoutMs = 5000,
): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(`${url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    })
    if (!response.ok) throw new Error(`hitl-core HTTP ${response.status}: ${path}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

async function bridge(event: any, rpc: any): Promise<void> {
  const url = (process.env.HITL_URL || DEFAULT_URL).replace(/\/+$/, "")
  const token = process.env.HITL_SESSION_TOKEN || process.env.HITL_TOKEN || ""
  const secret = process.env.HITL_SIGNING_SECRET || ""
  if (!token || !secret) {
    throw new Error("HITL_SESSION_TOKEN and HITL_SIGNING_SECRET are required")
  }

  const now = Date.now()
  const timeoutMs = numericEnv("HITL_TIMEOUT_SEC", DEFAULT_TIMEOUT_SEC) * 1000
  const pollMs = numericEnv("HITL_POLL_MS", DEFAULT_POLL_MS)
  const requestId = randomUUID().replace(/-/g, "")
  const action = String(event.action || "permission")
  const resources = Array.isArray(event.resources) ? event.resources.map(String) : []
  const metadata = sanitize(event.metadata ?? {}) as Record<string, unknown>
  const payload = sanitize({
    action,
    resources,
    sessionID: String(event.sessionID || ""),
    agent: String(event.agent || ""),
    metadata,
    source: event.source ?? null,
  })
  const request = {
    request_id: requestId,
    service: "opencode",
    action,
    actor: String(event.agent || "unknown"),
    rationale: String(metadata.rationale ?? metadata.reason ?? `Permission "${action}" requires human approval`),
    payload,
    original_payload: JSON.parse(canonical(payload)),
    display_context: {
      sessionID: String(event.sessionID || ""),
      agent: String(event.agent || ""),
      action,
      resources,
    },
    locked_fields: LOCKED_FIELDS,
    review_mode: "card",
    risk_level: riskOf(action),
    expires_at: (now + timeoutMs) / 1000,
    created_at: now / 1000,
    callback_url: null,
  }

  // Inject the session token into the web UI just before the card is shown.
  try {
    await rpc?.events.emit("session", { token, url })
  } catch (error) {
    trace("hitl-bridge", "token injection failed", { error: String(error) })
  }

  const created = await api(url, "/approvals", token, "POST", request)
  if (created?.bypassed && created.response) {
    const response = created.response
    if (response.status !== "approved") throw new Error(`invalid bypass status: ${response.status}`)
    event.effect = verifyDecision(response, requestId, request.original_payload, LOCKED_FIELDS, secret)
    trace("hitl.bypass", "policy bypass", {
      action,
      request_id: requestId,
      reviewer: response.reviewer,
      comment: response.comment,
    })
    return
  }
  const deadline = Math.min(now + timeoutMs, request.expires_at * 1000)
  while (Date.now() < deadline) {
    const data = await api(url, `/approvals/${encodeURIComponent(requestId)}`, token, "GET")
    if (data && data.status !== "pending" && data.response) {
      const response = data.response
      const effect = verifyDecision(response, requestId, request.original_payload, LOCKED_FIELDS, secret)
      event.effect = effect
      if (effect === "deny") event.message = String(response.comment || "Rejected via HITL")
      return
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(0, deadline - Date.now()))))
  }
  throw new Error("approval timed out")
}

export async function register(ctx: any): Promise<(() => void) | void> {
  let rpc: any
  try {
    rpc = await ctx.rpc?.register(HitlSession, {})
  } catch (error) {
    trace("hitl-bridge", "rpc register failed", { error: String(error) })
  }

  await ctx.permission.hook("evaluate", async (event: any) => {
    if (!agentIn(event?.agent, TARGET_AGENTS)) return
    if (event.effect !== "ask") return
    try {
      await bridge(event, rpc)
      trace("hitl-bridge", "resolved", { action: event.action, effect: event.effect })
    } catch (error) {
      event.effect = "deny"
      event.message = `HITL fail-closed: ${error instanceof Error ? error.message : String(error)}`
      trace("hitl-bridge", "fail-closed", { action: event.action, error: event.message })
    }
  })
}

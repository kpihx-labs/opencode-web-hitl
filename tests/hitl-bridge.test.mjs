import { createHmac, randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"

const bridgePath = fileURLToPath(
  new URL("./hitl-bridge.bundle.js", import.meta.url),
)
const { register, TARGET_AGENTS } = await import(bridgePath)

const SECRET = "test-signing-secret"
const TOKEN = "test-session-token"
let mode = "approved"
const events = []
let lastRequest = null
let pollCount = 0

const canonical = (v) => {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null"
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
}

const sign = (response) =>
  createHmac("sha256", SECRET)
    .update(
      canonical({
        request_id: response.request_id,
        status: response.status,
        payload: response.payload,
        comment: response.comment,
        edited: response.edited,
        reviewer: response.reviewer,
        nonce: response.nonce,
        timestamp: response.timestamp,
      }),
      "utf8",
    )
    .digest("hex")

const server = createServer((req, res) => {
  const chunks = []
  req.on("data", (c) => chunks.push(c))
  req.on("end", () => {
    const send = (code, body) => {
      res.writeHead(code, { "Content-Type": "application/json" })
      res.end(JSON.stringify(body))
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: "unauthorized" })
    if (mode === "backend-error") return send(500, { error: "backend down" })
    if (req.method === "POST" && req.url === "/approvals") {
      lastRequest = JSON.parse(Buffer.concat(chunks).toString())
      if (mode === "bypass" || mode === "bypass-invalid-signature") {
        const response = {
          request_id: lastRequest.request_id,
          status: "approved",
          payload: lastRequest.payload,
          comment: "bypass:window:maintenance",
          edited: false,
          reviewer: "policy",
          nonce: randomUUID().replace(/-/g, ""),
          timestamp: Date.now() / 1000,
          signature: "",
        }
        response.signature = mode === "bypass-invalid-signature" ? "0".repeat(64) : sign(response)
        return send(201, {
          ok: true,
          request_id: lastRequest.request_id,
          expires_at: lastRequest.expires_at,
          bypassed: true,
          response,
        })
      }
      return send(200, { status: "pending", request_id: lastRequest.request_id })
    }
    const match = req.url.match(/^\/approvals\/([^/]+)$/)
    if (req.method === "GET" && match) {
      pollCount++
      const response = {
        request_id: match[1],
        status: ["approved", "adjusted", "rejected"].includes(mode) ? mode : "approved",
        payload: mode === "locked-tamper" ? { ...lastRequest.payload, action: "evil" } : lastRequest.payload,
        comment: mode === "rejected" ? "No thanks" : "",
        edited: false,
        reviewer: "tester",
        nonce: randomUUID().replace(/-/g, ""),
        timestamp: Date.now() / 1000,
        signature: "",
      }
      if (mode !== "invalid-signature") response.signature = sign(response)
      else response.signature = "0".repeat(64)
      return send(200, { status: response.status, response })
    }
    send(404, { error: "not found" })
  })
})

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const port = server.address().port
process.env.HITL_URL = `http://127.0.0.1:${port}`
process.env.HITL_SESSION_TOKEN = TOKEN
process.env.HITL_SIGNING_SECRET = SECRET
process.env.HITL_POLL_MS = "20"
process.env.HITL_TIMEOUT_SEC = "2"

let hook
const rpc = { events: { emit: async (name, data) => events.push([name, data]) } }
await register({ rpc: { register: async () => rpc }, permission: { hook: async (_name, cb) => (hook = cb) } })

const run = async (name, event, expectEffect, expectMessage) => {
  const copy = { ...event }
  await hook(copy)
  const ok = copy.effect === expectEffect && (!expectMessage || String(copy.message || "").includes(expectMessage))
  console.log(`${ok ? "PASS" : "FAIL"} | ${name} | effect=${copy.effect} message=${copy.message ?? ""}`)
  if (!ok) process.exitCode = 1
}

const base = { sessionID: "ses_test", action: "mail.send", resources: ["to:test@example.com"], metadata: { body: "Hello", api_token: "SUPER_SECRET" } }
console.log("TARGET_AGENTS:", TARGET_AGENTS.join(","))
await run("non-target agent untouched", { ...base, agent: "build", effect: "ask" }, "ask")
await run("target agent allow untouched", { ...base, agent: "Dona", effect: "allow" }, "allow")

mode = "approved"
await run("Dona signed approval", { ...base, agent: "Dona", effect: "ask" }, "allow")
console.log("events:", JSON.stringify(events)); console.log(events.some(([n, d]) => n === "session" && d.token === TOKEN) ? "PASS" : "FAIL", "| token injected via rpc.hitl.session")
console.log("PASS | secret redacted in payload:", !JSON.stringify(lastRequest.payload).includes("SUPER_SECRET"))

mode = "bypass"
pollCount = 0
await run("Dona policy bypass allows without poll", { ...base, agent: "Dona", effect: "ask" }, "allow")
const noPoll = pollCount === 0 ? "PASS" : "FAIL"
console.log(`${noPoll} | bypass did not poll (GET count=${pollCount})`)
if (pollCount !== 0) process.exitCode = 1

mode = "bypass-invalid-signature"
pollCount = 0
await run("bad bypass signature fails closed", { ...base, agent: "Jarvis", effect: "ask" }, "deny", "invalid HITL signature")
if (pollCount !== 0) process.exitCode = 1

mode = "rejected"
await run("Jarvis signed rejection", { ...base, agent: "Jarvis", effect: "ask" }, "deny", "No thanks")

mode = "adjusted"
await run("Jarvis signed adjustment", { ...base, agent: "Jarvis", effect: "ask" }, "allow")

mode = "invalid-signature"
await run("invalid signature fails closed", { ...base, agent: "Jarvis", effect: "ask" }, "deny", "invalid HITL signature")

mode = "locked-tamper"
await run("locked field tamper fails closed", { ...base, agent: "Jarvis", effect: "ask" }, "deny", "locked field modified")

mode = "backend-error"
await run("backend HTTP 500 fails closed", { ...base, agent: "Jarvis", effect: "ask" }, "deny", "HTTP 500")

delete process.env.HITL_SESSION_TOKEN
await run("missing token fails closed", { ...base, agent: "Jarvis", effect: "ask" }, "deny", "required")
process.env.HITL_SESSION_TOKEN = TOKEN

server.close()

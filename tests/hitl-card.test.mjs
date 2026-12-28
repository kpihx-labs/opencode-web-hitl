import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import vm from "node:vm"

const code = readFileSync(
  fileURLToPath(
    new URL("../web/hitl-card.js", import.meta.url),
  ),
  "utf8",
)

class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase()
    this.children = []
    this.dataset = {}
    this.style = {}
    this.listeners = {}
    this.classList = {
      toggle: (name, on) => {
        this.classes = new Set((this.classes || new Set()).add(name))
        if (!on) this.classes.delete(name)
      },
    }
    this.hidden = false
    this.value = ""
    this.type = ""
  }
  appendChild(child) {
    this.children.push(child)
    child.parent = this
    return child
  }
  append(...items) {
    for (const item of items) this.appendChild(item)
  }
  replaceChildren(...items) {
    this.children = []
    this.append(...items)
  }
  addEventListener(type, fn) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  dispatch(type, event = {}) {
    for (const fn of this.listeners[type] || []) fn(event)
  }
  querySelector(selector) {
    const match = selector.match(/^\[data-countdown="(.+)"\]$/)
    if (!match) return null
    const walk = (node) => {
      for (const child of node.children) {
        if (child.dataset?.countdown === match[1]) return child
        const found = walk(child)
        if (found) return found
      }
      return null
    }
    return walk(this)
  }
  findAll(predicate) {
    const out = []
    const walk = (node) => {
      if (predicate(node)) out.push(node)
      for (const child of node.children) walk(child)
    }
    walk(this)
    return out
  }
  get textContent() {
    return this._text ?? this.children.map((c) => c.textContent).join("")
  }
  set textContent(v) {
    this._text = String(v)
    this.children = []
  }
}

const byId = new Map()
const document = {
  head: new Element("head"),
  body: new Element("body"),
  createElement: (tag) => new Element(tag),
  getElementById: (id) => byId.get(id) || null,
  addEventListener: (type, fn) => {
    ;(document.listeners ||= {})[type] = fn
  },
}
const origCreate = document.createElement.bind(document)
document.createElement = (tag) => {
  const el = origCreate(tag)
  Object.defineProperty(el, "id", {
    get: () => el._id,
    set: (v) => {
      el._id = v
      byId.set(v, el)
    },
  })
  return el
}

const fetchCalls = []
const approval = {
  request_id: "req_12345678",
  service: "mail-proxy",
  action: "send",
  actor: "Jarvis",
  rationale: "Send weekly report",
  payload: {
    to: "team@example.com",
    subject: "Report",
    body: "Hello team",
    attachments: ["report.pdf"],
    signature: "Sincerely",
  },
  original_payload: {
    to: "team@example.com",
    subject: "Report",
    body: "Hello team",
    attachments: ["report.pdf"],
    signature: "Sincerely",
  },
  display_context: { sessionID: "ses_test" },
  locked_fields: ["to", "attachments"],
  expires_at: Date.now() / 1000 + 300,
  status: "pending",
}

const fetch = async (url, options = {}) => {
  fetchCalls.push([url, options])
  if (url === "/api/event") return {}
  if (url.endsWith("/approvals")) {
    return { ok: true, json: async () => [approval] }
  }
  if (url.endsWith("/events")) {
    return {
      ok: true,
      body: {
        getReader: async () => ({
          read: async () => new Promise(() => {}),
        }),
      },
    }
  }
  if (url.endsWith("/decision")) return { ok: true, status: 200, json: async () => ({}) }
  return { ok: false, status: 404 }
}

const esInstances = []
class EventSource {
  constructor(url) {
    this.url = url
    esInstances.push(this)
  }
}

const window = { __HITL_URL__: "127.0.0.1:7678" }
const sandbox = {
  window,
  document,
  EventSource,
  fetch,
  crypto: { randomUUID: () => "11111111-2222-3333-4444-555555555555" },
  setInterval: () => 0,
  setTimeout: () => 0,
  clearInterval: () => {},
  TextDecoder,
  CSS: { escape: (s) => s },
  console,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(code, sandbox)

await new Promise((r) => setImmediate(r))
const root = byId.get("hitl-card-root")
const cards = root.findAll((n) => n.className === "hitl-card")
console.log("cards:", cards.length)
const locked = root.findAll((n) => n.className === "hitl-field hitl-locked")
const editable = root.findAll((n) => n.className === "hitl-field")
console.log("locked:", locked.length, "editable:", editable.length)
console.log("countdown:", root.querySelector('[data-countdown="req_12345678"]').textContent)
console.log("basic render:", cards.length === 1 && locked.length === 2 && editable.length === 3 ? "PASS" : "FAIL")

// Esc defers without POST
document.listeners.keydown({ key: "Escape" })
console.log("Esc defer:", root.findAll((n) => n.className === "hitl-chip").length === 1 && !fetchCalls.some(([u]) => u.includes("/decision")) ? "PASS" : "FAIL")
root.findAll((n) => n.className === "hitl-chip")[0].dispatch("click")

// Edit body field then Approve
const bodyInput = root.findAll((n) => n.tagName === "INPUT" || n.tagName === "TEXTAREA").find((n) => n.value === "Hello team")
bodyInput.value = "Hello everyone"
bodyInput.dispatch("input")
const approveButton = root.findAll((n) => n.className === "hitl-approve")[0]
console.log("approve disabled before token:", approveButton.disabled)
esInstances[0].onmessage({ data: JSON.stringify({ type: "rpc.hitl.session", data: { token: "sse-injected-token" } }) })
const approveEnabled = root.findAll((n) => n.className === "hitl-approve")[0]
console.log("token via rpc.hitl.session:", !approveEnabled.disabled ? "PASS" : "FAIL")
// Inject token via rpc.hitl.session event on OpenCode SSE
const ocSource = fetchCalls.find(([u]) => u === "/api/event") && sandbox.document ? null : null
for (const ctor of [EventSource]) {
  void ctor
}
// simulate injected token by sending SSE message through the EventSource instance
const sources = []
const OrigES = EventSource
sandbox.EventSource = class extends OrigES {
  constructor(url) {
    super(url)
    sources.push(this)
  }
}
// Token injection handled in separate check below via window property (Lens injection path)
window.__HITL_SESSION_TOKEN__ = "injected-session-token"
// reload script context with token present to test POST path
const sandbox2 = { ...sandbox, window: { __HITL_URL__: "127.0.0.1:7678", __HITL_SESSION_TOKEN__: "injected-session-token" } }
sandbox2.globalThis = sandbox2
vm.createContext(sandbox2)
const byId2 = new Map()
sandbox2.document = {
  ...document,
  createElement: (tag) => {
    const el = origCreate(tag)
    Object.defineProperty(el, "id", {
      get: () => el._id,
      set: (v) => {
        el._id = v
        byId2.set(v, el)
      },
    })
    return el
  },
  getElementById: (id) => byId2.get(id) || null,
}
sandbox2.document.head = new Element("head")
sandbox2.document.body = new Element("body")
vm.runInContext(code, sandbox2)
await new Promise((r) => setImmediate(r))
const root2 = byId2.get("hitl-card-root")
const body2 = root2.findAll((n) => n.tagName === "INPUT" || n.tagName === "TEXTAREA").find((n) => n.value === "Hello team")
body2.value = "Hello everyone"
body2.dispatch("input")
root2.findAll((n) => n.className === "hitl-approve")[0].dispatch("click")
await new Promise((r) => setImmediate(r))
const decision = fetchCalls.find(([u]) => u.includes("/decision"))
console.log("decision URL:", decision?.[0])
console.log("POST signed decision:", decision?.[1]?.headers?.Authorization === "Bearer injected-session-token" ? "PASS" : "FAIL")
const body = JSON.parse(decision?.[1]?.body || "{}")
console.log("decision payload:", body.status, body.edited, body.payload?.body, "nonce", Boolean(body.nonce), "timestamp", Boolean(body.timestamp))
console.log("no token in DOM:", !root2.textContent.includes("injected-session-token") ? "PASS" : "FAIL")
process.exit(0)

/**
 * Universal HITL approval card — Lens v2 browser plugin for OpenCode Web.
 *
 * Shows pending approvals from hitl-core (default http://127.0.0.1:7678,
 * override with window.__HITL_URL__) as an airy, non-modal pop-up. Sources:
 *   - GET /events (SSE stream, read with fetch so Authorization is supported)
 *   - GET /approvals (fallback/keepalive polling)
 *
 * Decisions are POSTed to /approvals/{request_id}/decision with the session
 * token injected by the server plugin (rpc.hitl.session on /api/event, or
 * window.__HITL_SESSION_TOKEN__ when Lens injects it into the HTML). hitl-core
 * signs the decision with HITL_SIGNING_SECRET; the signing secret and the
 * session token never enter the DOM. Esc dismisses (defers) without deciding.
 */
(() => {
  if (window.__hitlCardLoaded) return
  window.__hitlCardLoaded = true

  const DEFAULT_URL = "http://127.0.0.1:7678"
  const POLL_MS = 2000
  const RECONNECT_MS = 4000
  const STYLE_ID = "hitl-card-style"
  const ROOT_ID = "hitl-card-root"

  // Session token lives in this closure only — never in DOM or globals.
  let sessionToken = ""
  let render = () => {}
  const injectToken = (token) => {
    if (typeof token === "string" && token.trim() && token.trim() !== sessionToken) {
      sessionToken = token.trim()
      render()
    }
  }
  injectToken(window.__HITL_SESSION_TOKEN__ || window.__HITL_TOKEN__)

  const baseUrl = () => {
    const raw =
      typeof window.__HITL_URL__ === "string" && window.__HITL_URL__.trim()
        ? window.__HITL_URL__.trim()
        : DEFAULT_URL
    return (/^https?:\/\//i.test(raw) ? raw : `http://${raw}`).replace(/\/+$/, "")
  }

  const authHeaders = () => {
    const headers = { "Content-Type": "application/json" }
    if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`
    return headers
  }

  const clone = (value) => JSON.parse(JSON.stringify(value))
  const canonical = (value) => {
    if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`
  }
  const getPath = (data, path) => {
    let cur = data
    for (const part of path.split(".")) {
      if (cur === null || typeof cur !== "object" || !(part in cur)) return undefined
      cur = cur[part]
    }
    return cur
  }
  const setPath = (data, path, value) => {
    const parts = path.split(".")
    let cur = data
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i]
      if (cur[part] === null || typeof cur[part] !== "object") {
        cur[part] = /^\d+$/.test(parts[i + 1]) ? [] : {}
      }
      cur = cur[part]
    }
    cur[parts[parts.length - 1]] = value
  }
  const isLocked = (path, locked) =>
    locked.some((rule) => rule === "*" || path === rule || path.startsWith(`${rule}.`))
  const requestId = (approval) => String(approval?.request_id ?? approval?.id ?? "")
  const isPending = (approval) =>
    Boolean(approval) &&
    (!approval.status || approval.status === "pending") &&
    Number(approval.expires_at || 0) * 1000 > Date.now()

  const approvals = new Map()
  const drafts = new Map()
  const errors = new Map()
  const submitting = new Set()
  let dismissed = false

  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement("style")
    style.id = STYLE_ID
    style.textContent = `
      #${ROOT_ID} {
        position: fixed; right: 18px; bottom: 18px; z-index: 2147483600;
        display: flex; flex-direction: column; align-items: flex-end; gap: 12px;
        max-width: min(580px, calc(100vw - 36px)); max-height: calc(100vh - 36px);
        pointer-events: none; font: 13px/1.5 system-ui, -apple-system, sans-serif;
        color: var(--v2-text-base, #e7e9ee);
      }
      #${ROOT_ID} * { box-sizing: border-box; }
      #${ROOT_ID}[hidden] { display: none; }
      #${ROOT_ID} .hitl-stack {
        display: flex; flex-direction: column; gap: 12px; width: 100%;
        overflow-y: auto; padding: 2px; pointer-events: auto;
      }
      #${ROOT_ID} .hitl-card {
        background: var(--v2-background-panel, rgba(22, 24, 30, 0.96));
        border: 1px solid var(--v2-background-border, rgba(255, 255, 255, 0.12));
        border-radius: 14px; box-shadow: 0 12px 36px rgba(0, 0, 0, 0.38);
        padding: 18px 20px; backdrop-filter: blur(12px);
      }
      #${ROOT_ID} .hitl-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      #${ROOT_ID} .hitl-service {
        font: 600 11px/1 ui-monospace, monospace; letter-spacing: 0.06em;
        text-transform: uppercase; color: var(--v2-hue-interactive-200, #7dd3fc);
        background: rgba(125, 211, 252, 0.10); border-radius: 999px; padding: 5px 9px;
      }
      #${ROOT_ID} .hitl-countdown { font: 500 12px/1 ui-monospace, monospace; opacity: 0.75; }
      #${ROOT_ID} .hitl-countdown.hitl-urgent { color: #fb923c; opacity: 1; }
      #${ROOT_ID} .hitl-title { margin: 10px 0 4px; font-size: 16px; font-weight: 600; word-break: break-word; }
      #${ROOT_ID} .hitl-meta { margin: 0 0 12px; font-size: 12px; opacity: 0.68; word-break: break-word; }
      #${ROOT_ID} .hitl-rationale {
        margin: 0 0 14px; padding: 10px 12px; border-radius: 8px;
        background: var(--v2-background-secondary, rgba(255, 255, 255, 0.04));
        white-space: pre-wrap; word-break: break-word;
      }
      #${ROOT_ID} .hitl-section-title {
        font: 600 11px/1 ui-monospace, monospace; letter-spacing: 0.06em;
        text-transform: uppercase; opacity: 0.6; margin: 0 0 8px;
      }
      #${ROOT_ID} .hitl-fields {
        display: flex; flex-direction: column; gap: 9px; max-height: 38vh;
        overflow-y: auto; margin-bottom: 14px;
      }
      #${ROOT_ID} .hitl-field { display: flex; flex-direction: column; gap: 4px; }
      #${ROOT_ID} .hitl-label {
        font: 500 11px/1.3 ui-monospace, monospace; opacity: 0.72;
        display: flex; align-items: center; gap: 6px; word-break: break-all;
      }
      #${ROOT_ID} .hitl-field input, #${ROOT_ID} .hitl-field textarea, #${ROOT_ID} .hitl-field select {
        width: 100%; border-radius: 8px; padding: 8px 10px;
        border: 1px solid var(--v2-background-border, rgba(255, 255, 255, 0.14));
        background: var(--v2-background-secondary, rgba(255, 255, 255, 0.04));
        color: inherit; font: inherit; outline: none;
      }
      #${ROOT_ID} .hitl-field input:focus, #${ROOT_ID} .hitl-field textarea:focus {
        border-color: var(--v2-hue-interactive-200, #7dd3fc);
      }
      #${ROOT_ID} .hitl-field textarea { resize: vertical; min-height: 60px; white-space: pre-wrap; }
      #${ROOT_ID} .hitl-locked input, #${ROOT_ID} .hitl-locked textarea, #${ROOT_ID} .hitl-locked select {
        opacity: 0.62; cursor: not-allowed; font-style: italic;
        background: rgba(255, 255, 255, 0.02);
      }
      #${ROOT_ID} .hitl-comment {
        width: 100%; border-radius: 8px; padding: 8px 10px; margin: 2px 0 12px;
        border: 1px solid var(--v2-background-border, rgba(255, 255, 255, 0.14));
        background: var(--v2-background-secondary, rgba(255, 255, 255, 0.04));
        color: inherit; font: inherit; resize: vertical; min-height: 52px;
      }
      #${ROOT_ID} .hitl-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      #${ROOT_ID} .hitl-actions button, #${ROOT_ID} .hitl-chip {
        cursor: pointer; border-radius: 8px; padding: 7px 13px;
        border: 1px solid var(--v2-background-border, rgba(255, 255, 255, 0.14));
        background: var(--v2-background-secondary, rgba(255, 255, 255, 0.05));
        color: inherit; font: 600 12px/1.3 inherit;
      }
      #${ROOT_ID} .hitl-actions button:hover, #${ROOT_ID} .hitl-chip:hover { filter: brightness(1.15); }
      #${ROOT_ID} .hitl-actions button:disabled { opacity: 0.45; cursor: not-allowed; }
      #${ROOT_ID} .hitl-approve {
        color: #052e16; background: #4ade80 !important; border-color: #4ade80 !important;
      }
      #${ROOT_ID} .hitl-adjust {
        color: #082f49; background: #7dd3fc !important; border-color: #7dd3fc !important;
      }
      #${ROOT_ID} .hitl-reject {
        color: #450a0a; background: #fca5a5 !important; border-color: #fca5a5 !important;
      }
      #${ROOT_ID} .hitl-hint { margin-left: auto; font-size: 11px; opacity: 0.55; }
      #${ROOT_ID} .hitl-error {
        margin: 10px 0 0; color: #fca5a5; font-size: 12px; word-break: break-word;
      }
      #${ROOT_ID} .hitl-chip { pointer-events: auto; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35); }
    `
    document.head.appendChild(style)
  }

  const root = () => {
    let element = document.getElementById(ROOT_ID)
    if (!element) {
      element = document.createElement("div")
      element.id = ROOT_ID
      document.body.appendChild(element)
    }
    return element
  }

  const flatten = (value, prefix, out) => {
    if (value !== null && typeof value === "object") {
      const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v]) : Object.entries(value)
      if (!entries.length) {
        out.push([prefix || "payload", Array.isArray(value) ? "[]" : "{}"])
        return
      }
      for (const [key, child] of entries) {
        flatten(child, prefix ? `${prefix}.${key}` : key, out)
      }
      return
    }
    out.push([prefix || "payload", value])
  }

  const draftFor = (approval) => {
    const id = requestId(approval)
    let draft = drafts.get(id)
    if (!draft) {
      draft = { payload: clone(approval.payload ?? {}), comment: "" }
      drafts.set(id, draft)
    }
    return draft
  }

  const checkLocked = (approval, draft) => {
    const original = approval.original_payload ?? approval.payload ?? {}
    for (const path of Array.isArray(approval.locked_fields) ? approval.locked_fields : []) {
      if (canonical(getPath(original, path)) !== canonical(getPath(draft.payload, path))) {
        return `Locked field modified: ${path}`
      }
    }
    return ""
  }

  const buildCard = (approval) => {
    const id = requestId(approval)
    const locked = Array.isArray(approval.locked_fields) ? approval.locked_fields : []
    const draft = draftFor(approval)
    const card = document.createElement("section")
    card.className = "hitl-card"
    card.dataset.requestId = id

    const head = document.createElement("div")
    head.className = "hitl-head"
    const service = document.createElement("span")
    service.className = "hitl-service"
    service.textContent = String(approval.service || "hitl")
    const countdown = document.createElement("span")
    countdown.className = "hitl-countdown"
    countdown.dataset.countdown = id
    head.append(service, countdown)
    card.appendChild(head)

    const title = document.createElement("h2")
    title.className = "hitl-title"
    title.textContent = String(approval.action || "Approval required")
    card.appendChild(title)

    const metaParts = [approval.actor ? `Actor: ${approval.actor}` : ""]
    const context = approval.display_context ?? {}
    if (context.sessionID) metaParts.push(`Session: ${context.sessionID}`)
    if (approval.risk_level) metaParts.push(`Risk: ${approval.risk_level}`)
    const meta = document.createElement("p")
    meta.className = "hitl-meta"
    meta.textContent = metaParts.filter(Boolean).join(" · ")
    card.appendChild(meta)

    if (approval.rationale) {
      const rationale = document.createElement("p")
      rationale.className = "hitl-rationale"
      rationale.textContent = String(approval.rationale)
      card.appendChild(rationale)
    }

    const sectionTitle = document.createElement("div")
    sectionTitle.className = "hitl-section-title"
    sectionTitle.textContent = "Payload"
    card.appendChild(sectionTitle)

    const fields = document.createElement("div")
    fields.className = "hitl-fields"
    const leaves = []
    flatten(draft.payload, "", leaves)
    for (const [path, value] of leaves) {
      const lockedField = isLocked(path, locked)
      const row = document.createElement("label")
      row.className = lockedField ? "hitl-field hitl-locked" : "hitl-field"

      const label = document.createElement("span")
      label.className = "hitl-label"
      label.textContent = lockedField ? `🔒 ${path}` : path
      row.appendChild(label)

      let input
      if (typeof value === "boolean") {
        input = document.createElement("select")
        for (const option of ["true", "false"]) {
          const item = document.createElement("option")
          item.value = option
          item.textContent = option
          input.appendChild(item)
        }
        input.value = String(value)
        input.addEventListener("change", () => {
          setPath(draft.payload, path, input.value === "true")
        })
      } else {
        const text = value === null || value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2)
        const multiline = text.includes("\n") || text.length > 90
        input = document.createElement(multiline ? "textarea" : "input")
        if (!multiline) input.type = "text"
        input.value = text
        if (!lockedField) {
          input.addEventListener("input", () => {
            const next = input.value
            let parsed = next
            if (typeof value === "number" && next.trim() !== "" && Number.isFinite(Number(next))) {
              parsed = Number(next)
            } else if (value !== null && typeof value === "object") {
              try {
                parsed = JSON.parse(next)
              } catch {
                parsed = next
              }
            }
            setPath(draft.payload, path, parsed)
          })
        }
      }
      input.readOnly = lockedField
      input.disabled = lockedField
      row.appendChild(input)
      fields.appendChild(row)
    }
    card.appendChild(fields)

    const comment = document.createElement("textarea")
    comment.className = "hitl-comment"
    comment.placeholder = "Comment (optional — recorded with the decision)"
    comment.value = draft.comment
    comment.addEventListener("input", () => {
      draft.comment = comment.value
    })
    card.appendChild(comment)

    const actions = document.createElement("div")
    actions.className = "hitl-actions"
    const makeButton = (text, cls, status) => {
      const button = document.createElement("button")
      button.type = "button"
      button.className = cls
      button.textContent = text
      button.disabled = submitting.has(id) || !sessionToken
      button.addEventListener("click", () => submitDecision(id, status, approval))
      return button
    }
    actions.append(
      makeButton("Approve", "hitl-approve", "approved"),
      makeButton("Adjust", "hitl-adjust", "adjusted"),
      makeButton("Reject", "hitl-reject", "rejected"),
    )
    const hint = document.createElement("span")
    hint.className = "hitl-hint"
    hint.textContent = "Esc to defer"
    actions.appendChild(hint)
    card.appendChild(actions)

    const error = errors.get(id)
    if (error) {
      const line = document.createElement("p")
      line.className = "hitl-error"
      line.textContent = error
      card.appendChild(line)
    }
    return card
  }

  const submitDecision = async (id, status, approval) => {
    if (!sessionToken) {
      errors.set(id, "Session token not injected yet — decision not sent (fail closed).")
      render()
      return
    }
    const draft = draftFor(approval)
    const original = approval.original_payload ?? approval.payload ?? {}
    const payload = status === "rejected" ? clone(original) : clone(draft.payload)
    const lockError = status === "rejected" ? "" : checkLocked(approval, { payload })
    if (lockError) {
      errors.set(id, lockError)
      render()
      return
    }
    const edited = canonical(payload) !== canonical(original)
    const body = {
      request_id: id,
      status,
      payload,
      comment: draft.comment,
      edited,
      reviewer: typeof window.__HITL_REVIEWER__ === "string" ? window.__HITL_REVIEWER__ : "",
      nonce: (typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`).replace(/-/g, ""),
      timestamp: Date.now() / 1000,
    }
    submitting.add(id)
    errors.delete(id)
    render()
    try {
      const response = await fetch(`${baseUrl()}/approvals/${encodeURIComponent(id)}/decision`, {
        method: "POST",
        credentials: "omit",
        headers: authHeaders(),
        body: JSON.stringify(body),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      approvals.delete(id)
      drafts.delete(id)
    } catch (error) {
      errors.set(id, `Decision failed: ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      submitting.delete(id)
      render()
    }
  }

  let renderedSignature = ""

  render = () => {
    const element = root()
    const ids = [...approvals.keys()]
    const signature = `${dismissed}|${Boolean(sessionToken)}|${ids.map((id) => canonical(approvals.get(id))).join("|")}|${[...submitting].join(",")}|${[...errors].join(",")}`
    if (signature === renderedSignature) {
      updateCountdowns()
      return
    }
    renderedSignature = signature
    if (dismissed || !ids.length) {
      element.hidden = true
      element.replaceChildren()
      if (!dismissed) return
      // Dismissed (deferred): show a compact reopen chip while approvals remain.
      const chip = document.createElement("button")
      chip.type = "button"
      chip.className = "hitl-chip"
      chip.textContent = `🔐 ${ids.length} approval${ids.length === 1 ? "" : "s"} pending`
      chip.addEventListener("click", () => {
        dismissed = false
        render()
      })
      element.replaceChildren(chip)
      element.hidden = false
      return
    }
    const stack = document.createElement("div")
    stack.className = "hitl-stack"
    for (const id of ids) {
      stack.appendChild(buildCard(approvals.get(id)))
    }
    element.replaceChildren(stack)
    element.hidden = false
    updateCountdowns()
  }

  const formatRemaining = (ms) => {
    const total = Math.max(0, Math.ceil(ms / 1000))
    const minutes = Math.floor(total / 60)
    const seconds = total % 60
    return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
  }

  const updateCountdowns = () => {
    let changed = false
    for (const [id, approval] of approvals) {
      const remaining = Number(approval.expires_at || 0) * 1000 - Date.now()
      if (remaining <= 0) {
        approvals.delete(id)
        drafts.delete(id)
        errors.delete(id)
        changed = true
        continue
      }
      const node = root().querySelector(`[data-countdown="${CSS.escape(id)}"]`)
      if (node) {
        node.textContent = `Expires in ${formatRemaining(remaining)}`
        node.classList.toggle("hitl-urgent", remaining < 60_000)
      }
    }
    if (changed) render()
  }

  const ingest = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) ingest(item)
      return
    }
    if (!value || typeof value !== "object") return
    if (typeof value.token === "string" && String(value.type ?? "").includes("hitl")) {
      injectToken(value.token)
    }
    if (Array.isArray(value.approvals)) return ingest(value.approvals)
    if (Array.isArray(value.requests)) return ingest(value.requests)
    const data = value.data && typeof value.data === "object" ? value.data : value
    const id = requestId(data)
    if (!id) return
    if (isPending(data)) {
      const previous = approvals.get(id)
      if (!previous || canonical(previous) !== canonical(data)) approvals.set(id, data)
    } else {
      approvals.delete(id)
      drafts.delete(id)
      errors.delete(id)
    }
  }

  const pollApprovals = async () => {
    try {
      const response = await fetch(`${baseUrl()}/approvals`, {
        credentials: "omit",
        headers: authHeaders(),
      })
      if (!response.ok) return
      ingest(await response.json())
      render()
    } catch {
      // Backend temporarily unavailable; SSE or the next poll will recover.
    }
  }

  const connectEvents = async () => {
    try {
      const response = await fetch(`${baseUrl()}/events`, {
        credentials: "omit",
        headers: authHeaders(),
      })
      if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`)
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let boundary = buffer.indexOf("\n\n")
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          const dataLine = frame.split("\n").find((line) => line.startsWith("data:"))
          if (dataLine) {
            try {
              ingest(JSON.parse(dataLine.slice(5).trim()))
              render()
            } catch {
              // Ignore non-JSON heartbeat frames.
            }
          }
          boundary = buffer.indexOf("\n\n")
        }
      }
    } catch {
      // Polling remains active; reconnect after a short delay.
    }
    setTimeout(connectEvents, RECONNECT_MS)
  }

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && approvals.size && !dismissed) {
      dismissed = true
      render()
    }
  })

  // OpenCode's own SSE channel: the server plugin injects the session token here.
  const opencodeEvents = new EventSource("/api/event")
  opencodeEvents.onmessage = (event) => {
    try {
      const message = JSON.parse(event.data)
      if (message.type === "rpc.hitl.session") {
        const data = message.data ?? message.properties ?? {}
        injectToken(data.token)
      }
    } catch {
      // Ignore unrelated frames.
    }
  }

  setInterval(updateCountdowns, 1000)
  setInterval(pollApprovals, POLL_MS)
  void pollApprovals()
  void connectEvents()
})()

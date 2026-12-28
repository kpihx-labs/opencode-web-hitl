# opencode-web-hitl

Prototype OpenCode Web (Lens v2) approval card and server-side permission bridge for `hitl-core`.

> **Status: Prototype (unplugged by default).**
> Neither `opencode-hooks` nor `opencode-lens` loads this plugin automatically. Deployment is explicit and manual.

## Layout

- `lens.plugin.json` — Lens v2 plugin manifest (`HITL Approval Card`).
- `web/hitl-card.js` — Browser approval card subscribing to `hitl-core` SSE (`/events`) and submitting signed decisions (`/decision`).
- `bridge/hitl-bridge.ts` — Server-side OpenCode 2 hook module delegating `ask` permissions for `TARGET_AGENTS` to `hitl-core` and injecting the session token over OpenCode SSE (`rpc.hitl.session`).
- `tests/` — Standalone unit tests for the card (`hitl-card.test.mjs`) and bridge (`hitl-bridge.test.mjs`).

## Manual Deployment into OpenCode

To enable this plugin in an OpenCode 2 installation (`opencode-hooks` + `opencode-lens`):

### 1. Copy the server-side bridge into `opencode-hooks`

`bridge/hitl-bridge.ts` keeps its relative import (`../lib/api.ts`) so it can be copied directly into `opencode-hooks/modules/`:

```bash
cp bridge/hitl-bridge.ts ../../opencode-hooks/modules/hitl-bridge.ts
```

### 2. Wire the bridge in `opencode-hooks/index.ts`

Import the module and register it behind the `HITL_BACKEND=external` opt-in guard:

```ts
import * as hitlBridge from "./modules/hitl-bridge.ts"
```

```ts
if (process.env.HITL_BACKEND === "external") {
  MODULES.push({ name: "hitl-bridge", register: hitlBridge.register })
}
```

### 3. Register the Lens v2 web card

Add `"../opencode-web-hitl/lens.plugin.json"` to `plugins` in `../opencode-lens/lens.v2.config.json`:

```json
{
  "plugins": [
    "../opencode-web-voice/lens.v2.plugin.json",
    "../opencode-web-stream/lens.plugin.json",
    "../opencode-goal-auto-web/lens.plugin.json",
    "../opencode-web-hitl/lens.plugin.json"
  ]
}
```

### 4. Configure runtime environment

Start `hitl-core` and provide the following environment variables to the OpenCode server process:

| Variable | Purpose | Default |
|---|---|---|
| `HITL_BACKEND` | Set to `external` to activate `hitl-bridge` | *(unset / disabled)* |
| `HITL_URL` | Base URL of `hitl-core` | `http://127.0.0.1:7678` |
| `HITL_SESSION_TOKEN` | Bearer token for `hitl-core` (injected to the web card via SSE) | *(required)* |
| `HITL_SIGNING_SECRET` | HMAC-SHA256 secret shared with `hitl-core` | *(required)* |

## Running Tests

```bash
node tests/hitl-card.test.mjs
node tests/hitl-bridge.test.mjs
```

## License

Business Source License 1.1 (`LICENSE`), converting to `AGPL-3.0-only` on the Change Date.

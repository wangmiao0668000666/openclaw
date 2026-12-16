# PR #225086 — deep-research flat action schema: shipped behavior proof

Discriminating end-to-end proof that PR #225086 fixes the reported failure in
issue #225044: with the bundled Deep Research plugin enabled and an explicit
`tools.gatewayPolicy` action list for `deep_research`, ordinary Codex/OpenClaw
chat turns failed during tool assembly before any reply.

## Method

Each run boots a **real built `dist/index.js gateway`** child process in an
isolated `OPENCLAW_STATE_DIR`/`HOME`, with the bundled `deep-research` plugin
enabled and this config:

```jsonc
tools: {
  profile: "full",
  gatewayPolicy: {
    allow: ["deep_research", "web_fetch"],
    actions: { deep_research: ["start", "status"] },
  },
}
```

The agent runtime is the default OpenClaw harness (`agentRuntime.id: "openclaw"`),
backed by a **local loopback OpenAI Responses SSE fixture** (zero external
credentials). The default harness sends tool definitions in the request body and
executes returned `function_call` items, so a real `deep_research` call runs
through the registered executor inside an admitted agent run. `chat.send` is
driven via `gateway call agent` + `agent.wait` + `chat.history`; the operator
surface is exercised via `tools.invoke`.

- **BASE** = `origin/main` deep-research `contract.ts` (root `Type.Union` schema).
- **HEAD** = this PR (`cfae1dc2a042`): flat `Type.Object` with a top-level
  `action` enum; strict union preserved as `researchToolArgsSchema` at execution.

Both trees were built with `pnpm build` on Node 24.22.1.

## Result — BASE (bug present) → RED

`base-proof.json`, `base-gateway.log`:

- Ordinary chat turn (`chat.send`, an unrelated web_fetch question):
  `waitedStatus: "error"`, `hasReply: false`, **no reply**, model never called.
- Gateway error: `Gateway tool policy requires deep_research to declare a
  top-level string action field.`
- `tools.invoke` for deep_research: same `UNAVAILABLE` assembly error.

This reproduces the exact reported failure: assembly aborts ordinary turns.

## Result — HEAD (fix present) → GREEN

`head-proof.json`, `head-gateway.log`, `head-transcript.txt`:

1. **Ordinary chat turn replies** (`hasReply: true`, `waitedStatus: "ok"`).
2. **Permitted action runs through the registered executor** inside a real
   admitted run — transcript `seq 10` `toolCall deep_research {action:"status",
   jobId:"proof-nonexistent-job"}` → `seq 11` toolResult
   `{"status":"error","tool":"deep_research","error":"Research job not found in
   this conversation generation."}`. A normal executor domain result (job not
   found), **not** a policy denial — the action cleared policy and executed.
3. **Omitted action is denied at the execution boundary** — `result` (not in the
   allow list) → toolResult `Validation failed ... action: must be equal to one
   of the allowed values ("start", "status")`. The narrowed enum rejects it.
4. **Malformed allowed-action args are rejected before any research effect** —
   `start` without `idempotencyKey`/`request` → `Invalid research data: must have
   required properties idempotencyKey, request; ...`.

The operator `tools.invoke` surface agrees: `status` clears policy, `result` is
explicitly denied (`Gateway tool policy denies deep_research action "result"`),
malformed `start` is rejected.

## Files

- `proof.ts` — the proof driver (real gateway + loopback Responses fixture + chat.send + tools.invoke).
- `base-proof.json` / `head-proof.json` — machine-readable results.
- `base-gateway.log` / `head-gateway.log` — sanitized gateway logs.
- `head-transcript.txt` — the session transcript showing the real tool calls and results.

## Cleanup

Isolated hardlinked trees and containers on an isolated test host; no production
Gateway, session, token, or config was touched. Logs are sanitized (tokens,
host paths, host identity removed).

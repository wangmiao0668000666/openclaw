# Proof — PR #209661 (MEDIA spaced relative path), REAL model

Real shipped Gateway (`createOpenClawTestInstance`, dist entrypoint) + a real
Kimi model (`kimi/kimi-for-coding`, `openai-completions`) + real files written
to the agent workspace + `chat.history` capture. No mock provider, no external
channel. Node 24.22.1.

Test: `zz-proof-live-media.e2e.test.ts` (archived here for reference; run from
`src/gateway/` in the repo).

The model is asked to reply with an exact unquoted, spaced, workspace-relative
`MEDIA:` line. Real files are pre-created in the workspace; the reply is parsed
by the shipped media-prep/delivery path and read back via `chat.history`.

Run:

```
PATH=~/.nvm/versions/node/v24.22.1/bin:$PATH \
KIMI_API_KEY=<key> OPENCLAW_LIVE_TEST=1 OPENCLAW_E2E_VERBOSE=1 \
OPENCLAW_E2E_USE_PREBUILT_DIST=1 OPENCLAW_E2E_SKIP_BUILD=1 \
OPENCLAW_STATE_DIR=<empty-dir> \
node scripts/run-vitest.mjs run --config test/vitest/vitest.e2e.config.ts \
  src/gateway/zz-proof-live-media.e2e.test.ts
```

Workspace files:

- `reports/Sample Folder/Sample Report.pdf`
- `media/First Album/one.pdf`, `media/Second Album/two.pdf`

## Green (this branch, HEAD dist)

Turn 1 — model reply `Report ready\nMEDIA:reports/Sample Folder/Sample Report.pdf`:

```json
[{"type":"text","text":"Report ready"},
 {"type":"attachment","attachment":{"kind":"document","label":"Sample Report.pdf","mimeType":"application/pdf","sizeBytes":22,...}}]
```

Turn 2 — model reply `Albums ready\nMEDIA:media/First Album/one.pdf media/Second Album/two.pdf`:

```json
[{"type":"text","text":"Albums ready"},
 {"type":"attachment","attachment":{"kind":"document","label":"one.pdf",...}},
 {"type":"attachment","attachment":{"kind":"document","label":"two.pdf",...}}]
```

`Tests 1 passed`. Clean caption, one/two complete attachment blocks, no `MEDIA:` text.

## Red (base = origin/main dist, `MEDIA_SOURCE_ROOT_RE.test` in the join)

Same single-file reply on base: the path splits at each space, producing **two
`attachment_error` blocks** (`file-not-found`), the file is not attached, and
the file-name tail is left in the caption — exactly the reported symptom.

`AssertionError: no attachment_error blocks: expected [ …(2) ] to have a length of +0 but got 2`
`Tests 1 failed`.

See `proof.base.live.log` for the full failure and `proof.head.live.log` for the green run.

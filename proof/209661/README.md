# Proof — PR #209661 (MEDIA spaced relative path)

Real in-process Gateway (`createChatFixture`, mock OpenAI provider) + real files written to
the agent workspace + `chat.history` capture. No external channel. Node 24.22.1.

Test: `src/gateway/zz-proof-spaced-media.e2e.test.ts` (archived here for reference).

Run:

```
PATH=~/.nvm/versions/node/v24.22.1/bin:$PATH OPENCLAW_E2E_VERBOSE=1 \
  node scripts/run-vitest.mjs run --config test/vitest/vitest.e2e.config.ts \
  src/gateway/zz-proof-spaced-media.e2e.test.ts
```

Workspace files:

- `reports/Sample Folder/Sample Report.pdf`
- `media/First Album/one.pdf`, `media/Second Album/two.pdf`

## Green (this branch)

Single file — assistant final reply `Report ready\nMEDIA:reports/Sample Folder/Sample Report.pdf`:

```json
[{"type":"text","text":"Report ready"},
 {"type":"attachment","attachment":{"kind":"document","label":"Sample Report.pdf","mimeType":"application/pdf","sizeBytes":15,...}}]
```

Two files — assistant final reply `Albums ready\nMEDIA:media/First Album/one.pdf media/Second Album/two.pdf`:

```json
[{"type":"text","text":"Albums ready"},
 {"type":"attachment","attachment":{"kind":"document","label":"one.pdf",...}},
 {"type":"attachment","attachment":{"kind":"document","label":"two.pdf",...}}]
```

`Tests 1 passed`. Clean caption, one/two complete attachment blocks, no `MEDIA:` text.

## Red (base = origin/main, `MEDIA_SOURCE_ROOT_RE.test` in the join)

Same single-file reply on base:

```json
[
  { "type": "text", "text": "Report ready\nReport.pdf" },
  {
    "type": "attachment_error",
    "attachment": { "code": "file-not-found", "kind": "document", "label": "Sample" }
  },
  {
    "type": "attachment_error",
    "attachment": { "code": "file-not-found", "kind": "document", "label": "Sample" }
  }
]
```

The path splits into `reports/Sample` + `Folder/Sample` (two failed "Sample" attachments),
the file name tail `Report.pdf` is left in the caption, and the file is not attached —
exactly the reported symptom. `Tests 1 failed`.

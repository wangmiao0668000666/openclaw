import path from "node:path";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../src/config/sessions/session-accessor.js";

const stateDir = process.env.OPENCLAW_STATE_DIR!;
const sessionKey = process.env.SEED_SESSION_KEY!;
const sessionId = process.env.SEED_SESSION_ID!;
const storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");

const scope = { agentId: "main", sessionKey, sessionId, storePath };

const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };

async function main() {
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: Date.now() });
  const now = Date.now();
  const rows: Array<{ message: Record<string, unknown> }> = [
    {
      message: { role: "user", content: "First question?", timestamp: now - 5000 },
    },
    {
      message: {
        role: "assistant",
        provider: "openai",
        model: "gpt-6.3-astra",
        content: [
          { type: "toolCall", id: "call-first", name: "message", arguments: { action: "send" } },
        ],
        timestamp: now - 4000,
        usage: { ...zero, input: 1000, output: 10 },
      },
    },
    {
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "delivery-mirror",
        content: [{ type: "text", text: "First answer." }],
        openclawDeliveryMirror: {
          kind: "message-tool-source-reply",
          final: true,
          toolCallId: "call-first",
        },
        timestamp: now - 3000,
        usage: zero,
      },
    },
    {
      message: { role: "user", content: "Second question?", timestamp: now - 2000 },
    },
    {
      message: {
        role: "assistant",
        provider: "openclaw",
        model: "automation-result",
        content: [{ type: "text", text: "Automation answer." }],
        timestamp: now - 1000,
        usage: zero,
      },
    },
  ];
  for (const row of rows) {
    await appendTranscriptMessage(scope, {
      message: row.message,
      now: row.message.timestamp as number,
    });
  }
  console.log("SEED_DONE rows=" + rows.length);
}

await main();

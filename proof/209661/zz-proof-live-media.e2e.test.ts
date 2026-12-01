// Proof for PR #209661 — NOT committed to the PR branch.
// Real shipped Gateway + real Kimi model (openai-completions). The model is asked
// to create a file in a spaced workspace-relative directory and reply with an
// unquoted `MEDIA:` line. We then read chat.history and assert the delivery shape.
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../test/helpers/openclaw-test-instance.js";
import { isLiveTestEnabled } from "../agents/live-test-helpers.js";
import type { OpenClawConfig } from "../config/config.js";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import type { GatewayClient } from "./client.js";
import { connectGatewayClient } from "./test-helpers.e2e.js";

const KIMI_KEY = process.env.KIMI_API_KEY?.trim() ?? "";
const describeLive = isLiveTestEnabled() && KIMI_KEY ? describe : describe.skip;
const AGENT_ID = "media-proof";
const SESSION_KEY = `agent:${AGENT_ID}:media-proof`;

const MODEL_REF = "kimi/kimi-for-coding";

function kimiConfig(workspace: string, port: number, token: string): OpenClawConfig {
  return {
    secrets: { providers: { default: { source: "env" } } },
    models: {
      mode: "replace",
      providers: {
        kimi: {
          baseUrl: "https://api.kimi.com/coding/v1",
          api: "openai-completions",
          apiKey: { source: "env", provider: "default", id: "KIMI_API_KEY" },
          models: [
            {
              id: "kimi-for-coding",
              name: "kimi-for-coding",
              api: "openai-completions",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 256_000,
              maxTokens: 8_192,
            },
          ],
        },
      },
    },
    agents: {
      defaults: {
        workspace,
        skipBootstrap: true,
        model: { primary: MODEL_REF },
        models: { [MODEL_REF]: {} },
        sandbox: { mode: "off" },
        timeoutSeconds: 180,
      },
      entries: {
        [AGENT_ID]: { workspace, sandbox: { mode: "off" } },
      },
    },
    gateway: {
      mode: "local",
      port,
      bind: "loopback",
      auth: { mode: "token", token },
      controlUi: { enabled: false },
    },
  } as OpenClawConfig;
}

type HistoryMessage = {
  role?: string;
  content?: unknown;
};

function assistantContent(messages: HistoryMessage[]): unknown[] {
  const last = [...messages].reverse().find((m) => m.role === "assistant");
  const content = last?.content;
  if (Array.isArray(content)) {
    return content;
  }
  if (typeof content === "string") {
    return [{ type: "text", text: content }];
  }
  return [];
}

async function runTurn(params: {
  client: GatewayClient;
  message: string;
}): Promise<{ runId?: string; status?: string }> {
  const started: { runId?: string; status?: string } = await params.client.request("chat.send", {
    sessionKey: SESSION_KEY,
    message: params.message,
    idempotencyKey: `media-proof-${randomUUID()}`,
  });
  if (started?.status !== "started" || typeof started.runId !== "string") {
    throw new Error(`chat.send did not start: ${JSON.stringify(started)}`);
  }
  const result: { status?: string } = await params.client.request(
    "agent.wait",
    { runId: started.runId, timeoutMs: 180_000 },
    { timeoutMs: 190_000 },
  );
  if (result?.status !== "ok") {
    throw new Error(`agent.wait failed: ${JSON.stringify(result)}`);
  }
  return started;
}

describeLive("PR #209661 proof — real Gateway + real Kimi model, spaced MEDIA path", () => {
  const instances: OpenClawTestInstance[] = [];
  const clients: GatewayClient[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.stop();
    }
    for (const instance of instances.splice(0)) {
      await instance.cleanup();
    }
  });

  it("delivers spaced workspace-relative MEDIA path as one attachment with clean caption", async () => {
    const instance = await createOpenClawTestInstance({
      name: "media-proof-209661",
      env: {
        KIMI_API_KEY: KIMI_KEY,
        OPENAI_API_KEY: undefined,
        OPENAI_BASE_URL: undefined,
        OPENAI_API_BASE: undefined,
        OPENCLAW_SKIP_PROVIDERS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
        OPENCLAW_LOG_LEVEL: "info",
        // The corporate proxy intercepts TLS; the model call rides OpenClaw's
        // proxy-aware fetch (EnvHttpProxyAgent). Verification is relaxed only for
        // this local proof run because the intercepting root CA is unavailable.
        HTTPS_PROXY: process.env.HTTPS_PROXY ?? "http://proxyhk.zte.com.cn:80",
        HTTP_PROXY: process.env.HTTP_PROXY ?? "http://proxyhk.zte.com.cn:80",
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
      },
      startTimeoutMs: 120_000,
      stopTimeoutMs: 10_000,
    });
    instances.push(instance);

    // Pre-create the real files in the workspace so the model only needs to reply.
    const reportsDir = path.join(instance.state.workspaceDir, "reports", "Sample Folder");
    await fs.mkdir(reportsDir, { recursive: true });
    await fs.writeFile(path.join(reportsDir, "Sample Report.pdf"), "%PDF-1.4 proof-209661\n");
    const firstDir = path.join(instance.state.workspaceDir, "media", "First Album");
    const secondDir = path.join(instance.state.workspaceDir, "media", "Second Album");
    await fs.mkdir(firstDir, { recursive: true });
    await fs.mkdir(secondDir, { recursive: true });
    await fs.writeFile(path.join(firstDir, "one.pdf"), "%PDF-1.4 proof-one\n");
    await fs.writeFile(path.join(secondDir, "two.pdf"), "%PDF-1.4 proof-two\n");

    await instance.state.writeConfig(
      kimiConfig(instance.state.workspaceDir, instance.port, instance.gatewayToken),
    );
    await instance.startGateway();

    const deviceIdentity = loadOrCreateDeviceIdentity({
      path: instance.state.path("operator-device", "client", "credentials.sqlite"),
    });
    const client = await connectGatewayClient({
      url: instance.url,
      token: instance.gatewayToken,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      caps: [GATEWAY_CLIENT_CAPS.TOOL_EVENTS],
      deviceIdentity,
      requestTimeoutMs: 200_000,
      timeoutMs: 60_000,
      clientDisplayName: "vitest-media-proof-209661",
    });
    clients.push(client);

    await client.request("sessions.create", {
      agentId: AGENT_ID,
      key: SESSION_KEY,
      model: MODEL_REF,
      cwd: instance.state.workspaceDir,
    });

    // Turn 1: single spaced relative path.
    await runTurn({
      client,
      message: [
        "Reply with EXACTLY these two lines and nothing else (no quotes, no code block, no extra words):",
        "Report ready",
        "MEDIA:reports/Sample Folder/Sample Report.pdf",
      ].join("\n"),
    });
    const history1 = await client.request<{ messages?: HistoryMessage[] }>("chat.history", {
      sessionKey: SESSION_KEY,
      limit: 10,
    });
    const content1 = assistantContent(history1.messages ?? []);
    console.log("PROOF-TURN1-CONTENT=" + JSON.stringify(content1));

    // Turn 2: two sibling spaced relative paths.
    await runTurn({
      client,
      message: [
        "Reply with EXACTLY these two lines and nothing else (no quotes, no code block, no extra words):",
        "Albums ready",
        "MEDIA:media/First Album/one.pdf media/Second Album/two.pdf",
      ].join("\n"),
    });
    const history2 = await client.request<{ messages?: HistoryMessage[] }>("chat.history", {
      sessionKey: SESSION_KEY,
      limit: 10,
    });
    const content2 = assistantContent(history2.messages ?? []);
    console.log("PROOF-TURN2-CONTENT=" + JSON.stringify(content2));

    // Assertions (HEAD expectations — BASE will fail these, reproducing the issue).
    const attachments1 = content1.filter((b) => (b as { type?: string }).type === "attachment");
    const errors1 = content1.filter((b) => (b as { type?: string }).type === "attachment_error");
    const text1 = content1
      .filter((b) => (b as { type?: string }).type === "text")
      .map((b) => (b as { text?: string }).text ?? "")
      .join("\n");
    expect(errors1, "no attachment_error blocks").toHaveLength(0);
    expect(attachments1, "exactly one attachment").toHaveLength(1);
    expect((attachments1[0] as { attachment?: { label?: string } }).attachment?.label).toBe(
      "Sample Report.pdf",
    );
    expect(text1).not.toContain("Report.pdf\n");
    expect(text1.trim()).toBe("Report ready");

    const attachments2 = content2.filter((b) => (b as { type?: string }).type === "attachment");
    const errors2 = content2.filter((b) => (b as { type?: string }).type === "attachment_error");
    const text2 = content2
      .filter((b) => (b as { type?: string }).type === "text")
      .map((b) => (b as { text?: string }).text ?? "")
      .join("\n");
    expect(errors2, "no attachment_error blocks").toHaveLength(0);
    expect(
      attachments2.map((b) => (b as { attachment?: { label?: string } }).attachment?.label),
    ).toEqual(["one.pdf", "two.pdf"]);
    expect(text2.trim()).toBe("Albums ready");
  }, 300_000);
});

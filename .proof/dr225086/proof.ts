#!/usr/bin/env node
/**
 * Shipped real-behavior proof for PR #225086 (deep-research flat action schema).
 *
 * Drives only real shipped entry points against a real built `dist/index.js gateway`
 * child process (isolated OPENCLAW_STATE_DIR / HOME) with the bundled deep-research
 * plugin enabled and an explicit `tools.gatewayPolicy`:
 *
 *   - real Gateway boot on loopback with `tools.gatewayPolicy.allow` including
 *     deep_research and `actions.deep_research=["start","status"]`
 *   - real default OpenClaw agent turns (chat.send via `gateway call agent`) backed by
 *     a loopback OpenAI Responses SSE fixture (zero external credentials). The default
 *     harness sends tool definitions in the request body and executes returned
 *     `function_call` items, so a real deep_research call runs through the registered
 *     executor inside an admitted agent run.
 *   - real `tools.invoke` RPC for the operator-surface policy checks.
 *
 * Discriminators:
 *   BASE (root Type.Union schema): tool assembly throws
 *     "Gateway tool policy requires deep_research to declare a top-level string action field."
 *     so EVERY chat turn dies before reply (the exact reported failure), and the tool is
 *     unreachable.
 *   HEAD (flat Type.Object schema): ordinary chat turns reply; a permitted action
 *     (status) runs through the registered executor; an omitted action (result) is
 *     denied by the execution-time policy; malformed allowed-action args are rejected
 *     by the strict argument contract before any research effect.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";

const args = new Map();
for (let i = 2; i < process.argv.length; i += 1) {
  if (process.argv[i].startsWith("--")) {
    args.set(process.argv[i].slice(2), process.argv[i + 1]);
    i += 1;
  }
}

const repo = path.resolve(args.get("repo") ?? process.cwd());
const expectMode = args.get("expect") ?? "base";
const outDir = path.resolve(args.get("out") ?? `/tmp/proof-dr225086-${expectMode}`);
const NODE_BIN = process.execPath;
const log = (...parts) => console.log("[proof]", ...parts);
const fail = (msg) => {
  console.error("[proof] FAIL:", msg);
  process.exitCode = 1;
  throw new Error(msg);
};

await fsp.rm(outDir, { recursive: true, force: true });
await fsp.mkdir(outDir, { recursive: true, mode: 0o700 });
await fsp.chmod(outDir, 0o700);
const homeDir = path.join(outDir, "home");
const stateDir = path.join(homeDir, ".openclaw");
const workspaceDir = path.join(outDir, "workspace");
for (const dir of [stateDir, homeDir, workspaceDir]) {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700);
}

const freePort = () =>
  new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });

// Loopback OpenAI Responses SSE fixture. The default harness sends tool definitions in
// the request body; we inspect them and, when asked to exercise the permitted
// deep_research action, emit a real function_call so the admitted run executes it.
const requests = [];
const toolOutputs = [];
let fixtureMode = "message"; // "message" | "tool-call"
let fixtureToolArgs = null; // args to emit when fixtureMode === "tool-call"

function sseEvents(events) {
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

const fixtureServer = http.createServer(async (req, res) => {
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) body += chunk;
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "gpt-5.6-luna", object: "model" }] }));
    return;
  }
  if (req.method !== "POST" || url.pathname !== "/v1/responses") {
    res.writeHead(404).end();
    return;
  }
  const parsed = JSON.parse(body);
  const input = Array.isArray(parsed.input) ? parsed.input : [];
  const outputs = input.filter((entry) => entry && entry.type === "function_call_output");
  const toolDefs = Array.isArray(parsed.tools) ? parsed.tools : [];
  const toolNames = toolDefs.map((t) => t?.name).filter((n) => typeof n === "string");
  requests.push({
    model: parsed.model,
    toolOutputCount: outputs.length,
    toolNames,
    hasDeepResearch: JSON.stringify(toolDefs).includes("deep_research"),
  });
  if (outputs.length) toolOutputs.push(outputs[outputs.length - 1]);

  const respId = `resp-${requests.length}`;
  let output;
  if (fixtureMode === "tool-call" && outputs.length === 0) {
    // Emit a real deep_research call with the configured args. The default harness
    // executes it through the registered executor inside the admitted run.
    output = [
      {
        id: "fc_dr",
        call_id: "call_dr",
        type: "function_call",
        name: "deep_research",
        arguments: JSON.stringify(
          fixtureToolArgs ?? { action: "status", jobId: "proof-nonexistent-job" },
        ),
        status: "completed",
      },
    ];
  } else {
    output = [
      {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "PROOF_DR_OK", annotations: [], logprobs: [] }],
      },
    ];
  }
  const events = [
    { type: "response.created", response: { id: respId } },
    ...output.map((item, index) => ({
      type: "response.output_item.done",
      output_index: index,
      item,
    })),
    {
      type: "response.completed",
      response: {
        id: respId,
        status: "completed",
        output,
        usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
      },
    },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(sseEvents(events));
});
await new Promise((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
const fixturePort = fixtureServer.address().port;
const fixtureBase = `http://127.0.0.1:${fixturePort}`;

const env = {
  ...process.env,
  HOME: homeDir,
  OPENCLAW_STATE_DIR: stateDir,
  OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
  OPENCLAW_HOME: homeDir,
  OPENCLAW_DISABLE_UPDATE_CHECK: "1",
  OPENCLAW_SKIP_CHANNELS: "1",
  OPENCLAW_SKIP_CRON: "1",
  OPENCLAW_SKIP_BROWSER_CONTROL_SERVER: "1",
  NO_COLOR: "1",
};
delete env.VITEST;

const token = `proof-token-${randomUUID()}`;
env.OPENCLAW_GATEWAY_TOKEN = token;
const redact = (s) => String(s).split(token).join("[redacted-token]");
const sessionKey = "agent:main:proof-dr225086";

const modelRef = "loopback/gpt-5.6-luna";
const config = {
  gateway: {
    mode: "local",
    auth: { mode: "token", token },
    reload: { mode: "off" },
  },
  diagnostics: { enabled: false },
  agents: {
    entries: { main: {} },
    defaults: {
      workspace: workspaceDir,
      skipBootstrap: true,
      model: { primary: modelRef },
      models: { [modelRef]: { agentRuntime: { id: "openclaw" } } },
      skills: [],
    },
  },
  tools: {
    profile: "full",
    gatewayPolicy: {
      allow: ["deep_research", "web_fetch"],
      actions: { deep_research: ["start", "status"] },
    },
  },
  plugins: {
    enabled: true,
    allow: ["deep-research"],
    slots: { memory: "none" },
    entries: { "deep-research": { enabled: true } },
  },
  models: {
    mode: "replace",
    providers: {
      loopback: {
        baseUrl: `${fixtureBase}/v1`,
        apiKey: "test-token-placeholder",
        api: "openai-responses",
        request: { allowPrivateNetwork: true },
        models: [
          {
            id: "gpt-5.6-luna",
            name: "gpt-5.6-luna",
            api: "openai-responses",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 4_096,
          },
        ],
      },
    },
  },
  cron: { enabled: false },
  update: { checkOnStart: false },
};
fs.writeFileSync(path.join(stateDir, "openclaw.json"), JSON.stringify(config, null, 2));

function spawnCollect(argv) {
  const child = spawn(argv[0], argv.slice(1), {
    cwd: repo,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (out += c));
  return { child, read: () => redact(out) };
}

const cliResult = async (cliArgs) => {
  const hasTimeout = cliArgs.includes("--timeout");
  const { child, read } = spawnCollect([
    NODE_BIN,
    path.join(repo, "dist", "index.js"),
    ...cliArgs,
    ...(hasTimeout ? [] : ["--timeout", "90000"]),
    "--json",
  ]);
  const code = await new Promise((resolve) => child.once("exit", resolve));
  const out = read();
  const start = out.indexOf("{");
  const end = out.lastIndexOf("}");
  let json = null;
  if (start >= 0 && end > start) {
    try {
      json = JSON.parse(out.slice(start, end + 1));
    } catch {
      json = null;
    }
  }
  return { code, out, json };
};

const call = (method, params, port, timeout = 90000) =>
  cliResult([
    "gateway",
    "call",
    method,
    "--port",
    String(port),
    "--timeout",
    String(timeout),
    ...(params === undefined ? [] : ["--params", JSON.stringify(params)]),
  ]);

const runTurn = async (message, port, key = sessionKey) => {
  const accepted = await call(
    "agent",
    { sessionKey: key, message, deliver: false, idempotencyKey: randomUUID() },
    port,
  );
  if (!accepted.json?.runId) {
    return { ok: false, out: accepted.out, error: `no runId: ${accepted.out.slice(0, 1200)}` };
  }
  const waited = await call("agent.wait", { runId: accepted.json.runId, timeoutMs: 80000 }, port);
  const history = await call("chat.history", { sessionKey: key, limit: 10 }, port, 15000);
  const serialized = JSON.stringify(waited.json) + "\n" + JSON.stringify(history.json);
  const hasReply = serialized.includes("PROOF_DR_OK");
  const assemblyError = /requires deep_research to declare a top-level string action field/.test(
    serialized + "\n" + waited.out + "\n" + accepted.out,
  );
  const failed =
    (waited.json?.status && waited.json.status !== "ok" && waited.json.status !== "completed") ||
    assemblyError;
  return {
    ok: !failed && hasReply,
    hasReply,
    assemblyError,
    waitedStatus: waited.json?.status,
    error: !hasReply || failed ? serialized.slice(0, 1500) : null,
  };
};

const errorMessage = (out) => {
  const start = out.indexOf("{");
  const end = out.lastIndexOf("}");
  if (start < 0 || end <= start) return out;
  try {
    const parsed = JSON.parse(out.slice(start, end + 1));
    return String(parsed?.error?.message ?? parsed?.message ?? "");
  } catch {
    return out;
  }
};

const port = await freePort();
let gateway;
let report = { expectMode, pass: false };
try {
  gateway = spawnCollect([
    NODE_BIN,
    path.join(repo, "dist", "index.js"),
    "gateway",
    "--port",
    String(port),
    "--bind",
    "loopback",
    "--allow-unconfigured",
  ]);

  const deadline = Date.now() + 180_000;
  for (;;) {
    if (gateway.child.exitCode !== null) fail(`gateway exited\n${gateway.read()}`);
    const health = await call("health", undefined, port, 5000);
    if (health.code === 0) break;
    if (Date.now() > deadline) fail(`gateway not ready\n${gateway.read()}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  log(`real Gateway ready on 127.0.0.1:${port} (pid=${gateway.child.pid})`);

  await call("sessions.create", { key: sessionKey, agentId: "main" }, port).catch(() => {});

  // (1) Ordinary chat turn: unrelated web_fetch question, must reply.
  const turn = await runTurn(
    "Which SSD form factor does the Raspberry Pi M.2 HAT+ Compact support? Answer briefly.",
    port,
  );
  log(
    "ordinary chat turn:",
    JSON.stringify({
      ok: turn.ok,
      hasReply: turn.hasReply,
      assemblyError: turn.assemblyError,
      waitedStatus: turn.waitedStatus,
    }),
  );

  // Drive a real deep_research tool call through the fixture inside an admitted run and
  // capture the executor result. Returns the tool-result text and whether the policy
  // denied the action.
  const runRealToolCall = async (toolArgs, prompt, key) => {
    // Fresh session per scenario so prior function_call_output history does not suppress
    // the new tool call (the fixture only emits a call when no tool output is present).
    await call("sessions.create", { key, agentId: "main" }, port).catch(() => {});
    fixtureToolArgs = toolArgs;
    fixtureMode = "tool-call";
    const before = toolOutputs.length;
    const logOffset = gateway.read().length;
    const callTurn = await runTurn(prompt, port, key);
    fixtureMode = "message";
    const callLog = gateway.read().slice(logOffset);
    const last = toolOutputs[toolOutputs.length - 1];
    const outputText =
      last && typeof last.output === "string" ? last.output : JSON.stringify(last?.output ?? "");
    const haystack = outputText + "\n" + callLog;
    return {
      attempted: toolOutputs.length > before,
      output: outputText,
      // The narrowed schema enum rejects an omitted action at the execution boundary:
      // either the explicit policy denial or the "must be equal to one of the allowed
      // values" schema rejection for an action outside the allow list.
      deniedByPolicy:
        /Gateway tool policy denies deep_research action/.test(haystack) ||
        /must be equal to one of the allowed values/.test(outputText),
      invalidArgs: /Invalid research data|must have required properties/.test(haystack),
      turnOk: callTurn.ok,
    };
  };

  // (2) Permitted action executes through the registered executor inside a real admitted
  // run: status on a nonexistent job is a normal executor result (job-not-found), NOT a
  // policy denial — proving the action cleared policy and ran through the executor.
  let realToolCall = { attempted: false, output: "", deniedByPolicy: false, turnOk: false };
  // (3) Omitted action (result) must be denied by the execution-time policy in a real run.
  let realOmitted = { attempted: false, output: "", deniedByPolicy: false };
  // (4) Malformed allowed-action args (start w/o idempotencyKey+request) must be rejected
  // by the strict argument contract before any research effect in a real run.
  let realMalformed = { attempted: false, output: "", invalidArgs: false };
  if (expectMode !== "base") {
    realToolCall = await runRealToolCall(
      { action: "status", jobId: "proof-nonexistent-job" },
      "Use the deep_research tool to check status of job proof-nonexistent-job, then say PROOF_DR_OK.",
      "agent:main:proof-dr-status",
    );
    log(
      "real admitted-run deep_research status:",
      JSON.stringify({
        attempted: realToolCall.attempted,
        deniedByPolicy: realToolCall.deniedByPolicy,
        turnOk: realToolCall.turnOk,
        output: realToolCall.output.slice(0, 160),
      }),
    );

    realOmitted = await runRealToolCall(
      { action: "result", jobId: "proof-nonexistent-job" },
      "Use the deep_research tool to fetch the result of job proof-nonexistent-job, then say PROOF_DR_OK.",
      "agent:main:proof-dr-result",
    );
    log(
      "real admitted-run deep_research result (omitted action):",
      JSON.stringify({
        attempted: realOmitted.attempted,
        deniedByPolicy: realOmitted.deniedByPolicy,
        output: realOmitted.output.slice(0, 160),
      }),
    );

    realMalformed = await runRealToolCall(
      { action: "start" },
      "Use the deep_research tool to start research, then say PROOF_DR_OK.",
      "agent:main:proof-dr-start",
    );
    log(
      "real admitted-run deep_research start (malformed args):",
      JSON.stringify({
        attempted: realMalformed.attempted,
        invalidArgs: realMalformed.invalidArgs,
        output: realMalformed.output.slice(0, 160),
      }),
    );
  }

  // (3) Operator tools.invoke permitted action: must clear the policy layer (no policy
  // denial). It may then stop at the session-bound context — that is not a policy denial.
  const permitted = await call(
    "tools.invoke",
    {
      name: "deep_research",
      args: { action: "status", jobId: "proof-nonexistent-job" },
      sessionKey,
    },
    port,
  );
  const permittedMsg = errorMessage(permitted.out);
  const permittedDeniedByPolicy = /Gateway tool policy denies deep_research action/.test(
    permittedMsg,
  );

  // (4) Omitted action: result is NOT in the allow list; the execution-time policy must
  // deny it explicitly.
  const omitted = await call(
    "tools.invoke",
    {
      name: "deep_research",
      args: { action: "result", jobId: "proof-nonexistent-job" },
      sessionKey,
    },
    port,
  );
  const omittedMsg = errorMessage(omitted.out);
  const omittedDeniedByPolicy =
    /Gateway tool policy denies deep_research action ["']?result["']?/.test(omittedMsg);

  // (5) Malformed allowed-action args: start missing idempotencyKey/request must be
  // rejected by the strict argument contract before any research effect.
  const logOffsetBeforeMalformed = gateway.read().length;
  const malformed = await call(
    "tools.invoke",
    { name: "deep_research", args: { action: "start" }, sessionKey },
    port,
  );
  const malformedMsg = errorMessage(malformed.out);
  const malformedLog = gateway.read().slice(logOffsetBeforeMalformed);
  const malformedRejected = /Invalid research data/.test(malformedMsg + "\n" + malformedLog);

  report = {
    expectMode,
    gatewayPid: gateway.child.pid,
    requestCount: requests.length,
    requestDiagnostics: requests.map((r) => ({
      toolOutputCount: r.toolOutputCount,
      hasDeepResearch: r.hasDeepResearch,
      toolNames: r.toolNames.slice(0, 60),
    })),
    turn: {
      ok: turn.ok,
      hasReply: turn.hasReply,
      assemblyError: turn.assemblyError,
      waitedStatus: turn.waitedStatus,
      error: turn.error,
    },
    realToolCall: { ...realToolCall, output: realToolCall.output.slice(0, 400) },
    realOmitted: { ...realOmitted, output: realOmitted.output.slice(0, 400) },
    realMalformed: { ...realMalformed, output: realMalformed.output.slice(0, 400) },
    permitted: {
      code: permitted.code,
      message: permittedMsg.slice(0, 300),
      deniedByPolicy: permittedDeniedByPolicy,
    },
    omitted: {
      code: omitted.code,
      message: omittedMsg.slice(0, 300),
      deniedByPolicy: omittedDeniedByPolicy,
    },
    malformed: {
      code: malformed.code,
      message: malformedMsg.slice(0, 300),
      rejected: malformedRejected,
    },
    gatewayTail: gateway.read().slice(-2500),
  };

  if (expectMode === "base") {
    // Bug present: assembly throws, so the ordinary turn has no reply (assembly error).
    report.pass = !turn.ok && turn.assemblyError;
  } else {
    // Fix present:
    //  - ordinary turn replies,
    //  - a permitted action (status) runs through the registered executor in a real
    //    admitted run without policy denial (job-not-found domain error),
    //  - an omitted action (result) is denied by the execution-time policy in a real run,
    //  - malformed allowed-action args (start) are rejected before any research effect,
    //  - the operator tools.invoke surface agrees: status clears policy, result denied,
    //    malformed rejected.
    report.pass =
      turn.ok &&
      turn.hasReply &&
      !turn.assemblyError &&
      realToolCall.attempted &&
      !realToolCall.deniedByPolicy &&
      realOmitted.attempted &&
      realOmitted.deniedByPolicy &&
      realMalformed.attempted &&
      realMalformed.invalidArgs &&
      !permittedDeniedByPolicy &&
      omittedDeniedByPolicy &&
      malformedRejected;
  }
  await fsp.writeFile(path.join(outDir, "proof.json"), JSON.stringify(report, null, 2));
  await fsp.writeFile(path.join(outDir, "gateway.log"), gateway.read());
  log("REPORT:", JSON.stringify(report, null, 2));
} finally {
  gateway?.child?.kill("SIGKILL");
  fixtureServer.close();
}
if (!report.pass) {
  fail(`${expectMode} expectation not met: ${JSON.stringify(report).slice(0, 1800)}`);
}

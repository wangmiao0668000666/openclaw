import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import { createServer } from "node:http";
import net from "node:net";
import path from "node:path";
import { chromium, type Page } from "playwright";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1]!);
}
const mode = args.get("mode") ?? "head";
const outDir = path.resolve(args.get("out") ?? `/tmp/proof-222821-${mode}`);
const chromiumPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH!;
const repoRoot = process.cwd();
const cliEntry = path.join(repoRoot, "dist/index.js");

const log = (...parts: unknown[]) => console.log(`[proof:${mode}]`, ...parts);
await fsp.mkdir(outDir, { recursive: true });

const GOOD_REPLY = "BASELINE_SAVED_REPLY_222821";
const PARTIAL_REPLY = "UNSAVED_PARTIAL_REPLY_222821";
const token = `proof-token-${randomUUID()}`;
const redact = (s: string) =>
  s
    .split(token)
    .join("[redacted-token]")
    .replace(/([?&](?:token|access_token|auth)=)[^&\s"']+/gi, "$1[redacted]");
const redactDeep = <T,>(value: T): T => JSON.parse(redact(JSON.stringify(value))) as T;

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });

let failNextTurn = false;
let fillerPath = "";
let upstreamRequests = 0;

const upstream = createServer((req, res) => {
  let reqBody = "";
  req.setEncoding("utf8");
  req.on("data", (c) => (reqBody += c));
  req.on("end", async () => {
    if (req.url !== "/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    upstreamRequests += 1;
    const parsedReq = JSON.parse(reqBody || "{}");
    const isSecond =
      failNextTurn ||
      (Array.isArray(parsedReq.messages) &&
        parsedReq.messages.some(
          (m: { content?: unknown }) =>
            typeof m.content === "string" && m.content.includes("Second prompt"),
        ));
    if (isSecond) failNextTurn = true;
    log("upstream request", upstreamRequests, "isSecond", isSecond, "stream", parsedReq.stream);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const sendChunk = (delta: Record<string, unknown>, finish: string | null = null) => {
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-${upstreamRequests}`,
          object: "chat.completion.chunk",
          created: Math.floor(Date.now() / 1000),
          model: "echo",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`,
      );
    };
    sendChunk({ role: "assistant", content: "" });
    if (!isSecond) {
      sendChunk({ content: GOOD_REPLY });
      sendChunk({}, "stop");
      res.end("data: [DONE]\n\n");
      return;
    }
    sendChunk({ content: PARTIAL_REPLY });
    await new Promise((r) => setTimeout(r, 650));
    sendChunk({ content: " (tail)" });
    await new Promise((r) => setTimeout(r, 650));
    try {
      const stats = await fsp.statfs(stateDir);
      const availBytes = Number(stats.bavail) * Number(stats.bsize);
      log("stateDir available bytes before fill", availBytes);
      const fd = await fsp.open(fillerPath, "w");
      const buf = Buffer.alloc(1024 * 1024, 0x61);
      let written = 0;
      let hitEnospc = false;
      for (let i = 0; i < 64; i += 1) {
        try {
          await fd.write(buf);
          written += buf.length;
        } catch (writeErr) {
          hitEnospc = true;
          log("filler hit write error", (writeErr as NodeJS.ErrnoException).code);
          break;
        }
      }
      await fd.close();
      log("filler written bytes", written, "hitEnospc", hitEnospc);
    } catch (err) {
      log("filler setup error", err);
    }
    sendChunk({}, "stop");
    res.end("data: [DONE]\n\n");
  });
});

await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = (upstream.address() as { port: number }).port;

const tmpRoot = process.env.PROOF_STATE_ROOT ?? "/tmp";
const root = await fsp.mkdtemp(path.join(tmpRoot, `proof-222821-${mode}-`));
const homeDir = path.join(root, "home");
const stateDir = path.join(homeDir, ".openclaw");
const configPath = path.join(stateDir, "openclaw.json");
await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
await fsp.chmod(root, 0o700);
await fsp.chmod(homeDir, 0o700);
await fsp.chmod(stateDir, 0o700);
fillerPath = path.join(stateDir, "proof-filler.bin");

const port = await freePort();
const baseUrl = `http://127.0.0.1:${port}/`;
const config = {
  gateway: {
    mode: "local",
    bind: "loopback",
    port,
    auth: { mode: "token", token },
    controlUi: { enabled: true },
  },
  cron: { enabled: false },
  browser: { enabled: false },
  update: { checkOnStart: false },
  agents: {
    defaults: {
      model: "fixture/echo",
      modelPolicy: { allow: ["fixture/*"] },
    },
    entries: { main: { identity: { name: "ProofAssistant" } } },
  },
  models: {
    catalogRefresh: { enabled: false },
    providers: {
      fixture: {
        api: "openai-completions",
        apiKey: "sk-synthetic-proof",
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        models: [{ id: "echo", name: "Echo" }],
      },
    },
  },
  plugins: { allow: [] },
};
await fsp.writeFile(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

const gwEnv: NodeJS.ProcessEnv = {
  ...process.env,
  HOME: homeDir,
  USERPROFILE: homeDir,
  OPENCLAW_HOME: homeDir,
  OPENCLAW_STATE_DIR: stateDir,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
  NO_COLOR: "1",
};
delete gwEnv.VITEST;
delete gwEnv.NODE_OPTIONS;

let gatewayProc: ChildProcess | undefined;
let gatewayLogs = "";

function runCli(cliArgs: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, ...cliArgs, "--json"], {
      env: gwEnv,
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`CLI timeout: ${cliArgs.join(" ")}\n${redact(stderr)}`));
    }, timeoutMs);
    child.stdout!.on("data", (c) => (stdout += c));
    child.stderr!.on("data", (c) => (stderr += c));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) {
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(stdout);
        }
      } else {
        reject(
          new Error(
            `CLI ${cliArgs.join(" ")} exited ${code}: ${redact(stderr)}\n${redact(stdout)}`,
          ),
        );
      }
    });
  });
}

async function waitForGateway() {
  const deadline = Date.now() + 90_000;
  let lastErr = "";
  while (Date.now() < deadline) {
    if (gatewayProc?.exitCode !== null && gatewayProc?.exitCode !== undefined) {
      throw new Error(`Gateway exited early (${gatewayProc.exitCode}):\n${redact(gatewayLogs)}`);
    }
    try {
      await runCli(["gateway", "call", "health"], 5_000);
      return;
    } catch (err) {
      lastErr = String(err);
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`Gateway did not become ready: ${lastErr}\n${redact(gatewayLogs)}`);
}

async function readSnapshotRecords(page: Page) {
  return page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    const snapDb = dbs.find((d) => d.name?.includes("openclaw-chat-snapshots"));
    if (!snapDb?.name) return { databases: dbs.map((d) => d.name), records: [] };
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(snapDb.name!);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const stores = Array.from(db.objectStoreNames);
    const all: Array<{
      store: string;
      key: string;
      messageCount: number;
      liveTerminalRows: unknown[];
    }> = [];
    for (const storeName of stores) {
      const rows = await new Promise<Array<Record<string, unknown>>>((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      for (const row of rows) {
        const messages = Array.isArray((row.snapshot as Record<string, unknown>)?.messages)
          ? ((row.snapshot as Record<string, unknown>).messages as Array<Record<string, unknown>>)
          : [];
        all.push({
          store: storeName,
          key: String(row.sessionKey ?? ""),
          messageCount: messages.length,
          liveTerminalRows: messages
            .filter((m) => m.openclawLiveTerminal)
            .map((m) => m.openclawLiveTerminal),
        });
      }
    }
    db.close();
    return { databases: dbs.map((d) => d.name), records: all };
  });
}

async function readUiState(page: Page, partialText: string) {
  const threadText =
    (await page
      .locator(".chat-thread-inner")
      .innerText()
      .catch(() => "")) ?? "";
  const recaps = await page
    .locator('.chat-thread-inner [role="status"].chat-turn-recap')
    .allInnerTexts();
  const interruptedNearReply = await page.evaluate((needle) => {
    const candidates = Array.from(
      document.querySelectorAll(
        ".chat-thread-inner .chat-message, .chat-thread-inner [data-message-key], .chat-thread-inner .chat-bubble",
      ),
    );
    const match = candidates.find((el) => el.textContent?.includes(needle));
    if (match) return match.textContent?.includes("Interrupted") ?? false;
    const leaf = Array.from(document.querySelectorAll(".chat-thread-inner *")).find(
      (el) => el.children.length === 0 && el.textContent?.includes(needle),
    );
    let cur: Element | null = leaf ?? null;
    for (let i = 0; i < 6 && cur; i += 1, cur = cur.parentElement) {
      if (cur.textContent?.includes("Interrupted")) return true;
    }
    return false;
  }, partialText);
  return {
    recaps,
    interruptedNearReply,
    hasPartialText: threadText.includes(partialText),
    hasGoodReply: threadText.includes(GOOD_REPLY),
    threadTail: threadText.slice(-500),
  };
}

const results: Record<string, unknown> = { mode, port };

try {
  gatewayProc = spawn(
    process.execPath,
    [cliEntry, "gateway", "run", "--port", String(port), "--bind", "loopback"],
    { env: gwEnv, cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  gatewayProc.stdout!.on("data", (c) => (gatewayLogs += c));
  gatewayProc.stderr!.on("data", (c) => (gatewayLogs += c));
  await waitForGateway();
  log("Gateway ready", baseUrl, "stateDir", stateDir);

  const sessionKey = "agent:main:proof-222821";
  await runCli([
    "gateway",
    "call",
    "sessions.create",
    "--params",
    JSON.stringify({ key: sessionKey, agentId: "main" }),
  ]);

  const browser = await chromium.launch({
    executablePath: chromiumPath,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const context = await browser.newContext({
      locale: "en-US",
      serviceWorkers: "block",
      viewport: { width: 1280, height: 900 },
    });
    await context.addInitScript(`(() => {
      localStorage.setItem("openclaw:control-ui:community-invite:v2", "dismissed");
      const OriginalWebSocket = window.WebSocket;
      window.__wsFrames = [];
      function TracedWebSocket(url, protocols) {
        const ws = protocols === undefined ? new OriginalWebSocket(url) : new OriginalWebSocket(url, protocols);
        ws.addEventListener("message", (ev) => {
          try {
            const frame = JSON.parse(String(ev.data));
            if (frame.type === "res" && frame.error) {
              window.__wsFrames.push({ kind: "res-error", id: frame.id, code: frame.error.code, message: frame.error.message });
            }
            if (frame.event === "chat") {
              window.__wsFrames.push({
                kind: "chat",
                state: frame.payload?.state,
                runId: frame.payload?.runId,
                hasMessage: frame.payload?.message != null,
                errorMessage: frame.payload?.errorMessage,
              });
            }
          } catch {}
        });
        return ws;
      }
      TracedWebSocket.prototype = OriginalWebSocket.prototype;
      Object.setPrototypeOf(TracedWebSocket, OriginalWebSocket);
      window.WebSocket = TracedWebSocket;
    })();`);
    const page = await context.newPage();
    page.on("pageerror", (err) => log("pageerror", err.message));

    const handoff = await runCli(["dashboard"]);
    log("dashboard handoff ok", Boolean(handoff.browserUrl));
    page.on("console", (msg) => {
      if (msg.type() === "error" || msg.type() === "warning") {
        log("browser console", msg.type(), msg.text().slice(0, 300));
      }
    });
    await page.goto(handoff.browserUrl);
    await page.waitForTimeout(1_000);
    log(
      "handoff page title",
      await page.title(),
      "url",
      page.url(),
      "localStorage keys",
      await page.evaluate(() => Object.keys(localStorage)),
    );
    const chatUrl = new URL(`${baseUrl}chat/main/proof-222821`);
    const entryUrl = new URL(
      `/__openclaw__/session-entry?${new URLSearchParams({ path: chatUrl.pathname })}`,
      baseUrl,
    );
    await page.goto(entryUrl.href);
    await page.waitForTimeout(1_000);
    log(
      "chat page loaded",
      page.url(),
      "body snippet:",
      (await page.locator("body").innerText()).slice(0, 300),
    );
    // Wait until composer is interactive.
    const composer = page.getByRole("textbox", { name: "Chat composer", exact: true });
    await composer.waitFor({ timeout: 60_000 });

    await page.waitForTimeout(2_000);
    const loadedScripts = await page.evaluate(() => {
      const urls = new Set<string>();
      for (const el of document.querySelectorAll("script[src]")) {
        urls.add(new URL(el.getAttribute("src")!, location.href).href);
      }
      for (const entry of performance.getEntriesByType("resource")) {
        if (entry.name.includes("/assets/") && entry.name.endsWith(".js")) {
          urls.add(entry.name);
        }
      }
      return Array.from(urls);
    });
    const checkedAssets: Array<{
      src: string;
      servedSha256: string;
      localSha256: string;
      byteIdentical: boolean;
      hasLiveTerminalCode: boolean;
    }> = [];
    for (const href of loadedScripts) {
      const src = new URL(href).pathname;
      const resp = await context.request.get(new URL(src, baseUrl).href);
      const servedBuf = await resp.body();
      const localBuf = await fsp.readFile(path.join(repoRoot, "dist/control-ui", src.slice(1)));
      const byteIdentical = servedBuf.equals(localBuf);
      checkedAssets.push({
        src,
        servedSha256: createHash("sha256").update(servedBuf).digest("hex"),
        localSha256: createHash("sha256").update(localBuf).digest("hex"),
        byteIdentical,
        hasLiveTerminalCode: servedBuf.includes("openclawLiveTerminal"),
      });
      if (!byteIdentical)
        throw new Error(`Served UI asset differs from dist/control-ui build: ${src}`);
    }
    results.servedAssets = checkedAssets;
    const markerChunks = checkedAssets.filter((a) => a.hasLiveTerminalCode);
    log("marker chunks", JSON.stringify(markerChunks));
    log("checked asset count", checkedAssets.length);
    if (mode === "head" && markerChunks.length === 0) {
      throw new Error("No loaded UI chunk contained openclawLiveTerminal on HEAD build");
    }
    if (mode === "base" && markerChunks.length > 0) {
      throw new Error("BASE build unexpectedly contained openclawLiveTerminal");
    }

    const terminalEvents: Array<Record<string, unknown>> = [];
    page.on("websocket", (ws) => {
      ws.on("framereceived", ({ payload }) => {
        try {
          const frame = JSON.parse(payload.toString());
          if (frame.type === "res" && frame.error) {
            log("ws error res", frame.id, frame.error.code, frame.error.message);
          }
          if (frame.event === "chat") {
            log(
              "ws chat frame",
              frame.payload?.state,
              frame.payload?.runId,
              frame.payload?.errorMessage,
            );
          }
          if (
            frame.event === "chat" &&
            (frame.payload?.state === "error" || frame.payload?.state === "final")
          ) {
            terminalEvents.push({
              state: frame.payload.state,
              runId: frame.payload.runId,
              hasMessage: frame.payload.message != null,
              errorMessage: frame.payload.errorMessage,
            });
          }
        } catch {}
      });
    });

    await composer.fill("First prompt: please reply with the saved baseline.");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await page.getByText(GOOD_REPLY, { exact: false }).first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1_500);
    await page.screenshot({ path: path.join(outDir, "01-baseline.png") });
    log("baseline reply rendered");

    failNextTurn = true;
    await composer.fill("Second prompt: stream partial answer then hit persistence failure.");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await page.getByText(PARTIAL_REPLY, { exact: false }).first().waitFor({ timeout: 60_000 });

    const deadline = Date.now() + 60_000;
    while (!gatewayLogs.includes("terminal session persistence failed") && Date.now() < deadline) {
      await page.waitForTimeout(200);
    }
    results.gatewayPersistenceFailureLogged = gatewayLogs.includes(
      "terminal session persistence failed",
    );
    results.gatewayPersistenceErrors = gatewayLogs
      .split("\n")
      .filter((line) => /terminal session persistence failed|database or disk is full/.test(line))
      .slice(0, 6)
      .map((line) => redact(line).slice(0, 500));
    log("gateway persistence failure logged", results.gatewayPersistenceFailureLogged);
    await fsp.rm(fillerPath, { force: true });
    await page.waitForTimeout(2_000);

    const pageFrames = await page.evaluate(
      () => (window as unknown as { __wsFrames: unknown[] }).__wsFrames,
    );
    for (const f of pageFrames) {
      const rec = f as Record<string, unknown>;
      if (rec.kind === "chat" && (rec.state === "error" || rec.state === "final")) {
        terminalEvents.push(rec);
      }
    }
    log("page ws frames", JSON.stringify(pageFrames));
    const errorEvents = terminalEvents.filter((e) => e.state === "error");
    results.terminalEvents = terminalEvents;
    log("terminal events", JSON.stringify(terminalEvents));
    if (errorEvents.length === 0 && !results.gatewayPersistenceFailureLogged) {
      await page.screenshot({ path: path.join(outDir, "debug-no-error.png") });
      const hist = await runCli([
        "gateway",
        "call",
        "chat.history",
        "--params",
        JSON.stringify({ sessionKey }),
      ]);
      const snap = await readSnapshotRecords(page);
      log("debug history", JSON.stringify(hist));
      log("debug snapshot", JSON.stringify(snap));
      throw new Error(
        `Did not observe terminal error chat event. Gateway full:\n${redact(gatewayLogs)}`,
      );
    }
    results.preReload = await readUiState(page, PARTIAL_REPLY);
    await page.screenshot({
      path: path.join(outDir, "02-before-reload.png"),
      animations: "disabled",
    });
    log("pre-reload UI", JSON.stringify(results.preReload));

    await page.reload();
    await page.getByText(PARTIAL_REPLY, { exact: false }).first().waitFor({ timeout: 30_000 });
    await page.waitForTimeout(5_000);
    const after5s = await readUiState(page, PARTIAL_REPLY);
    const rawSnapshot = await readSnapshotRecords(page);
    await page.screenshot({
      path: path.join(outDir, "03-after-reload-5s.png"),
      animations: "disabled",
    });
    await page.waitForTimeout(6_000);
    const after11s = await readUiState(page, PARTIAL_REPLY);
    await page.screenshot({
      path: path.join(outDir, "04-after-reload-11s.png"),
      animations: "disabled",
    });

    results.afterReload5s = after5s;
    results.afterReload11s = after11s;
    results.rawSnapshot = rawSnapshot;
    log("after reload 5s", JSON.stringify(after5s));
    log("after reload 11s", JSON.stringify(after11s));
    log("raw snapshot", JSON.stringify(rawSnapshot));

    const freshContext = await browser.newContext({
      locale: "en-US",
      serviceWorkers: "block",
      viewport: { width: 1280, height: 900 },
    });
    await freshContext.addInitScript(() => {
      localStorage.setItem("openclaw:control-ui:community-invite:v2", "dismissed");
    });
    const freshPage = await freshContext.newPage();
    const freshHandoff = await runCli(["dashboard"]);
    await freshPage.goto(freshHandoff.browserUrl);
    await freshPage.waitForTimeout(1_000);
    await freshPage.goto(entryUrl.href);
    await freshPage
      .getByRole("textbox", { name: "Chat composer", exact: true })
      .waitFor({ timeout: 60_000 });
    await freshPage.getByText(GOOD_REPLY, { exact: false }).first().waitFor({ timeout: 30_000 });
    await freshPage.waitForTimeout(2_000);
    results.freshContext = await readUiState(freshPage, PARTIAL_REPLY);
    await freshPage.screenshot({
      path: path.join(outDir, "05-fresh-context.png"),
      animations: "disabled",
    });

    const history = (await runCli([
      "gateway",
      "call",
      "chat.history",
      "--params",
      JSON.stringify({ sessionKey }),
    ])) as { messages: Array<{ role?: string }> };
    results.gatewayHistory = {
      roles: history.messages.map((m) => m.role),
      hasPartialReply: JSON.stringify(history.messages).includes(PARTIAL_REPLY),
      count: history.messages.length,
    };
    log("fresh context", JSON.stringify(results.freshContext));
    log("gateway history", JSON.stringify(results.gatewayHistory));

    const legacyUpgrade = await freshPage.evaluate(async () => {
      const dbs = await indexedDB.databases();
      const snapDb = dbs.find((d) => d.name?.includes("openclaw-chat-snapshots"));
      if (!snapDb?.name) return { ok: false, reason: "no snapshot db" };
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(snapDb.name!);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      const all = await new Promise<Array<{ store: string; row: Record<string, unknown> }>>(
        (resolve, reject) => {
          const out: Array<{ store: string; row: Record<string, unknown> }> = [];
          const tx = db.transaction(["snapshots", "snapshotMetadata"], "readonly");
          for (const name of ["snapshots", "snapshotMetadata"]) {
            const req = tx.objectStore(name).getAll();
            req.onsuccess = () => {
              for (const row of req.result) out.push({ store: name, row });
            };
          }
          tx.oncomplete = () => resolve(out);
          tx.onerror = () => reject(tx.error);
        },
      );
      const snapRow = all.find((r) => r.store === "snapshots")?.row;
      const metaRow = all.find((r) => r.store === "snapshotMetadata")?.row;
      if (!snapRow || !metaRow) {
        db.close();
        return { ok: false, reason: "missing rows" };
      }
      const legacyMessages = [
        {
          role: "user",
          content: "Legacy prompt from v2026.12.11 snapshot",
          timestamp: Date.now() - 60_000,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "LEGACY_SAVED_REPLY_222821" }],
          timestamp: Date.now() - 59_000,
        },
      ];
      const legacyRecord = {
        ...snapRow,
        projectionVersion: 19,
        savedAt: Date.now(),
        snapshot: {
          ...snapRow.snapshot,
          messages: legacyMessages,
          historyState: undefined,
        },
      };
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(["snapshots", "snapshotMetadata"], "readwrite");
        tx.objectStore("snapshots").put(legacyRecord);
        tx.objectStore("snapshotMetadata").put({
          ...metaRow,
          savedAt: Date.now(),
          weight: JSON.stringify(legacyRecord).length,
          thumbnailCount: 0,
          thumbnailBytes: 0,
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
      return { ok: true };
    });
    await freshPage.reload();
    await freshPage
      .getByText("LEGACY_SAVED_REPLY_222821", { exact: false })
      .first()
      .waitFor({ timeout: 30_000 });
    await freshPage.waitForTimeout(3_000);
    const legacyRecaps = await freshPage
      .locator('.chat-thread-inner [role="status"].chat-turn-recap')
      .allInnerTexts();
    results.legacyUpgrade = {
      ...legacyUpgrade,
      restoredText: "LEGACY_SAVED_REPLY_222821",
      recaps: legacyRecaps,
    };
    await freshPage.screenshot({
      path: path.join(outDir, "06-legacy-v2026-12-11-upgrade.png"),
      animations: "disabled",
    });
    log("legacy v2026.12.11 upgrade", JSON.stringify(results.legacyUpgrade));

    const expectedInterrupted = mode === "head";
    const passed =
      (results.preReload as { interruptedNearReply: boolean }).interruptedNearReply === true &&
      after5s.interruptedNearReply === expectedInterrupted &&
      after11s.interruptedNearReply === expectedInterrupted &&
      after11s.hasPartialText &&
      (results.freshContext as { interruptedNearReply: boolean }).interruptedNearReply === false &&
      (results.freshContext as { hasPartialText: boolean }).hasPartialText === false &&
      results.gatewayHistory.hasPartialReply === false &&
      (results.legacyUpgrade as { ok: boolean; recaps: string[] }).ok === true &&
      (results.legacyUpgrade as { recaps: string[] }).recaps.length === 0;

    results.passed = passed;
    await fsp.writeFile(
      path.join(outDir, "result.json"),
      JSON.stringify(redactDeep(results), null, 2),
    );
    log(passed ? "PASS" : "FAIL", `expectedInterrupted=${expectedInterrupted}`);
    process.exitCode = passed ? 0 : 1;
  } finally {
    await browser.close().catch(() => {});
  }
} catch (error) {
  results.error = redact(String(error));
  results.stack = error instanceof Error ? error.stack : undefined;
  results.gatewayTail = redact(gatewayLogs.slice(-3000));
  await fsp
    .writeFile(path.join(outDir, "result.json"), JSON.stringify(results, null, 2))
    .catch(() => {});
  console.error(`[proof:${mode}] ERROR`, redact(String(error)));
  process.exitCode = 1;
} finally {
  if (gatewayProc && gatewayProc.exitCode === null) {
    gatewayProc.kill("SIGTERM");
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        gatewayProc?.kill("SIGKILL");
        resolve();
      }, 5_000);
      gatewayProc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
  upstream.closeAllConnections();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {});
}

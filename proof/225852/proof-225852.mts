import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { chromium, type Page } from "playwright";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
  args.set(process.argv[i]!.replace(/^--/, ""), process.argv[i + 1]!);
}
const mode = args.get("mode") ?? "head";
const outDir = path.resolve(args.get("out") ?? `/tmp/proof-225852-${mode}`);
const chromiumPath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH!;
const repoRoot = process.cwd();
const cliEntry = path.join(repoRoot, "dist/index.js");
const log = (...parts: unknown[]) => console.log(`[proof:${mode}]`, ...parts);
await fsp.mkdir(outDir, { recursive: true });

const token = `proof-token-${randomUUID()}`;
const redact = (s: string) => s.split(token).join("[redacted-token]");

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });

const root = path.join(outDir, "root");
const homeDir = path.join(root, "home");
const stateDir = path.join(homeDir, ".openclaw");
const configPath = path.join(homeDir, ".openclaw", "config.json");
await fsp.rm(root, { recursive: true, force: true });
await fsp.mkdir(stateDir, { recursive: true, mode: 0o700 });
await fsp.chmod(root, 0o700);
await fsp.chmod(homeDir, 0o700);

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
    defaults: { model: "fixture/echo", modelPolicy: { allow: ["fixture/*"] } },
    entries: { main: { identity: { name: "ProofAssistant" } } },
  },
  models: {
    catalogRefresh: { enabled: false },
    providers: {
      fixture: {
        api: "openai-completions",
        apiKey: "sk-synthetic-proof",
        baseUrl: "http://127.0.0.1:1/v1",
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

const sessionId = "proof-225852";
const sessionKey = `agent:main:${sessionId}`;

// Seed the transcript with the real accessor (same production writer the gateway reads).
{
  const seedEnv = { ...gwEnv, SEED_SESSION_KEY: sessionKey, SEED_SESSION_ID: sessionId };
  const seed = spawn(
    process.execPath,
    ["--import", "./scripts/tsx.mjs", path.join(repoRoot, "proof", "seed-225852.mts")],
    { env: seedEnv, cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  let seedOut = "";
  seed.stdout!.on("data", (c) => (seedOut += c));
  seed.stderr!.on("data", (c) => (seedOut += c));
  const seedCode = await new Promise<number>((r) => seed.on("exit", (c) => r(c ?? 1)));
  log("seed exit", seedCode, redact(seedOut).slice(-400));
  if (seedCode !== 0) throw new Error(`seed failed: ${redact(seedOut)}`);
}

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
      reject(new Error(`CLI timeout: ${cliArgs.join(" ")}`));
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
          new Error(`CLI ${cliArgs.join(" ")} exit ${code}: ${redact(stderr)} ${redact(stdout)}`),
        );
      }
    });
  });
}
async function waitForGateway() {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (gatewayProc?.exitCode != null) throw new Error(`Gateway exited: ${redact(gatewayLogs)}`);
    try {
      await runCli(["gateway", "call", "health"], 5_000);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`Gateway not ready: ${redact(gatewayLogs)}`);
}

const results: Record<string, unknown> = { mode, port };

async function readModels(page: Page) {
  // Model labels live in the timestamp tooltip (openclaw-tooltip). Open each
  // assistant metadata summary, then read the rendered .msg-meta__model.
  const summaries = page.locator(".msg-meta__summary");
  const count = await summaries.count();
  for (let i = 0; i < count; i += 1) {
    try {
      await summaries.nth(i).click({ timeout: 2000 });
      await page.waitForTimeout(150);
      await page.keyboard.press("Escape").catch(() => {});
    } catch {}
  }
  return page.evaluate(() => {
    const modelEls = Array.from(document.querySelectorAll(".msg-meta__model"));
    const details = Array.from(document.querySelectorAll(".msg-meta__details"));
    const summaries = Array.from(document.querySelectorAll(".msg-meta__summary"));
    const metaCount = document.querySelectorAll(".msg-meta").length;
    const footerCount = document.querySelectorAll(
      ".chat-group-footer, .chat-message-footer",
    ).length;
    const leaf = Array.from(document.querySelectorAll(".chat-thread-inner *")).find(
      (el) => el.children.length === 0 && (el.textContent ?? "").includes("First answer."),
    );
    let ancestorHtml = "";
    let cur: Element | null = leaf ?? null;
    for (let i = 0; i < 4 && cur; i += 1, cur = cur.parentElement) {}
    if (cur) ancestorHtml = cur.outerHTML.slice(0, 2000);
    return {
      modelTexts: modelEls.map((el) => el.textContent?.trim() ?? ""),
      detailCount: details.length,
      detailTexts: details.map((d) => (d.textContent ?? "").trim().slice(0, 120)),
      summaryCount: summaries.length,
      metaCount,
      footerCount,
      ancestorHtml,
    };
  });
}

try {
  gatewayProc = spawn(
    process.execPath,
    [cliEntry, "gateway", "run", "--port", String(port), "--bind", "loopback"],
    { env: gwEnv, cwd: repoRoot, stdio: ["ignore", "pipe", "pipe"] },
  );
  gatewayProc.stdout!.on("data", (c) => (gatewayLogs += c));
  gatewayProc.stderr!.on("data", (c) => (gatewayLogs += c));
  await waitForGateway();
  log("Gateway ready", baseUrl);

  const hist = await runCli([
    "gateway",
    "call",
    "chat.history",
    "--params",
    JSON.stringify({ sessionKey }),
  ]);
  results.chatHistory = hist;
  log("chat.history rows", JSON.stringify((hist as { messages?: unknown[] })?.messages?.length));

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
      try { localStorage.setItem("openclaw:control-ui:community-invite:v2", "dismissed"); } catch {}
    })();`);
    const page = await context.newPage();
    page.on("pageerror", (err) => log("pageerror", err.message));

    const handoff = await runCli(["dashboard"]);
    await page.goto((handoff as { browserUrl: string }).browserUrl);
    await page.waitForTimeout(1000);

    const chatUrl = new URL(`${baseUrl}chat/main/${sessionId}`);
    const entryUrl = new URL(
      `/__openclaw__/session-entry?${new URLSearchParams({ path: chatUrl.pathname })}`,
      baseUrl,
    );
    await page.goto(entryUrl.href);
    await page.waitForTimeout(1500);
    // Wait for the seeded reply text to render.
    await page.getByText("First answer.", { exact: false }).first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(2000);
    await page.screenshot({ path: path.join(outDir, "chat.png"), animations: "disabled" });

    const models = await readModels(page);
    results.models = models;
    log("models", JSON.stringify(models));
    // Screenshot with the first model tooltip open (shows the model label if any).
    const firstSummary = page.locator(".msg-meta__summary").first();
    if ((await page.locator(".msg-meta__summary").count()) > 0) {
      await firstSummary.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(400);
    }
    await page.screenshot({ path: path.join(outDir, "chat-tooltip.png"), animations: "disabled" });

    // Assert the delivery-mirror / automation-result text never appears in a model label.
    const modelTexts = models.modelTexts;
    results.modelTexts = modelTexts;
    results.hasDeliveryMirrorModel = modelTexts.some((m) => m === "delivery-mirror");
    results.hasAutomationResultModel = modelTexts.some((m) => m === "automation-result");
    results.hasRealModel = modelTexts.some((m) => m === "gpt-6.3-astra");
    log("hasDeliveryMirrorModel", results.hasDeliveryMirrorModel);
    log("hasAutomationResultModel", results.hasAutomationResultModel);
    log("hasRealModel", results.hasRealModel);

    // Served-asset integrity: verify the page's model-label chunk is byte-identical to dist.
    const loadedScripts = await page.evaluate(() =>
      Array.from(document.scripts)
        .map((s) => s.src)
        .filter((s) => s.includes("/assets/")),
    );
    const checked: Array<{ src: string; byteIdentical: boolean; hasPredicate: boolean }> = [];
    for (const href of loadedScripts) {
      const src = new URL(href).pathname;
      try {
        const resp = await context.request.get(new URL(src, baseUrl).href);
        const served = await resp.body();
        const local = await fsp.readFile(path.join(repoRoot, "dist/control-ui", src.slice(1)));
        checked.push({
          src,
          byteIdentical: served.equals(local),
          hasPredicate: served.includes("gateway-injected"),
        });
      } catch {}
    }
    results.servedAssets = checked;
    log("checked assets", checked.length);
  } finally {
    await browser.close();
  }
} finally {
  gatewayProc?.kill("SIGKILL");
}

await fsp.writeFile(path.join(outDir, "result.json"), JSON.stringify(results, null, 2));
log("RESULT written", path.join(outDir, "result.json"));
console.log(
  "SUMMARY " +
    JSON.stringify({
      mode,
      hasDeliveryMirrorModel: results.hasDeliveryMirrorModel,
      hasAutomationResultModel: results.hasAutomationResultModel,
      hasRealModel: results.hasRealModel,
      modelTexts: results.modelTexts,
    }),
);

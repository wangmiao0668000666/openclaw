import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const work = process.argv[2] || "/work";
const proofRoot = process.argv[3] || "/proof";
const mode = process.argv[4] || "head"; // "base" | "head"
const openclawEntry = path.join(work, "openclaw.mjs");

fs.rmSync(proofRoot, { recursive: true, force: true });
const home = path.join(proofRoot, "home");
const stateDir = path.join(proofRoot, "state");
const configPath = path.join(proofRoot, "openclaw.json");
fs.mkdirSync(home, { recursive: true, mode: 0o700 });
fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });

const config = {
  gateway: { mode: "local" },
  agents: {
    ownership: "explicit",
    entries: {
      main: { tools: { profile: "messaging" } },
      support: { tools: { profile: "full" } },
    },
  },
};
fs.writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });

const env = {
  ...process.env,
  HOME: home,
  OPENCLAW_HOME: home,
  OPENCLAW_STATE_DIR: stateDir,
  OPENCLAW_CONFIG_PATH: configPath,
  OPENCLAW_GATEWAY_PORT: "39872",
  OPENCLAW_NO_AUTO_UPDATE: "1",
  NO_COLOR: "1",
  TERM: "dumb",
};
delete env.OPENCLAW_DEBUG;

function runCli(args) {
  const result = spawnSync(process.execPath, [openclawEntry, ...args], {
    cwd: proofRoot,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  const clean = (s) =>
    (s || "")
      .replace(/\u001B\[[0-9;]*m/g, "")
      .split("\n")
      .filter(
        (line) =>
          !line.includes("SECURITY WARNING: Node.js") &&
          !line.includes("DEP_PLUGIN_SDK") &&
          !line.includes("trace-deprecation"),
      )
      .join("\n");
  return { status: result.status, stdout: clean(result.stdout), stderr: clean(result.stderr) };
}

const transcript = [];
function record(label, args) {
  const r = runCli(args);
  transcript.push({
    label,
    args,
    status: r.status,
    stdout: r.stdout.trim(),
    stderr: r.stderr.trim(),
  });
  return r;
}

function assert(cond, msg) {
  if (!cond) {
    console.error("ASSERTION FAILED:", msg);
    console.error(JSON.stringify(transcript, null, 2));
    process.exit(1);
  }
}

console.log(`=== Exec-policy proof mode: ${mode} ===`);
console.log(
  `Build info: ${fs.existsSync(path.join(work, "dist", "build-info.json")) ? fs.readFileSync(path.join(work, "dist", "build-info.json"), "utf8").trim() : "n/a"}`,
);

const guidance = "Invalid --agent id. Run openclaw agents list to see configured agents.";

if (mode === "head") {
  for (const bad of ["客服", "---", "🚀"]) {
    const jsonRun = record(`json ${bad}`, ["exec-policy", "show", "--agent", bad, "--json"]);
    assert(jsonRun.status === 1, `JSON ${bad} should exit 1, got ${jsonRun.status}`);
    const parsed = JSON.parse(jsonRun.stdout || jsonRun.stderr);
    assert(
      parsed.ok === false && parsed.error?.message === guidance,
      `unexpected JSON error: ${JSON.stringify(parsed)}`,
    );
    assert(!parsed.toolAccess, `JSON ${bad} must not contain toolAccess`);

    const textRun = record(`text ${bad}`, ["exec-policy", "show", "--agent", bad]);
    const text = `${textRun.stdout}\n${textRun.stderr}`;
    assert(textRun.status === 1, `text ${bad} should exit 1, got ${textRun.status}`);
    assert(text.includes(guidance), `text ${bad} missing guidance: ${text}`);
    assert(
      !text.includes("TERMINAL ACCESS"),
      `text ${bad} must not render a policy report: ${text}`,
    );
  }

  const blank = record("text blank", ["exec-policy", "show", "--agent", " ", "--json"]);
  assert(blank.status === 1, "blank agent should exit 1");

  const mainJson = record("json main", ["exec-policy", "show", "--agent", "main", "--json"]);
  const mainPayload = JSON.parse(mainJson.stdout);
  assert(mainJson.status === 0, `main failed: ${mainJson.stderr}`);
  assert(mainPayload.toolAccess?.agentId === "main", `main wrong agent: ${mainJson.stdout}`);
  const mainExec = mainPayload.toolAccess.local.tools.find((t) => t.id === "exec");
  assert(
    mainExec?.status === "excluded",
    `main exec should be excluded: ${JSON.stringify(mainExec)}`,
  );

  const supportJson = record("json support", [
    "exec-policy",
    "show",
    "--agent",
    "support",
    "--json",
  ]);
  const supportPayload = JSON.parse(supportJson.stdout);
  assert(supportJson.status === 0, `support failed: ${supportJson.stderr}`);
  assert(
    supportPayload.toolAccess?.agentId === "support",
    `support wrong agent: ${supportJson.stdout}`,
  );
  const supportExec = supportPayload.toolAccess.local.tools.find((t) => t.id === "exec");
  assert(
    supportExec?.status === "allowed",
    `support exec should be allowed: ${JSON.stringify(supportExec)}`,
  );

  const mainText = record("text main", ["exec-policy", "show", "--agent", "main"]);
  assert(
    mainText.status === 0 && mainText.stdout.includes("TERMINAL ACCESS · main — OFF"),
    `main text mismatch: ${mainText.stdout}`,
  );
  const supportText = record("text support", ["exec-policy", "show", "--agent", "support"]);
  assert(
    supportText.status === 0 && supportText.stdout.includes("TERMINAL ACCESS · support"),
    `support text mismatch: ${supportText.stdout}`,
  );

  console.log("\n--- Terminal transcript (redacted) ---");
  for (const t of transcript) {
    console.log(`$ openclaw ${t.args.join(" ")}  [exit ${t.status}]`);
    console.log((t.stdout || t.stderr).slice(0, 600));
    console.log("");
  }
  console.log("ALL_HEAD_ASSERTIONS_PASSED");
} else {
  for (const bad of ["客服", "---"]) {
    const jsonRun = record(`BASE json ${bad}`, ["exec-policy", "show", "--agent", bad, "--json"]);
    assert(jsonRun.status === 0, `BASE ${bad} should exit 0`);
    const parsed = JSON.parse(jsonRun.stdout);
    assert(parsed.toolAccess?.agentId === "main", `BASE ${bad} should silently select main`);
  }
  for (const t of transcript) {
    const parsed = JSON.parse(t.stdout);
    console.log(`$ openclaw ${t.args.join(" ")}  [exit ${t.status}]`);
    console.log(
      JSON.stringify({
        agentId: parsed.toolAccess?.agentId,
        profiles: parsed.toolAccess?.local?.profiles,
        exec: parsed.toolAccess?.local?.tools?.find((tool) => tool.id === "exec"),
      }),
    );
  }
  console.log("ALL_BASE_ASSERTIONS_PASSED");
}

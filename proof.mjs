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
      main: {},
      support: {},
    },
  },
  models: {
    providers: {
      openai: { api: "openai-responses", baseUrl: "http://127.0.0.1:9/v1" },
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
  OPENCLAW_GATEWAY_PORT: "39871",
  OPENCLAW_NO_AUTO_UPDATE: "1",
  NO_COLOR: "1",
  TERM: "dumb",
};
delete env.OPENAI_API_KEY;
delete env.OPENCLAW_DEBUG;

function runCli(args, input) {
  const result = spawnSync(process.execPath, [openclawEntry, ...args], {
    cwd: proofRoot,
    env,
    input,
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
  return {
    status: result.status,
    stdout: clean(result.stdout),
    stderr: clean(result.stderr),
  };
}

function listProfiles(agent) {
  const sharedDb = path.join(stateDir, "state", "openclaw.sqlite");
  const agentDb = path.join(stateDir, "agents", agent, "agent", "openclaw-agent.sqlite");
  const dbPath = fs.existsSync(agentDb) ? agentDb : sharedDb;
  const query =
    dbPath === sharedDb
      ? "SELECT value_json AS raw FROM config_machine_state WHERE state_key = 'authProfiles.store'"
      : "SELECT store_json AS raw FROM auth_profile_store WHERE store_key = 'primary'";
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(${JSON.stringify(dbPath)}, { readOnly: true });
    const row = db.prepare(${JSON.stringify(query)}).get();
    db.close();
    const parsed = row ? JSON.parse(row.raw) : { profiles: {} };
    const result = Object.entries(parsed.profiles || {})
      .filter(([, p]) => p.provider === "openai")
      .map(([id, p]) => ({ id, type: p.type, provider: p.provider }));
    console.log(JSON.stringify(result));
  `;
  const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
  return r.status === 0 ? JSON.parse(r.stdout) : `ERR: ${r.stderr}`;
}

const transcript = [];
function record(label, args, input) {
  const r = runCli(args, input);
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

console.log(`=== Proof mode: ${mode} ===`);
console.log(
  `Build info: ${fs.existsSync(path.join(work, "dist", "build-info.json")) ? fs.readFileSync(path.join(work, "dist", "build-info.json"), "utf8").trim() : "n/a"}`,
);

if (mode === "head") {
  // Seed disposable fake profiles through the real CLI
  const seedMain = record(
    "seed main",
    [
      "models",
      "auth",
      "paste-api-key",
      "--provider",
      "openai",
      "--agent",
      "main",
      "--profile-id",
      "openai:main-fixture",
    ],
    "sk-fixture-main-0001\n",
  );
  assert(seedMain.status === 0, `seed main failed: ${seedMain.stderr}`);
  const seedSupport = record(
    "seed support",
    [
      "models",
      "auth",
      "paste-api-key",
      "--provider",
      "openai",
      "--agent",
      "support",
      "--profile-id",
      "openai:support-fixture",
    ],
    "sk-fixture-support-0002\n",
  );
  assert(seedSupport.status === 0, `seed support failed: ${seedSupport.stderr}`);

  const beforeMain = listProfiles("main");
  const beforeSupport = listProfiles("support");
  console.log("Before:", { beforeMain, beforeSupport });
  assert(
    beforeMain.length === 1 && beforeMain[0].id === "openai:main-fixture",
    "main seed not visible",
  );
  assert(
    beforeSupport.length === 1 && beforeSupport[0].id === "openai:support-fixture",
    "support seed not visible",
  );

  // PR 227191: status --usage human-readable output (no --json)
  for (const bad of ["客服", "---"]) {
    const r = record(`status usage ${bad}`, ["status", "--usage", "--agent", bad]);
    assert(r.status !== 0, `status --usage --agent ${bad} should fail`);
    const out = `${r.stdout}\n${r.stderr}`;
    assert(
      out.includes("Invalid --agent id. Run openclaw agents list to see configured agents."),
      `status ${bad} missing guidance: ${out}`,
    );
    assert(
      !out.includes("The CLI command failed") && !out.includes("openclaw doctor"),
      `status ${bad} leaked generic failure framing: ${out}`,
    );
  }
  const blank = record("status usage blank", ["status", "--usage", "--agent", " "]);
  assert(
    blank.status !== 0 && `${blank.stdout}${blank.stderr}`.includes("--agent must not be blank"),
    "blank agent should show guidance",
  );
  const statusMain = record("status usage main json", [
    "status",
    "--usage",
    "--agent",
    "main",
    "--json",
  ]);
  assert(statusMain.status === 0, `status --usage --agent main failed: ${statusMain.stderr}`);

  // PR 227219: infer model providers rejects unrepresentable ids
  for (const bad of ["客服", "---", "🚀"]) {
    const r = record(`infer providers ${bad}`, [
      "infer",
      "model",
      "providers",
      "--agent",
      bad,
      "--json",
    ]);
    assert(r.status !== 0, `infer providers ${bad} should fail`);
    assert(
      `${r.stdout}${r.stderr}`.includes(
        "Invalid --agent id. Run openclaw agents list to see configured agents.",
      ),
      `infer providers ${bad} missing guidance`,
    );
  }
  const ghost = record("infer providers ghost", [
    "infer",
    "model",
    "providers",
    "--agent",
    "ghost",
    "--json",
  ]);
  assert(
    ghost.status !== 0 && `${ghost.stdout}${ghost.stderr}`.includes('Unknown agent id "ghost"'),
    "ghost should report unknown agent",
  );

  // PR 227219: infer model auth logout rejects unrepresentable ids without mutating either store
  for (const bad of ["客服", "---"]) {
    const r = record(`logout rejected ${bad}`, [
      "infer",
      "model",
      "auth",
      "logout",
      "--provider",
      "openai",
      "--agent",
      bad,
      "--json",
    ]);
    assert(r.status !== 0, `logout ${bad} should fail`);
    assert(
      `${r.stdout}${r.stderr}`.includes(
        "Invalid --agent id. Run openclaw agents list to see configured agents.",
      ),
      `logout ${bad} missing guidance`,
    );
    const afterMain = listProfiles("main");
    const afterSupport = listProfiles("support");
    assert(
      JSON.stringify(afterMain) === JSON.stringify(beforeMain),
      `main store mutated on rejected logout ${bad}`,
    );
    assert(
      JSON.stringify(afterSupport) === JSON.stringify(beforeSupport),
      `support store mutated on rejected logout ${bad}`,
    );
  }

  // Valid controls: providers selection + auth status ownership + logout removes only target agent's profile
  const provMain = record("providers main control", [
    "infer",
    "model",
    "providers",
    "--agent",
    "main",
    "--json",
  ]);
  assert(
    provMain.status === 0 && JSON.parse(provMain.stdout).length > 0,
    `providers main control failed: ${provMain.stdout}`,
  );
  const provSupport = record("providers support control", [
    "infer",
    "model",
    "providers",
    "--agent",
    "support",
    "--json",
  ]);
  assert(
    provSupport.status === 0 && JSON.parse(provSupport.stdout).length > 0,
    `providers support control failed: ${provSupport.stdout}`,
  );
  const authMain = record("auth status main control", [
    "infer",
    "model",
    "auth",
    "status",
    "--agent",
    "main",
    "--json",
  ]);
  assert(
    authMain.status === 0 &&
      authMain.stdout.includes('"agentId": "main"') &&
      authMain.stdout.includes("openai:main-fixture") &&
      !authMain.stdout.includes("openai:support-fixture"),
    `auth status main leaked or missing profile: ${authMain.stdout}`,
  );
  const authSupport = record("auth status support control", [
    "infer",
    "model",
    "auth",
    "status",
    "--agent",
    "support",
    "--json",
  ]);
  assert(
    authSupport.status === 0 &&
      authSupport.stdout.includes('"agentId": "support"') &&
      authSupport.stdout.includes("openai:support-fixture") &&
      authSupport.stdout.includes("agents/support/agent/openclaw-agent.sqlite"),
    `auth status support missing own profile/store: ${authSupport.stdout}`,
  );

  const logoutSupport = record("logout support control", [
    "infer",
    "model",
    "auth",
    "logout",
    "--provider",
    "openai",
    "--agent",
    "support",
    "--json",
  ]);
  assert(logoutSupport.status === 0, `logout support failed: ${logoutSupport.stderr}`);
  assert(
    JSON.parse(logoutSupport.stdout).removedProfiles.includes("openai:support-fixture"),
    `support logout did not remove support profile: ${logoutSupport.stdout}`,
  );
  const finalSupport = listProfiles("support");
  console.log("After control logout:", { finalSupport });
  assert(
    Array.isArray(finalSupport) && finalSupport.length === 0,
    "support profile was not removed by support logout",
  );

  console.log("\n--- Terminal transcript (redacted) ---");
  for (const t of transcript) {
    console.log(`$ openclaw ${t.args.join(" ")}  [exit ${t.status}]`);
    const text = (t.stdout || t.stderr).replace(/sk-fixture-[a-z]+-\d+/g, "<REDACTED_FAKE_KEY>");
    console.log(text.slice(0, 600));
    console.log("");
  }
  console.log("ALL_HEAD_ASSERTIONS_PASSED");
} else {
  // BASE run: verify original defect exists on unpatched source build
  for (const bad of ["客服", "---"]) {
    const r = record(`BASE status usage ${bad}`, ["status", "--usage", "--agent", bad]);
    assert(
      r.status === 0,
      `BASE status --usage --agent ${bad} should exit 0 (silent main fallback)`,
    );
    const r2 = record(`BASE logout ${bad}`, [
      "infer",
      "model",
      "auth",
      "logout",
      "--provider",
      "openai",
      "--agent",
      bad,
      "--json",
    ]);
    assert(r2.status === 0, `BASE logout ${bad} should exit 0 (silent main fallback)`);
  }
  for (const t of transcript) {
    console.log(`$ openclaw ${t.args.join(" ")}  [exit ${t.status}]`);
    console.log((t.stdout || t.stderr).slice(0, 400));
  }
  console.log("ALL_BASE_ASSERTIONS_PASSED");
}

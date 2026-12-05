#!/usr/bin/env node
/**
 * The 0.3.3 gate defect, as a runnable test — the shape every real log has and
 * our own fixture set never carried: a request line with `usage` beside it.
 *
 * Three behaviours are pinned, in both directions:
 *
 *   1. identical prompt bytes + `cache_read_input_tokens` 181 -> 0  => MISS,
 *      rule `provider-reported-miss`, non-zero exit. Never CLEAN.
 *   2. identical prompt bytes + differing response-side `id`/`created` => CLEAN,
 *      exit 0, no divergence. Never BROKEN PREFIX.
 *   3. the response-side `usage` block is NOT prompt bytes: adding it must not
 *      change the canonical byte count, the offset or the price totals.
 *
 * Plus two guards: no `usage` anywhere behaves as before, and an unchanged
 * `cache_read` does not invent a miss.
 *
 * Runs against any cacheproof CLI, so the same file proves the bug on the packed
 * 0.3.3 tarball and the fix on the working tree:
 *
 *   CACHEPROOF_CLI=/tmp/unpacked/package/dist/cli.js node test/repro-033.js
 *   node test/repro-033.js                       # this repo's dist/cli.js
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const CLI = process.env.CACHEPROOF_CLI || path.join(__dirname, "..", "dist", "cli.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-repro-033-"));

let passed = 0;
const failures = [];

function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    process.stdout.write(`  PASS ${name}\n`);
    return;
  }
  const line = `${name}${detail ? ` — ${detail}` : ""}`;
  failures.push(line);
  process.stdout.write(`  FAIL ${line}\n`);
}

function run(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    json = null;
  }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr, json };
}

function writeJson(name, value) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, JSON.stringify(value), "utf8");
  return file;
}

// One prompt, byte-for-byte, used by every case below. `usage` and `id`/`created`
// are response-side siblings added BESIDE it, never inside it.
const PROMPT = {
  model: "claude-3-5-sonnet-20241022",
  max_tokens: 1024,
  system: [
    {
      type: "text",
      text: "HOUSE RULES (stable, never edit): cite the artifact, not your memory of it.",
      cache_control: { type: "ephemeral" },
    },
  ],
  messages: [
    { role: "user", content: [{ type: "text", text: "Why did invoice 8841 come out 2 cents short?" }] },
  ],
};

const OPENAI_PROMPT = {
  model: "gpt-4o",
  messages: [
    { role: "system", content: "HOUSE RULES (stable, never edit): cite the artifact." },
    { role: "user", content: "Why did invoice 8841 come out 2 cents short?" },
  ],
};

const usage = (cacheRead, cacheWrite) => ({
  input_tokens: 12,
  output_tokens: 5,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: cacheWrite,
});

process.stdout.write(`repro-033 against ${CLI}\n\n`);

// ---------------------------------------------------------------- 1. real miss
{
  const log = path.join(tmp, "miss.jsonl");
  fs.writeFileSync(
    log,
    [JSON.stringify({ ...PROMPT, usage: usage(181, 0) }), JSON.stringify({ ...PROMPT, usage: usage(0, 181) })].join("\n"),
    "utf8",
  );
  const result = run(["check", log, "--model", "claude-3-5-sonnet"]);
  check("a provider-reported miss exits non-zero", result.code !== 0, `exit ${result.code}`);
  check(
    "a provider-reported miss is not CLEAN",
    !/verdict: CLEAN/.test(result.stdout),
    result.stdout.split("\n").find((line) => line.startsWith("verdict:")) || "no verdict line",
  );
  check(
    "the verdict names the provider-reported miss",
    /PROVIDER-REPORTED MISS/.test(result.stdout) && /provider-reported-miss/.test(result.stdout),
    result.stdout.split("\n").find((line) => line.startsWith("verdict:")) || "no verdict line",
  );

  const json = run(["check", log, "--model", "claude-3-5-sonnet", "--json"]);
  check("--json reports rule provider-reported-miss", json.json && json.json.classification && json.json.classification.rule === "provider-reported-miss",
    json.json && json.json.classification ? String(json.json.classification.rule) : "no JSON");
  check("--json reports clean=false", json.json && json.json.clean === false, json.json ? String(json.json.clean) : "no JSON");
  check("--json reports no divergence inside the prompt", json.json && json.json.offset === null,
    json.json ? String(json.json.offset) : "no JSON");
  check(
    "--json evidence names the field and both values",
    json.json && /usage\.cache_read_input_tokens 181 -> 0/.test(JSON.stringify(json.json.classification.evidence)),
    json.json ? JSON.stringify(json.json.classification) : "no JSON",
  );

  // The finding has a baseline key, like every other rule: rule + the response-side path.
  const base = path.join(tmp, "baseline.json");
  run(["check", log, "--model", "claude-3-5-sonnet", "--write-baseline", base]);
  let keys = [];
  try {
    keys = Object.keys(JSON.parse(fs.readFileSync(base, "utf8")).findings);
  } catch {
    keys = [];
  }
  check(
    "the miss records baseline key provider-reported-miss|usage.cache_read_input_tokens",
    keys.includes("provider-reported-miss|usage.cache_read_input_tokens"),
    keys.join(",") || "no findings recorded",
  );
}

// ------------------------------------------- 2. identical bytes, response noise
{
  const a = writeJson("id_a.json", { ...OPENAI_PROMPT, id: "resp_018f2a", created: 1796479000 });
  const b = writeJson("id_b.json", { ...OPENAI_PROMPT, id: "resp_018f2b", created: 1796479060 });
  const result = run(["check", a, b, "--provider", "openai"]);
  check("differing response id/created with an identical prompt exits 0", result.code === 0, `exit ${result.code}`);
  check(
    "differing response id/created is CLEAN, never BROKEN PREFIX",
    /verdict: CLEAN/.test(result.stdout) && !/BROKEN PREFIX/.test(result.stdout),
    result.stdout.split("\n").find((line) => line.startsWith("verdict:")) || "no verdict line",
  );
  const json = run(["check", a, b, "--provider", "openai", "--json"]);
  check("no divergence is reported for response-side fields", json.json && json.json.offset === null,
    json.json ? String(json.json.offset) : "no JSON");
  check("no prompt change is listed", json.json && Array.isArray(json.json.changes) && json.json.changes.length === 0,
    json.json ? JSON.stringify(json.json.changes) : "no JSON");
}

// --------------------------------- 3. `usage` is not prompt: same bytes, same price
{
  const plain = writeJson("plain.json", PROMPT);
  const withUsage = writeJson("with-usage.json", { ...PROMPT, usage: usage(181, 0) });
  const json = run(["check", plain, withUsage, "--json"]);
  const control = run(["check", plain, plain, "--json"]);
  check(
    "adding a response-side usage block does not change the canonical prompt size",
    json.json && json.json.requests.a.canonical_bytes === json.json.requests.b.canonical_bytes,
    json.json ? `${json.json.requests.a.canonical_bytes} vs ${json.json.requests.b.canonical_bytes}` : "no JSON",
  );
  check("adding a usage block does not fabricate a divergence", json.json && json.json.offset === null,
    json.json ? String(json.json.offset) : "no JSON");
  check(
    "adding a usage block does not change the price totals",
    json.json && control.json &&
      json.json.price.prefix_tokens === control.json.price.prefix_tokens &&
      json.json.price.total_tokens === control.json.price.total_tokens,
    json.json && control.json
      ? `${json.json.price.prefix_tokens}/${json.json.price.total_tokens} vs ${control.json.price.prefix_tokens}/${control.json.price.total_tokens}`
      : "no JSON",
  );
  check("adding a usage block exits 0", json.code === 0, `exit ${json.code}`);
}

// --------------------------------------------- 4. unchanged: no usage in the log
{
  const a = writeJson("nousage_a.json", PROMPT);
  const b = writeJson("nousage_b.json", PROMPT);
  const result = run(["check", a, b]);
  check("a log line with no usage at all exits 0", result.code === 0, `exit ${result.code}`);
  check("a log line with no usage at all is CLEAN", /verdict: CLEAN/.test(result.stdout),
    result.stdout.split("\n").find((line) => line.startsWith("verdict:")) || "no verdict line");
}

// ----------------------------------- 5. guard: an unchanged cache_read is no miss
{
  const a = writeJson("hit_a.json", { ...PROMPT, usage: usage(181, 0) });
  const b = writeJson("hit_b.json", { ...PROMPT, usage: usage(181, 0) });
  const result = run(["check", a, b, "--json"]);
  check("an unchanged cache_read is not a miss", result.code === 0 && result.json && result.json.classification.rule === null,
    result.json ? `exit ${result.code}, rule ${String(result.json.classification.rule)}` : `exit ${result.code}`);
}

fs.rmSync(tmp, { recursive: true, force: true });

const total = passed + failures.length;
process.stdout.write(`\nrepro-033: ${total} checks — ${passed} passed, ${failures.length} failed\n`);
for (const failure of failures) process.stdout.write(`  FAIL ${failure}\n`);
if (failures.length > 0) process.exitCode = 1;

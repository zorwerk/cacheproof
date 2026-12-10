#!/usr/bin/env node
/**
 * Zero-dependency test runner.
 *
 * The rule this file enforces: every rule is proven twice — a hostile fixture that
 * must fire and a clean fixture that must stay quiet — and the byte offset is
 * proven against an implementation that is not the one under test
 * (test/fixtures/derive_offsets.py, Python, its own canonicaliser). That Python
 * side restates the same four prompt-region keys as src/ingest.ts, so the offset
 * check proves serialisation only; the region's key list is proven load-bearing
 * separately, in "prompt region definition".
 *
 * Run: npm test    (after npm run build)
 */

const { execFileSync, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const FIXTURES = path.join(ROOT, "test", "fixtures");
// The built rule list, so every count in the suite (and in the prose it grades) derives from one array.
const { RULE_IDS } = require(path.join(ROOT, "dist", "classify.js"));

let pass = 0;
const failures = [];
const skips = [];
let group = "";

function section(name) {
  group = name;
}

function check(name, condition, detail) {
  if (condition) {
    pass += 1;
    return;
  }
  failures.push(`${group} :: ${name}${detail ? ` — ${detail}` : ""}`);
}

/**
 * An instrument that could not run is NOT a passing instrument. It is counted,
 * printed in the totals, and — being mandatory by default — it fails the suite
 * unless the operator says out loud that this is an offline run.
 *
 * The old version printed a SKIP line and counted nothing: 289 checks passed on
 * a run that was missing three, and the only tell was a line nobody reads on a
 * green suite. A skip that cannot be seen in the total is a skip that is approved
 * by default.
 */
function skip(name, reason, options) {
  const mandatory = !options || options.mandatory !== false;
  const entry = `${group} :: ${name} — ${reason}`;
  skips.push(entry);
  if (mandatory && process.env.CACHEPROOF_ALLOW_OFFLINE !== "1") {
    failures.push(`${entry} (MANDATORY instrument skipped; set CACHEPROOF_ALLOW_OFFLINE=1 to accept an offline run)`);
  }
}

/**
 * The suite's totals, rendered from the counters.
 *
 * Shared by the normal exit and by the crash handler below, because a red line without a
 * totals line is unreadable: it says something broke and refuses to say how much of the
 * suite ran, which check found it, or whether the run was even the suite the operator
 * intended. Every path out of this file goes through here.
 */
function renderTotals() {
  const total = pass + skips.length + failures.length;
  const skipNote = skips.length > 0 ? `, ${skips.length} skipped` : "";
  const lines = [`\ncacheproof ${total} checks — ${pass} passed${skipNote}, ${failures.length} failed\n`];
  for (const entry of skips) lines.push(`  SKIP ${entry}`);
  for (const failure of failures) lines.push(`  FAIL ${failure}`);
  return `${lines.join("\n")}\n`;
}

let crashReported = false;

/**
 * A crash is not a verdict, and a red with no totals is not a report.
 *
 * Any throw that escapes the runner — an unguarded execFileSync, a rejected promise — used
 * to reach Node's default handler, which prints a stack trace and exits 1 with NO totals
 * line and NO FAIL line. That is what t_033ffb63 measured: `node test/run.js` exited 1 after
 * a loaded-child assertion, and the only evidence left was a `Command failed` stack. The
 * operator could not tell a broken suite from a broken machine, or which of 581 checks it
 * died before.
 *
 * The two children that throw this way are caught where they are spawned (below). This is
 * the belt-and-braces layer: whatever else slips through prints the totals collected so far
 * plus ONE named failure that says where the suite died, then exits 1. `fs.writeSync` because
 * the report has to survive `process.exit` on a piped stdout.
 */
function reportCrash(kind, error) {
  if (crashReported) return; // a throwing handler must not loop on itself
  crashReported = true;
  const stack = error && error.stack ? String(error.stack) : String(error);
  failures.push(`suite crashed at section ${group || "(before the first section)"} — ${kind}: ${stack.split("\n")[0]}`);
  const report = `${renderTotals()}\n${stack}\n`;
  try {
    fs.writeSync(1, report);
  } catch {
    console.log(report);
  }
  process.exit(1);
}

process.on("uncaughtException", (error) => reportCrash("uncaughtException", error));
process.on("unhandledRejection", (reason) => reportCrash("unhandledRejection", reason));

/**
 * A child process that exits non-zero is a verdict about the child, not a reason to stop
 * reporting. These helpers read the child's own words so a caught throw is named with the
 * cause the child measured rather than a paraphrase of "command failed".
 */
function childCounts(output) {
  const text = String(output || "");
  const at = (label) => {
    // node:test prints `ℹ tests 21` (spec) or `# tests 21` (tap); both are counted here.
    const match = new RegExp(`(?:^|\\n)[^\\S\\n]*(?:ℹ|#)?\\s*${label} (\\d+)`).exec(text);
    return match ? Number(match[1]) : null;
  };
  return { tests: at("tests"), pass: at("pass"), fail: at("fail") };
}

function firstCauseLine(output) {
  const lines = String(output || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const named = lines.find((line) => /(AssertionError|Error)( \[[A-Z_]+\])?:/.test(line));
  const picked = named || lines.find((line) => /^✖/.test(line)) || lines[lines.length - 1];
  if (!picked) return "the child printed nothing";
  return picked.length > 300 ? `${picked.slice(0, 297)}…` : picked;
}

function childTail(output, limit) {
  const lines = String(output || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.slice(-(limit || 8)).join(" | ").slice(0, 900);
}

function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    return {
      code: typeof error.status === "number" ? error.status : -1,
      stdout: error.stdout ? String(error.stdout) : "",
      stderr: error.stderr ? String(error.stderr) : "",
    };
  }
}

function runJson(args) {
  const result = run([...args, "--json"]);
  let parsed = null;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = null;
  }
  return { ...result, json: parsed };
}

function near(actual, expected, tolerance) {
  return Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance;
}

/**
 * One line of a child's output, for a failure detail. A pin that fails because a child printed
 * nothing has to say so in its own line: a stack trace is not a receipt, a quoted snippet is.
 */
function excerpt(text) {
  const flat = String(text === undefined || text === null ? "" : text).replace(/\s+/g, " ").trim();
  if (!flat) return "(empty)";
  return flat.length > 160 ? `${flat.slice(0, 160)}…` : flat;
}

// ---------------------------------------------------------------- fixtures
section("fixtures");
const cases = fs
  .readdirSync(FIXTURES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

check("fixture count is 16", cases.length === 16, `found ${cases.length}`);

for (const name of cases) {
  const dir = path.join(FIXTURES, name);
  const expected = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8"));
  const result = runJson([
    "check",
    path.join(dir, "a.json"),
    path.join(dir, "b.json"),
  ]);

  check(`${name}: exit ${expected.exit}`, result.code === expected.exit, `got ${result.code} ${result.stderr.trim()}`);

  if (expected.exit === 2) {
    check(`${name}: reported a reason on stderr`, result.stderr.trim().length > 0, "no stderr");
    continue;
  }

  check(`${name}: machine-readable output`, result.json !== null, "stdout was not JSON");
  if (!result.json) continue;

  const rule = result.json.classification ? result.json.classification.rule : undefined;
  check(`${name}: rule ${String(expected.rule)}`, rule === expected.rule, `got ${String(rule)}`);

  // Cross-implementation agreement on the offset: expected.offset was produced by
  // derive_offsets.py, not by the TypeScript canonicaliser under test. Both sides
  // restate the same four prompt-region keys by design, so this proves the two
  // SERIALISERS agree — not that the region definition is right. The key list is
  // falsified separately by "prompt region definition" below.
  check(
    `${name}: offset matches the Python derivation (${String(expected.offset)})`,
    result.json.offset === expected.offset,
    `got ${String(result.json.offset)}`,
  );
  check(
    `${name}: canonical byte count A (${expected.canonical_bytes_a})`,
    result.json.requests.a.canonical_bytes === expected.canonical_bytes_a,
    `got ${result.json.requests.a.canonical_bytes}`,
  );
  check(
    `${name}: canonical byte count B (${expected.canonical_bytes_b})`,
    result.json.requests.b.canonical_bytes === expected.canonical_bytes_b,
    `got ${result.json.requests.b.canonical_bytes}`,
  );
}

// ------------------------------- prompt region definition (0.3.3 — Iris F1)
// The fixture offsets above are checked against derive_offsets.py, but both
// implementations restate the same four prompt-region keys — so a region that
// drops or adds a key agrees with Python by construction. These checks are the
// independent statement of what the region IS: each key must be load-bearing, so
// removing it from PROMPT_KEYS (or from promptRegion's loop) stops the canonical
// byte count from changing and fails here by name. Mutating the region is the
// test; the fixtures grade its serialisation, never its definition.
section("prompt region definition (0.3.3 — Iris F1)");
{
  const { promptRegion } = require(path.join(ROOT, "dist", "ingest"));
  const { stableStringify } = require(path.join(ROOT, "dist", "canonical"));
  // Restated here on purpose: if this list were imported from the module under
  // test, the check would agree with a wrong region by construction.
  const REQUIRED_KEYS = ["model", "tools", "system", "messages"];
  const payload = {
    model: "claude-3-5-sonnet",
    tools: [{ name: "lookup", input_schema: { type: "object" } }],
    system: "You are a careful assistant.",
    messages: [{ role: "user", content: "why is my cache cold?" }],
    // Response-side siblings a real log carries beside the request; not prompt bytes.
    usage: { input_tokens: 900, cache_read_input_tokens: 640 },
    max_tokens: 512,
  };
  const regionBytes = (value) => stableStringify(promptRegion(value)).bytes.length;
  const full = regionBytes(payload);
  for (const key of REQUIRED_KEYS) {
    const without = { ...payload };
    delete without[key];
    check(
      `region hashes ${key} (dropping it must change the canonical byte count)`,
      regionBytes(without) !== full,
      `${key} dropped from the payload: still ${full} bytes — the region ignores ${key}`,
    );
  }
  check(
    "region excludes response-side siblings (usage, max_tokens)",
    regionBytes({ ...payload, usage: { input_tokens: 1 }, max_tokens: 1 }) === full,
    "a non-prompt key changed the canonical byte count",
  );
}

// --------------------------------------- provider-reported miss (0.3.3 defect)
section("provider-reported miss (0.3.3 defect)");
// The shape every real log has and no shipped fixture carried: `usage` beside the
// request. test/repro-033.js is CLI-path-parameterised so the same file proves the
// bug on the packed 0.3.3 tarball and the fix here.
{
  const { spawnSync } = require("child_process");
  const repro = spawnSync(process.execPath, [path.join(ROOT, "test", "repro-033.js")], {
    encoding: "utf8",
    env: { ...process.env, CACHEPROOF_CLI: CLI },
  });
  check("repro-033 (usage beside the request) exits 0", repro.status === 0,
    `exit ${repro.status} ${String(repro.stderr || "").slice(0, 200)}`);
  check("repro-033 reports 0 failed checks", /0 failed/.test(String(repro.stdout)),
    String(repro.stdout || "").split("\n").slice(-4).join(" | "));
}

// ------------------------------------------------------------- price arithmetic
section("price");
// The published example from the demand dossier §4.2: a 640-token stable prefix
// inside a 695-token request, Anthropic rates.
const dossier = runJson([
  "price",
  "--provider",
  "anthropic",
  "--model",
  "claude-3-5-sonnet",
  "--tokens-prefix",
  "640",
  "--tokens-total",
  "695",
]);
check("dossier example exits 0", dossier.code === 0, dossier.stderr.trim());
if (dossier.json) {
  check("miss cost $0.00261", near(dossier.json.missCost, 0.00261, 1e-5), `got ${dossier.json.missCost}`);
  check("hit cost $0.00036", near(dossier.json.hitCost, 0.00036, 1e-5), `got ${dossier.json.hitCost}`);
  check("miss multiple 7.30x", near(dossier.json.multiple, 7.3, 0.01), `got ${dossier.json.multiple}`);
  check("tail is 55 tokens", dossier.json.tailTokens === 55, `got ${dossier.json.tailTokens}`);
}

const implicit = runJson([
  "price",
  "--provider",
  "deepseek",
  "--model",
  "deepseek-v2.5",
  "--tokens-prefix",
  "640",
  "--tokens-total",
  "695",
]);
if (implicit.json) {
  // Rates are per million tokens: 640 * 0.014/1e6 + 55 * 0.14/1e6 = 0.00001666
  // (0.00000896 + 0.0000077). A miss is 695 * 0.14/1e6 = 0.0000973.
  check("deepseek hit cost 0.00001666", near(implicit.json.hitCost, 0.00001666, 1e-9), `got ${implicit.json.hitCost}`);
  check("deepseek miss cost 0.0000973", near(implicit.json.missCost, 0.0000973, 1e-9), `got ${implicit.json.missCost}`);
  check("deepseek multiple 5.84x", near(implicit.json.multiple, 5.8403, 0.01), `got ${implicit.json.multiple}`);
}

// ------------------------------------------------------- byte units (audit D1)
section("byte units");
// JavaScript string length is UTF-16 code units. Every number this tool prints is
// a byte count, so it must survive text outside ASCII — that was audit D1.
const { stableStringify } = require("../dist/canonical");
const unicodeDir = path.join(FIXTURES, "encoding-unicode__hostile");
const unicodePayload = JSON.parse(fs.readFileSync(path.join(unicodeDir, "a.json"), "utf8"));
const unicodeCanonical = stableStringify(unicodePayload);
check(
  "canonical.bytes length equals Buffer.byteLength(text)",
  unicodeCanonical.bytes.length === Buffer.byteLength(unicodeCanonical.text, "utf8"),
  `${unicodeCanonical.bytes.length} vs ${Buffer.byteLength(unicodeCanonical.text, "utf8")}`,
);
check(
  "multi-byte text makes byte length strictly greater than UTF-16 length",
  unicodeCanonical.bytes.length > unicodeCanonical.text.length,
  `bytes ${unicodeCanonical.bytes.length} · utf16 ${unicodeCanonical.text.length}`,
);

// Audit D4: the span accounting feeds the implicit-prefix region derivation, and no test failed when
// `Buffer.byteLength(chunk, "utf8")` in canonical.ts was reverted to `chunk.length`. Two independent
// checks, neither of which reuses the implementation's arithmetic:
//   (a) each span slice, decoded strictly, must be a complete JSON string token — a code-unit offset
//       lands mid-character on CJK text and a fatal UTF-8 decode throws;
//   (b) the last span must end exactly at the canonical byte length.
const cjkPayload = {
  system: [{ text: `キャッシュ ${"α".repeat(40)} 安定`, type: "text" }],
  user: "日本語テキスト",
};
const cjkCanonical = stableStringify(cjkPayload);
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });
const spanSlices = cjkCanonical.spans.map((span) => {
  try {
    return strictUtf8.decode(cjkCanonical.bytes.subarray(span.start, span.end));
  } catch {
    return null;
  }
});
check(
  "every span boundary falls on a character boundary in the canonical BYTES",
  spanSlices.every((slice) => slice !== null) &&
    spanSlices.filter((slice) => slice.startsWith('"')).length >= 3,
  `spans ${cjkCanonical.spans.map((s) => `${s.start}-${s.end}`).join(" ")}`,
);
check(
  "the last span ends exactly at the canonical byte length",
  cjkCanonical.spans[cjkCanonical.spans.length - 1].end === cjkCanonical.bytes.length &&
    cjkCanonical.bytes.length > cjkCanonical.text.length,
  `end ${cjkCanonical.spans[cjkCanonical.spans.length - 1].end} · bytes ${cjkCanonical.bytes.length} · utf16 ${cjkCanonical.text.length}`,
);
// The same invariant must hold on ASCII, where bytes and code units coincide. Stated separately so
// the pair is explicit: ASCII passes both before and after a units mutation (it cannot discriminate),
// CJK passes only on correct bytes. A test that failed on ASCII would be broken, not strict.
const asciiCanonical = stableStringify({ system: [{ text: "plain ascii prompt", type: "text" }] });
check(
  "the same span invariant holds on ASCII (bytes == code units there)",
  asciiCanonical.spans[asciiCanonical.spans.length - 1].end === asciiCanonical.bytes.length &&
    asciiCanonical.bytes.length === asciiCanonical.text.length,
  `end ${asciiCanonical.spans[asciiCanonical.spans.length - 1].end} · bytes ${asciiCanonical.bytes.length}`,
);
const unicodeExpected = JSON.parse(fs.readFileSync(path.join(unicodeDir, "expected.json"), "utf8"));
// The pin is the PROMPT REGION's byte length: response-side and generation
// siblings are not hashed (0.3.3 defect). Strip with the same exported helper the
// CLI uses, then assert bytes != code units, which is what D1 was about.
const { promptRegion } = require("../dist/ingest");
const unicodePromptCanonical = stableStringify(promptRegion(unicodePayload));
check(
  "the unicode fixture is pinned in bytes, not code units",
  unicodeExpected.canonical_bytes_a === unicodePromptCanonical.bytes.length &&
    unicodeExpected.canonical_bytes_a !== unicodePromptCanonical.text.length,
  `pin ${unicodeExpected.canonical_bytes_a} · bytes ${unicodePromptCanonical.bytes.length} · utf16 ${unicodePromptCanonical.text.length}`,
);

// -------------------------------------------------------------- gate boundary
section("gate");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-"));

// A table where a hit costs exactly what a miss costs: the boundary must PASS.
const flatRates = path.join(tmp, "flat-rates.json");
fs.writeFileSync(
  flatRates,
  JSON.stringify({
    as_of: "test",
    providers: {
      anthropic: {
        default_model: "flat",
        cache_mode: "explicit",
        models: {
          flat: { input_per_mtok: 3, cache_write_per_mtok: 3, cache_read_per_mtok: 3 },
        },
      },
    },
  }),
);

const flat = runJson([
  "price",
  "--rates",
  flatRates,
  "--provider",
  "anthropic",
  "--model",
  "flat",
  "--tokens-prefix",
  "640",
  "--tokens-total",
  "695",
]);
if (flat.json) {
  check("equal cost gives exactly 1.00x", near(flat.json.multiple, 1.0, 1e-9), `got ${flat.json.multiple}`);
}

const hostile = path.join(FIXTURES, "r1-volatile-above-breakpoint__hostile");
const boundaryPass = run([
  "check",
  path.join(hostile, "a.json"),
  path.join(hostile, "b.json"),
  "--rates",
  flatRates,
  "--model",
  "flat",
  "--max-miss-multiple",
  "1.0",
]);
check("multiple exactly 1.0 passes the 1.0 gate", boundaryPass.code === 0, `got ${boundaryPass.code}`);

const strict = run([
  "check",
  path.join(hostile, "a.json"),
  path.join(hostile, "b.json"),
  "--max-miss-multiple",
  "0.5",
]);
check("a threshold below 1 is rejected as unusable input", strict.code === 2, `got ${strict.code}`);

// This fixture's measured multiple is ~4.33x, so 10.0 is loose enough to pass it.
const brokenGate = run([
  "check",
  path.join(hostile, "a.json"),
  path.join(hostile, "b.json"),
  "--max-miss-multiple",
  "10.0",
]);
check("a real miss below a loose threshold passes but stays reported", brokenGate.code === 0, `got ${brokenGate.code}`);
check(
  "the loose-threshold pass still prints BROKEN PREFIX",
  /BROKEN PREFIX/.test(brokenGate.stdout),
  brokenGate.stdout.slice(0, 120),
);

// ------------------------------------------------------------- input handling
section("input");
const missing = run(["check", path.join(tmp, "nope.json"), path.join(tmp, "nope2.json")]);
check("missing file is cannot-decide (2)", missing.code === 2, `got ${missing.code}`);

const unknownProvider = run([
  "check",
  path.join(hostile, "a.json"),
  path.join(hostile, "b.json"),
  "--provider",
  "acme",
]);
check("unknown provider is cannot-decide (2)", unknownProvider.code === 2, `got ${unknownProvider.code}`);

// A UTF-8 BOM must be tolerated; a BOM'd file that is still not JSON must say why.
section("encoding");
const bomGarbage = path.join(tmp, "bom_garbage.json");
fs.writeFileSync(bomGarbage, `\uFEFFthis is not json`, "utf8");
const bomResult = run(["check", bomGarbage, bomGarbage]);
check("BOM + invalid content is cannot-decide (2)", bomResult.code === 2, `got ${bomResult.code}`);
check(
  "BOM + invalid content names the BOM instead of blaming the syntax",
  /BOM/.test(bomResult.stderr),
  bomResult.stderr.trim().slice(0, 120),
);
const bomFixture = run([
  "check",
  path.join(FIXTURES, "encoding-bom__clean", "a.json"),
  path.join(FIXTURES, "encoding-bom__clean", "b.json"),
]);
check("a valid BOM'd request pair is graded, not rejected", bomFixture.code === 0, `got ${bomFixture.code}`);

// The retrieval-insert evidence string once printed a code-unit count while calling it "canonical
// bytes" — the same defect as D1, one layer deeper. A CJK block makes the two units differ 3:1, so
// the number in the message is checkable against the canonicalisation the tool itself performs.
const r3a = JSON.parse(fs.readFileSync(path.join(FIXTURES, "r3-retrieval-insert__hostile", "a.json"), "utf8"));
const r3b = JSON.parse(fs.readFileSync(path.join(FIXTURES, "r3-retrieval-insert__hostile", "b.json"), "utf8"));
const insertedBlock = r3b.system[0];
insertedBlock.text = `RETRIEVED CONTEXT\n${"檢".repeat(100)}`;
const cjkA = path.join(tmp, "cjk_r3_a.json");
const cjkB = path.join(tmp, "cjk_r3_b.json");
fs.writeFileSync(cjkA, JSON.stringify(r3a), "utf8");
fs.writeFileSync(cjkB, JSON.stringify(r3b), "utf8");
const cjkResult = runJson(["check", cjkA, cjkB]);
const cjkEvidence = cjkResult.json && cjkResult.json.classification
  ? String(cjkResult.json.classification.evidence[0])
  : "";
const cjkBytes = stableStringify(insertedBlock).bytes.length;
check(
  "retrieval-insert evidence counts canonical bytes, not code units",
  cjkEvidence.includes(`(${cjkBytes} canonical bytes`),
  `expected ${cjkBytes} B in: ${cjkEvidence.slice(0, 120)}`,
);
check(
  "that evidence number is genuinely larger than a code-unit count",
  cjkBytes > insertedBlock.text.length,
  `bytes ${cjkBytes} · units ${insertedBlock.text.length}`,
);

// JSONL run: three stacked payloads, the middle one carrying a broken prefix.
const cleanDir = path.join(FIXTURES, "r2-tool-order__clean");
const runFile = path.join(tmp, "run.jsonl");
const p1 = fs.readFileSync(path.join(cleanDir, "a.json"), "utf8").trim();
const p2 = fs.readFileSync(path.join(cleanDir, "b.json"), "utf8").trim();
const p3 = fs.readFileSync(path.join(hostile, "a.json"), "utf8").trim();
const p4 = fs.readFileSync(path.join(hostile, "b.json"), "utf8").trim();
fs.writeFileSync(runFile, [p1, p2, p3, p4].map((line) => line.replace(/\n/g, " ")).join("\n"));

const jsonlClean = run(["check", runFile]);
check(
  "a JSONL run with a broken pair somewhere exits 1 (worst pair wins)",
  jsonlClean.code === 1,
  `got ${jsonlClean.code}`,
);

const jsonlSingle = path.join(tmp, "single.json");
fs.writeFileSync(jsonlSingle, p1);
const single = run(["check", jsonlSingle]);
check("one file with one payload cannot decide (2)", single.code === 2, `got ${single.code}`);

// ------------------------------------------------- implicit prefix (D4 / D1c)
section("region");
// OpenAI declares no breakpoint, so the cached region is the shared byte prefix, derived from span
// ends. Iris's D1c: a CJK payload whose change lands *after* the prefix must stay clean and outside
// the region. Nothing in the suite failed when the span arithmetic was reverted to code units, so
// this is the end-to-end half of that hole.
function cjkPair(tag, tailA, tailB, prefixText) {
  const make = (tail) => ({
    model: "gpt-4o",
    messages: [{ role: "user", content: `${prefixText}${tail}` }],
  });
  const pa = path.join(tmp, `${tag}_a.json`);
  const pb = path.join(tmp, `${tag}_b.json`);
  fs.writeFileSync(pa, JSON.stringify(make(tailA)), "utf8");
  fs.writeFileSync(pb, JSON.stringify(make(tailB)), "utf8");
  return [pa, pb];
}
const cjkPrefix = `安定した前置き ${"日本語".repeat(30)} `;
const [afterA, afterB] = cjkPair("implicit_after", "ALPHA", "ALPHA2", cjkPrefix);
const afterResult = runJson(["check", afterA, afterB, "--provider", "openai"]);
check(
  "implicit prefix + CJK: a change after the prefix stays clean (exit 0)",
  afterResult.code === 0,
  `exit ${afterResult.code} · ${afterResult.stderr.trim()}`,
);
check(
  "implicit prefix + CJK: the change is outside the cached region",
  afterResult.json !== null &&
    afterResult.json.classification.in_cached_region === false &&
    afterResult.json.classification.rule === null,
  JSON.stringify(afterResult.json && afterResult.json.classification),
);
// Control: same provider and encoding, but the change is one that must always be classified — a model
// swap. It proves the region logic is live for openai on this path, so the clean verdict above is a
// measurement and not a tool that stopped classifying.
const modelA = path.join(tmp, "implicit_model_a.json");
const modelB = path.join(tmp, "implicit_model_b.json");
fs.writeFileSync(modelA, JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: cjkPrefix }] }), "utf8");
fs.writeFileSync(modelB, JSON.stringify({ model: "gpt-4-turbo", messages: [{ role: "user", content: cjkPrefix }] }), "utf8");
const modelResult = runJson(["check", modelA, modelB, "--provider", "openai"]);
check(
  "implicit prefix + CJK control: a model swap is classified (exit 1, in region)",
  modelResult.code === 1 &&
    modelResult.json !== null &&
    modelResult.json.classification.in_cached_region === true,
  `exit ${modelResult.code} · ${JSON.stringify(modelResult.json && modelResult.json.classification)}`,
);
// F2: a change wholly inside the FINAL message. The cache is intact (every shared byte
// above the divergence still hits) and the request changed — so the verdict must say
// both, instead of CLEAN under a shared figure smaller than the prompt. The exit code
// stays 0: a tail change is not a cache miss, and making it 1 would turn every edited
// question into a red build. Append-only stays CLEAN (F4/F5) — a growing chat is the
// healthy shape, so this must not graduate into a warning on every call.
{
  const writePair = (tag, a, b) => {
    const fileA = path.join(tmp, `${tag}_a.json`);
    const fileB = path.join(tmp, `${tag}_b.json`);
    fs.writeFileSync(fileA, JSON.stringify(a), "utf8");
    fs.writeFileSync(fileB, JSON.stringify(b), "utf8");
    return [fileA, fileB];
  };
  const finalA = "alpha question";
  const finalB = "beta question";
  const [editA, editB] = writePair(
    "final_edit",
    { model: "gpt-4o", messages: [{ role: "user", content: finalA }] },
    { model: "gpt-4o", messages: [{ role: "user", content: finalB }] },
  );
  const editHuman = run(["check", editA, editB, "--provider", "openai"]);
  check(
    "change inside the final message: exit 0 — it is not a cache miss",
    editHuman.code === 0,
    `exit ${editHuman.code} · ${editHuman.stderr.trim()}`,
  );
  check(
    "change inside the final message: the verdict is named CHANGED AFTER CACHED REGION",
    /verdict: CHANGED AFTER CACHED REGION/.test(editHuman.stdout),
    editHuman.stdout.split("\n").find((line) => line.startsWith("verdict:")),
  );
  check(
    "change inside the final message: the verdict does not say CLEAN",
    !/verdict: CLEAN/.test(editHuman.stdout),
    editHuman.stdout.split("\n").find((line) => line.startsWith("verdict:")),
  );
  const printedOffset = /first divergence: byte (\d+)/.exec(editHuman.stdout);
  const verdictLine = editHuman.stdout.split("\n").find((line) => line.startsWith("verdict:")) || "";
  check(
    "change inside the final message: the verdict names the divergence byte printed above it",
    printedOffset !== null && verdictLine.includes(`byte ${printedOffset[1]}`),
    `offset line ${printedOffset && printedOffset[1]} · verdict ${verdictLine}`,
  );
  const editJson = runJson(["check", editA, editB, "--provider", "openai"]);
  check(
    "change inside the final message: JSON carries clean true + changed_after_cached_region true",
    editJson.json !== null &&
      editJson.json.clean === true &&
      editJson.json.classification.changed_after_cached_region === true &&
      editJson.json.classification.in_cached_region === false &&
      editJson.json.classification.rule === null,
    JSON.stringify(editJson.json && { clean: editJson.json.clean, classification: editJson.json.classification }),
  );

  // The non-degenerate shape the card reports: a real chat, where the edited
  // message is the LAST of several. With a single message the final message is
  // also messages[0], so `messages.length - 1` is never exercised in its real
  // form and an off-by-one (or a `length === 1` guard) stays green. This block
  // is what makes the index arithmetic load-bearing.
  const chat = {
    model: "gpt-4o",
    messages: [
      { role: "user", content: "Name the capitals of Peru and Chile." },
      { role: "assistant", content: "Lima and Santiago." },
      { role: "user", content: "Which sits further south?" },
      { role: "assistant", content: "Santiago is about 2,200 km further south than Lima." },
    ],
  };
  const tailOnly = (messages) => ({ ...chat, messages });
  const [chatA, chatB] = writePair(
    "final_edit_multi",
    chat,
    tailOnly([
      ...chat.messages.slice(0, 3),
      { role: "assistant", content: "Santiago is about 2,050 km further south than Lima." },
    ]),
  );
  const chatHuman = run(["check", chatA, chatB, "--provider", "openai"]);
  const chatVerdict = chatHuman.stdout.split("\n").find((line) => line.startsWith("verdict:")) || "";
  const chatOffset = /first divergence: byte (\d+)/.exec(chatHuman.stdout);
  check(
    "final message of a 4-message chat: exit 0 — it is not a cache miss",
    chatHuman.code === 0,
    `exit ${chatHuman.code} · ${chatVerdict}`,
  );
  check(
    "final message of a 4-message chat: the verdict is CHANGED AFTER CACHED REGION, not CLEAN",
    /verdict: CHANGED AFTER CACHED REGION/.test(chatHuman.stdout) && !/verdict: CLEAN/.test(chatHuman.stdout),
    chatVerdict,
  );
  check(
    "final message of a 4-message chat: the verdict names the divergence byte printed above it",
    chatOffset !== null && chatVerdict.includes(`byte ${chatOffset[1]}`),
    `offset line ${chatOffset && chatOffset[1]} · verdict ${chatVerdict}`,
  );
  const chatJson = runJson(["check", chatA, chatB, "--provider", "openai"]);
  check(
    "final message of a 4-message chat: JSON carries clean true + changed_after_cached_region true",
    chatJson.json !== null &&
      chatJson.json.clean === true &&
      chatJson.json.classification.changed_after_cached_region === true &&
      chatJson.json.classification.in_cached_region === false &&
      chatJson.json.classification.rule === null,
    JSON.stringify(chatJson.json && { clean: chatJson.json.clean, classification: chatJson.json.classification }),
  );

  // Same 4-message shape, but the edit lands in message 1, above the final turn:
  // that IS cached-region rot. A classifier that names any post-prefix change as
  // "not a miss" would swallow it, so this control must stay red.
  const [rotA, rotB] = writePair(
    "mid_edit_multi",
    chat,
    tailOnly([
      chat.messages[0],
      { role: "assistant", content: "Lima, Santiago and Bogotá." },
      ...chat.messages.slice(2),
    ]),
  );
  const rotHuman = run(["check", rotA, rotB, "--provider", "openai"]);
  const rotJson = runJson(["check", rotA, rotB, "--provider", "openai"]);
  check(
    "cached-region rot in a 4-message chat stays a miss: exit 1, no CHANGED AFTER CACHED REGION",
    rotHuman.code === 1 &&
      !/verdict: CHANGED AFTER CACHED REGION/.test(rotHuman.stdout) &&
      rotJson.json !== null &&
      rotJson.json.classification.changed_after_cached_region === false,
    `exit ${rotHuman.code} · ${rotHuman.stdout.split("\n").find((line) => line.startsWith("verdict:"))}`,
  );

  const appended = {
    model: "gpt-4o",
    messages: [
      { role: "user", content: "first turn" },
      { role: "assistant", content: "ok" },
      { role: "user", content: finalA },
    ],
  };
  const [appendA, appendB] = writePair(
    "final_append",
    appended,
    {
      ...appended,
      messages: [
        ...appended.messages,
        { role: "assistant", content: "reply" },
        { role: "user", content: "a new question" },
      ],
    },
  );
  const appendHuman = run(["check", appendA, appendB, "--provider", "openai"]);
  const appendJson = runJson(["check", appendA, appendB, "--provider", "openai"]);
  check(
    "append-only growth stays CLEAN — the fix must not warn on a healthy chat",
    appendHuman.code === 0 &&
      /verdict: CLEAN — the cached prefix is intact/.test(appendHuman.stdout) &&
      appendJson.json !== null &&
      appendJson.json.classification.changed_after_cached_region === false,
    `exit ${appendHuman.code} · ${appendHuman.stdout.split("\n").find((line) => line.startsWith("verdict:"))}`,
  );

  // Edit the final message AND continue the conversation: the same in-place edit
  // with one appended turn after it. A classifier that requires EVERY change to be
  // inside the final message reads the append as disqualifying and collapses the
  // whole pair back to CLEAN, under a shared figure that says most of the prompt
  // matched — the card's symptom on a reachable shape (a question is retyped and
  // the chat moves on). The guard is `some`, not `every`.
  const continued = {
    model: "gpt-4o",
    messages: [
      { role: "user", content: "Draft the depot plan." },
      { role: "assistant", content: "Draft ready: review at 09:00." },
      { role: "user", content: "Move the review to 10:00." },
      { role: "assistant", content: "Moved to 10:00." },
      { role: "user", content: "Book the return leg before 18:00, and list the tram lines I need." },
    ],
  };
  const [mixedA, mixedB] = writePair(
    "final_edit_then_append",
    continued,
    {
      ...continued,
      messages: [
        ...continued.messages.slice(0, 4),
        { role: "user", content: "Book the return leg before 17:00, and list the bus lines I need." },
        { role: "assistant", content: "Noted." },
      ],
    },
  );
  const mixedHuman = run(["check", mixedA, mixedB, "--provider", "openai"]);
  const mixedVerdict = mixedHuman.stdout.split("\n").find((line) => line.startsWith("verdict:")) || "";
  const mixedOffset = /first divergence: byte (\d+)/.exec(mixedHuman.stdout);
  check(
    "edited final message + one appended turn: exit 0 — still not a cache miss",
    mixedHuman.code === 0,
    `exit ${mixedHuman.code} · ${mixedVerdict}`,
  );
  check(
    "edited final message + one appended turn: the verdict is CHANGED AFTER CACHED REGION, not CLEAN",
    /verdict: CHANGED AFTER CACHED REGION/.test(mixedHuman.stdout) && !/verdict: CLEAN/.test(mixedHuman.stdout),
    mixedVerdict,
  );
  check(
    "edited final message + one appended turn: the verdict names the divergence byte printed above it",
    mixedOffset !== null && mixedVerdict.includes(`byte ${mixedOffset[1]}`),
    `offset line ${mixedOffset && mixedOffset[1]} · verdict ${mixedVerdict}`,
  );
  const mixedJson = runJson(["check", mixedA, mixedB, "--provider", "openai"]);
  check(
    "edited final message + one appended turn: JSON carries clean true + changed_after_cached_region true",
    mixedJson.json !== null &&
      mixedJson.json.clean === true &&
      mixedJson.json.classification.changed_after_cached_region === true &&
      mixedJson.json.classification.in_cached_region === false &&
      mixedJson.json.classification.rule === null,
    JSON.stringify(mixedJson.json && { clean: mixedJson.json.clean, classification: mixedJson.json.classification }),
  );
}

// D5: one number, two objects — the report must name which object it counted.
const explicitRun = runJson(["check", path.join(hostile, "a.json"), path.join(hostile, "b.json")]);
check(
  "explicit breakpoint names its region basis (cached_blocks)",
  explicitRun.json !== null && explicitRun.json.requests.region_basis === "cached_blocks",
  JSON.stringify(explicitRun.json && explicitRun.json.requests),
);
check(
  "implicit prefix names its region basis (shared_prefix)",
  afterResult.json !== null && afterResult.json.requests.region_basis === "shared_prefix",
  JSON.stringify(afterResult.json && afterResult.json.requests),
);
check(
  "human output states which object the shared number counts",
  /region: (explicit breakpoint|implicit prefix)/.test(
    run(["check", path.join(hostile, "a.json"), path.join(hostile, "b.json")]).stdout,
  ),
);
// D5 rename: `cached_region_bytes` is the name; `shared_bytes` stays for one release as a documented
// alias, because v0.1.0 shipped that key meaning two different objects.
check(
  "cached_region_bytes is present and equal to the deprecated alias",
  afterResult.json !== null &&
    typeof afterResult.json.requests.cached_region_bytes === "number" &&
    afterResult.json.requests.cached_region_bytes === afterResult.json.requests.shared_bytes,
  JSON.stringify(afterResult.json && afterResult.json.requests),
);

// ------------------------------------------------------------ output contract
section("output");
const text = run(["check", path.join(hostile, "a.json"), path.join(hostile, "b.json")]);
check("human output names the first divergence byte", /first divergence: byte \d+/.test(text.stdout));
check("human output names the rule", /rule volatile-above-breakpoint/.test(text.stdout));
check("human output prints the pricing date", /Pricing: Dec 2026/.test(text.stdout));
check("human output states the token estimate is an estimate", /estimated/.test(text.stdout));

const rulesOut = run(["rules"]);
check(
  "rules command lists exactly RULE_IDS plus the fallback",
  (rulesOut.stdout.match(/^ {2}[a-z-]+$/gm) || []).length === RULE_IDS.length,
  `got ${(rulesOut.stdout.match(/^ {2}[a-z-]+$/gm) || []).length}, RULE_IDS has ${RULE_IDS.length}`,
);

// `--json` is documented as global, so `diff` must honour it (audit D2).
const diffText = run(["diff", path.join(hostile, "a.json"), path.join(hostile, "b.json")]);
check("diff without --json prints prose", /first divergence: byte \d+/.test(diffText.stdout));
const diffJson = run(["diff", path.join(hostile, "a.json"), path.join(hostile, "b.json"), "--json"]);
let diffParsed = null;
try {
  diffParsed = JSON.parse(diffJson.stdout);
} catch {
  diffParsed = null;
}
check("diff --json emits JSON", diffJson.code === 0 && diffParsed !== null, diffJson.stdout.slice(0, 80));
if (diffParsed) {
  check("diff --json carries the byte offset", typeof diffParsed.offset === "number");
  check("diff --json carries a change list", Array.isArray(diffParsed.changes) && diffParsed.changes.length > 0);
}

const version = run(["--version"]);
// Expected version comes from the manifest on disk, never from a literal and never from this binary:
// the comparison runs between two independent artifacts, so a bump that misses `src/cli.ts` fails here
// instead of both sides agreeing on a stale number.
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
check(`--version prints ${PKG_VERSION}`, version.stdout.trim() === PKG_VERSION, version.stdout.trim());

// F1: the `rules` banner was a hardcoded version literal in a second output surface, so it still said
// 0.1.0 after the bump while `--version`, the header and the JSON said 0.1.1. Assert the built
// surface, and assert it agrees with this same binary's `--version`, so the two can never drift apart
// while both being "correct".
const rulesBanner = run(["rules"]).stdout.split("\n")[0];
check(
  `rules banner prints ${PKG_VERSION}`,
  rulesBanner === `cacheproof ${PKG_VERSION} — rule ids` &&
    rulesBanner === `cacheproof ${version.stdout.trim()} — rule ids`,
  `banner: ${JSON.stringify(rulesBanner)}`,
);

const RULES_NUMERALS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

check(
  "help derives its rule count from RULE_IDS",
  run(["--help"]).stdout.includes(`list all ${RULE_IDS.length} rule ids`),
  `RULE_IDS.length=${RULE_IDS.length}`,
);
check(
  "rules listing matches RULE_IDS exactly",
  run(["rules"])
    .stdout.match(/^ {2}[a-z-]+$/gm)
    .map((line) => line.trim())
    .join(",") === RULE_IDS.join(","),
  `listed ${run(["rules"]).stdout.match(/^ {2}[a-z-]+$/gm).length}, RULE_IDS ${RULE_IDS.length}`,
);

// The numeral in prose is a second surface of the same fact (the F1/F3 class): a spelled count
// that disagrees with RULE_IDS.length must fail here rather than ship. Both surfaces that carry
// prose — --help and README.md — are graded against the array itself.
const proseSurfaces = [
  { name: "--help", text: run(["--help"]).stdout },
  { name: "README.md", text: fs.readFileSync(path.join(ROOT, "README.md"), "utf8") },
];
for (const surface of proseSurfaces) {
  const claims = surface.text.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:rule ids|rules)\b/gi) || [];
  for (const claim of claims) {
    const word = claim.match(/^[a-z]+/i)[0].toLowerCase();
    check(
      `${surface.name} rule-count word "${word}" equals RULE_IDS.length (${RULE_IDS.length})`,
      RULES_NUMERALS[word] === RULE_IDS.length,
      `claimed ${RULES_NUMERALS[word]}, actual ${RULE_IDS.length}`,
    );
  }
}
check(
  "README.md states the real rule count at least once",
  proseSurfaces[1].text.search(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:rule ids|rules)\b/i) >= 0,
);

// --------------------------------------------- D1: fail-closed option keys (COO ruling 2026-11-04)
// An option key that is not a documented flag used to be swallowed: `--rate` (a typo for --rates)
// priced with the built-in table and `--jsn` printed prose at a JSON consumer, both with exit 0/1 and
// no diagnostic. The contract now is stderr + exit 2, and the typo must not produce any output the
// caller could mistake for a result.
section("option keys");
const OPTION_FIXTURE = path.join(FIXTURES, "r1-volatile-above-breakpoint__hostile");
const OPTION_ARGS = ["check", path.join(OPTION_FIXTURE, "a.json"), path.join(OPTION_FIXTURE, "b.json")];

for (const flag of ["--rate", "--jsn", "--frobnicate", "--max-miss-mutiple", "-j", "-rate"]) {
  const result = run([...OPTION_ARGS, flag, "1"]);
  check(`${flag}: unknown option exits 2`, result.code === 2, `got ${result.code} ${result.stderr.trim()}`);
  check(
    `${flag}: stderr names the unknown option`,
    result.stderr.trim() === `cacheproof: unknown option "${flag}"`,
    JSON.stringify(result.stderr.trim()),
  );
  check(`${flag}: nothing is printed on stdout`, result.stdout === "", JSON.stringify(result.stdout.slice(0, 120)));
}

// The specific financial regression: a typo'd --rates must not fall through to the built-in table.
const rateTypo = run([...OPTION_ARGS, "--rate", path.join(ROOT, "rates", "rates.json")]);
check(
  "--rate cannot price with the built-in table",
  !/cost per request|miss .* USD/.test(rateTypo.stdout),
  JSON.stringify(rateTypo.stdout.slice(0, 160)),
);
// ...and the correctly spelled flag still binds the value, so the refusal above is about the key
// spelling, not about --rates being rejected.
const rateTyped = run([...OPTION_ARGS, "--rates", path.join(ROOT, "rates", "rates.json")]);
check(
  "--rates still loads an explicit table",
  rateTyped.code === 1 && /cost per request/.test(rateTyped.stdout),
  `exit ${rateTyped.code} ${rateTyped.stderr.trim()}`,
);

// Every documented key must still be accepted: a validation rule that rejects a valid flag is a
// worse defect than the one it fixes, so the accepted set is asserted one key at a time.
const acceptedFlags = [
  { args: ["--json"], exits: [1] },
  { args: ["--json=true"], exits: [1] },
  { args: ["--max-miss-multiple", "5"], exits: [0] },
  { args: ["--calls", "10"], exits: [1] },
  { args: ["--provider", "openai"], exits: [0, 1] },
  { args: ["--model", "claude-3-5-sonnet"], exits: [0, 1] },
  { args: ["--rates", path.join(ROOT, "rates", "rates.json")], exits: [0, 1] },
];
for (const { args, exits } of acceptedFlags) {
  const result = run([...OPTION_ARGS, ...args]);
  check(
    `accepted key ${args.join(" ")} is not refused`,
    exits.includes(result.code) && result.stderr.trim() === "",
    `exit ${result.code} ${result.stderr.trim()}`,
  );
}
const helpResult = run(["--help"]);
check("accepted key --help exits 0", helpResult.code === 0 && /Options/.test(helpResult.stdout), `exit ${helpResult.code}`);
const versionResult = run(["--version"]);
check("accepted key --version exits 0", versionResult.code === 0 && /^\d+\.\d+\.\d+$/.test(versionResult.stdout.trim()), versionResult.stdout.trim());
const priceResult = run(["price", "--tokens-prefix", "640", "--tokens-total", "695"]);
check(
  "accepted keys --tokens-prefix/--tokens-total still price",
  priceResult.code === 0 && /miss/.test(priceResult.stdout),
  `exit ${priceResult.code} ${priceResult.stderr.trim()}`,
);

// The contract is prose on two surfaces as well as code: a reader who never sees stderr still has to
// know a typo is fatal. Both surfaces are graded, so "documented fail-closed" cannot drift from
// "actually fails closed" (the F1/F3 class that already bit this repo).
const proseUnknown = [
  { name: "--help", text: helpResult.stdout },
  { name: "README.md", text: fs.readFileSync(path.join(ROOT, "README.md"), "utf8") },
];
for (const surface of proseUnknown) {
  check(
    `${surface.name} documents the fail-closed unknown-option contract`,
    /unknown option/.test(surface.text),
    "no mention of \"unknown option\"",
  );
}

// ------------------------------------------------ D2: the README's own commands must run (F6 class)
// The headline example pointed at `requests/008.json`, which does not exist in the repository — a
// front-page command that fails with ENOENT the first time a visitor runs it. Every repo-relative
// path the README names is now asserted to exist, and the headline command is executed.
section("readme commands");
const README_TEXT = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
// Only paths the README presents as THIS repository's content are asserted. `a.json`, `run.jsonl`
// and `captured/prev.json` are the reader's own files in the reader's own repo — asserting them
// would fail on a correct document, which is the eager-gate failure mode.
const REPO_ROOTS = ["samples/", "rates/", "test/", "docs/", "dist/", "src/", "scripts/"];
const readmePaths = new Set(
  (README_TEXT.match(/[A-Za-z0-9_][A-Za-z0-9_./-]*\.(?:json|jsonl)\b/g) || []).filter((token) =>
    REPO_ROOTS.some((root) => token.startsWith(root)),
  ),
);
check("README names at least two repository paths", readmePaths.size >= 2, `${readmePaths.size}`);
for (const rel of readmePaths) {
  check(`README path exists: ${rel}`, fs.existsSync(path.join(ROOT, rel)), "missing on disk");
}
const headline = README_TEXT.match(/^\$ cacheproof (\S+) (\S+) (\S+) (\S+)[^\n]*$/m);
check("README has a headline command", headline !== null, "no `$ cacheproof …` line");
if (headline) {
  const [, command, first, second, calls] = headline;
  const result = run([command, first, second, calls, "18420"]);
  check(
    `README headline runs: ${command} ${first} ${second}`,
    result.code === 1 && /BROKEN PREFIX/.test(result.stdout),
    `exit ${result.code} ${result.stderr.trim()}`,
  );
}

// ------------------------------------------------------------ gateway v0.2
section("the extrapolated figure names its scope");

{
  // --calls used to print "at N calls: …", which reads as a bill while pricing
  // prefill only — output is never computed, and output is usually the larger
  // half. The noun has to carry the boundary, and the JSON has to be unable to
  // inherit the old ambiguity.
  const FIX = path.join(ROOT, "test", "baseline-fixtures");
  const human = run(["check", path.join(FIX, "a.json"), path.join(FIX, "b.json"), "--calls", "1000"]);

  check("the figure is named prefill", /prefill cost at 1000 calls/.test(human.stdout),
    human.stdout.split("\n").find((l) => l.includes("calls")));
  check("and never the bare noun it replaced", !/^\s+at 1000 calls:/m.test(human.stdout),
    human.stdout.split("\n").find((l) => /^\s+at 1000 calls:/.test(l)) || "none");
  check("the omission is stated, not implied", /output tokens are not included/.test(human.stdout),
    human.stdout.split("\n").find((l) => l.includes("output tokens")) || "no line");
  check("and the reason is given", /assumption we did not measure/.test(human.stdout), "no reason");
  check("--calls 1 prints no extrapolation at all", !/prefill cost at 1 calls/.test(
    run(["check", path.join(FIX, "a.json"), path.join(FIX, "b.json")]).stdout), "printed for one call");

  const asJson = run(["check", path.join(FIX, "a.json"), path.join(FIX, "b.json"), "--calls", "1000", "--json"]);
  let doc = null;
  try { doc = JSON.parse(asJson.stdout); } catch { doc = null; }
  check("--json carries a prefill object", doc && doc.prefill && typeof doc.prefill === "object",
    doc && doc.prefill ? "present" : "absent");
  check("it says output is not included", doc && doc.prefill.includes_output_tokens === false,
    doc && doc.prefill ? String(doc.prefill.includes_output_tokens) : "absent");
  check("its costs are numbers", doc && typeof doc.prefill.hit_cost_usd === "number"
    && typeof doc.prefill.miss_cost_usd === "number", doc && doc.prefill ? "checked" : "absent");
  check("hit cost per 1000 calls matches the human figure",
    doc && Math.abs(doc.prefill.hit_cost_usd - doc.price.hit_cost_usd * 1000) < 5e-7,
    doc ? `${doc.prefill.hit_cost_usd} vs ${(doc.price.hit_cost_usd * 1000).toFixed(6)}` : "absent");
  check("the raw --calls input is still reported", doc && doc.calls === 1000,
    doc ? String(doc.calls) : "absent");

  // --calls is documented on BOTH commands, so both must print something. A
  // documented flag that produces no output is the same defect as a gate that
  // cannot gate: the tool looks like it honoured the request.
  const priceArgs = ["price", "--tokens-prefix", "2000", "--tokens-total", "2437",
    "--provider", "deepseek", "--model", "deepseek-flash"];

  const pricePlain = run(priceArgs);
  const priceCalled = run([...priceArgs, "--calls", "100"]);
  check("price --calls changes the output at all", priceCalled.stdout !== pricePlain.stdout,
    "identical output with and without the flag");
  check("price --calls prints the scoped noun", /prefill cost at 100 calls/.test(priceCalled.stdout),
    priceCalled.stdout.split("\n").filter((l) => l.includes("calls")).join(" | ") || "no line");
  check("price --calls states the omission", /output tokens are not included/.test(priceCalled.stdout),
    "no omission line");
  check("price without --calls prints no extrapolation", !/prefill cost at/.test(pricePlain.stdout),
    pricePlain.stdout.split("\n").find((l) => l.includes("prefill")) || "none");

  // A one-line table omission — `--calls` dropped from price's COMMAND_FLAGS row — leaves this child
  // exiting 2 with EMPTY stdout, because the command now refuses a flag it no longer declares.
  // Unguarded, `JSON.parse` threw and the WHOLE suite died with
  // `SyntaxError: Unexpected end of JSON input`: exit 1, zero FAIL lines, no "N checks" total. Red,
  // but the operator got a stack trace instead of the pin that failed. So the parse is guarded and
  // the failure is a named check carrying what the child actually said; the pins below read
  // `priceJson` defensively so a missing document fails them by name instead of throwing.
  const priceJsonRun = run([...priceArgs, "--calls", "100", "--json"]);
  let priceJson = null;
  try { priceJson = JSON.parse(priceJsonRun.stdout); } catch { priceJson = null; }
  check("price --calls --json prints a JSON document", priceJson !== null,
    `exit ${priceJsonRun.code} · stdout ${excerpt(priceJsonRun.stdout)} · stderr ${excerpt(priceJsonRun.stderr)}`);
  check("price --json carries the prefill block",
    Boolean(priceJson && priceJson.prefill) && priceJson.prefill.calls === 100,
    priceJson && priceJson.prefill ? String(priceJson.prefill.calls) : "no document");
  check("price --json says output is not included",
    Boolean(priceJson && priceJson.prefill) && priceJson.prefill.includes_output_tokens === false,
    priceJson && priceJson.prefill ? String(priceJson.prefill.includes_output_tokens) : "no document");
  check("price and check agree on the scoped vocabulary",
    Boolean(priceJson && priceJson.prefill) && Object.keys(priceJson.prefill).sort().join(",") ===
      ["calls", "hit_cost_usd", "includes_output_tokens", "miss_cost_usd", "scope"].sort().join(","),
    priceJson && priceJson.prefill ? Object.keys(priceJson.prefill).join(",") : "no document");
  check("price --json arithmetic ties the block to the per-call cost",
    Boolean(priceJson && priceJson.prefill && Number.isFinite(priceJson.hitCost)) &&
      Math.abs(priceJson.prefill.hit_cost_usd - priceJson.hitCost * 100) < 1e-9,
    priceJson && priceJson.prefill ? `${priceJson.prefill.hit_cost_usd} vs ${priceJson.hitCost * 100}` : "no document");
}

section("check --calls prices the output leg the capture reported");

{
  // The gap this closes: `check --calls N` printed a prefill figure while
  // `usage --price --calls N` printed a whole-call bill — one flag name, two
  // different numbers. When the captures carry their own completion counts, the
  // bill is measurable, so it is printed BESIDE the prefill figure (never instead
  // of it) and the one line of prose says how the two relate.
  const RATES = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));
  const outputRate = RATES.providers.deepseek.models["deepseek-flash"].output_per_mtok;
  const BILL = path.join(ROOT, "test", "bill-fixtures");
  const fixtureOutput = JSON.parse(fs.readFileSync(path.join(BILL, "b.json"), "utf8")).usage.completion_tokens;
  const billArgs = ["check", path.join(BILL, "a.json"), path.join(BILL, "b.json"),
    "--provider", "deepseek", "--model", "deepseek-flash"];

  const human = run([...billArgs, "--calls", "1000"]);
  check("the bill line is printed", /bill at 1000 calls/.test(human.stdout),
    human.stdout.split("\n").find((l) => l.includes("bill at")) || "no line");
  check("the prefill line is never replaced by it", /prefill cost at 1000 calls/.test(human.stdout),
    human.stdout.split("\n").find((l) => l.includes("prefill")) || "no line");
  check("one line says how the two figures relate",
    /the prefill figure above is the cached-prefix number this pair exists to produce/.test(human.stdout),
    human.stdout.split("\n").find((l) => l.includes("prefill figure above")) || "no line");
  check("the bill names the count and the rate it used, with the path it read",
    new RegExp(`${fixtureOutput} captured completion tok/call at ${outputRate} USD/Mtok \\(output_per_mtok, read from usage\\.completion_tokens\\)`).test(human.stdout),
    human.stdout.split("\n").find((l) => l.includes("captured completion tok")) || "no line");
  check("the omission line is not printed beside a bill",
    !/output tokens are not included/.test(human.stdout), "omission printed anyway");
  check("--calls 1 prints neither figure", !/bill at 1 calls|prefill cost at 1 calls/.test(run(billArgs).stdout),
    "printed for one call");

  const asJson = run([...billArgs, "--calls", "1000", "--json"]);
  let doc = null;
  try { doc = JSON.parse(asJson.stdout); } catch { doc = null; }
  check("--json carries a bill block", doc && doc.bill && typeof doc.bill === "object",
    doc && doc.bill ? String(doc.bill) : "absent");
  check("the bill says output IS included", doc && doc.bill && doc.bill.includes_output_tokens === true,
    doc && doc.bill ? String(doc.bill.includes_output_tokens) : "absent");
  check("the prefill block keeps its exact shape and still says output is not included",
    doc && doc.prefill && doc.prefill.includes_output_tokens === false &&
      Object.keys(doc.prefill).sort().join(",") ===
        ["calls", "hit_cost_usd", "includes_output_tokens", "miss_cost_usd", "scope"].sort().join(","),
    doc && doc.prefill ? Object.keys(doc.prefill).join(",") : "absent");
  // Recomputed from the JSON, not matched as a string: this is the arithmetic.
  const expectedHit = doc ? (doc.price.hit_cost_usd + (fixtureOutput * outputRate) / 1e6) * 1000 : NaN;
  const expectedMiss = doc ? (doc.price.miss_cost_usd + (fixtureOutput * outputRate) / 1e6) * 1000 : NaN;
  check("bill hit arm = (prefill hit + captured output at the row's output rate) x calls",
    Boolean(doc && doc.bill) && Math.abs(doc.bill.hit_cost_usd - expectedHit) < 1e-9,
    doc && doc.bill ? `${doc.bill.hit_cost_usd} vs ${expectedHit}` : "no bill block");
  check("bill miss arm = (prefill miss + captured output at the row's output rate) x calls",
    Boolean(doc && doc.bill) && Math.abs(doc.bill.miss_cost_usd - expectedMiss) < 1e-9,
    doc && doc.bill ? `${doc.bill.miss_cost_usd} vs ${expectedMiss}` : "no bill block");
  check("the bill reports the captured count and where it came from",
    Boolean(doc && doc.bill) && doc.bill.output_tokens_per_call === fixtureOutput && doc.bill.output_tokens_path === "usage.completion_tokens",
    doc && doc.bill ? `${doc.bill.output_tokens_per_call} from ${doc.bill.output_tokens_path}` : "no bill block");

  // Negative control: a pair with no captured completion prints NO bill, names the
  // missing evidence, and keeps the omission line it had before this change.
  const noUsage = run(["check", path.join(ROOT, "test", "baseline-fixtures", "a.json"),
    path.join(ROOT, "test", "baseline-fixtures", "b.json"), "--model", "claude-sonnet-5-5", "--calls", "1000"]);
  // Guarded, for the reason stated once beside `price --calls --json` above: this child's flags
  // come from `check`'s COMMAND_FLAGS row, so a one-line omission there leaves it exiting 2 with
  // EMPTY stdout, and a bare parse would kill the whole run with `SyntaxError: Unexpected end of
  // JSON input` (exit 1, zero FAIL lines, no "N checks" total) instead of failing this pin.
  const noUsageRun = run(["check", path.join(ROOT, "test", "baseline-fixtures", "a.json"),
    path.join(ROOT, "test", "baseline-fixtures", "b.json"), "--model", "claude-sonnet-5-5", "--calls", "1000", "--json"]);
  let noUsageJson = null;
  try { noUsageJson = JSON.parse(noUsageRun.stdout); } catch { noUsageJson = null; }
  check("no captured completion: check --calls --json prints a JSON document", noUsageJson !== null,
    `exit ${noUsageRun.code} · stdout ${excerpt(noUsageRun.stdout)} · stderr ${excerpt(noUsageRun.stderr)}`);
  check("no captured completion: no bill line", !/bill at 1000 calls/.test(noUsage.stdout), "a bill was printed");
  check("no captured completion: the JSON bill is null, not zero",
    Boolean(noUsageJson) && noUsageJson.bill === null,
    noUsageJson ? (noUsageJson.bill === undefined ? "absent" : String(noUsageJson.bill)) : "no document");
  check("no captured completion: the reason is named in one line",
    /no bill: neither capture carries a usage completion count \(usage\.completion_tokens\), and output tokens are not estimated from bytes/.test(noUsage.stdout),
    noUsage.stdout.split("\n").find((l) => l.includes("no bill")) || "no line");
  check("no captured completion: the omission line still prints",
    /output tokens are not included/.test(noUsage.stdout), "omission line gone");

  // A rate row with no output column cannot price the leg: named, never zero.
  const noRate = run(["check", path.join(BILL, "no-rate-a.json"), path.join(BILL, "no-rate-b.json"),
    "--model", "claude-sonnet-5-5", "--calls", "1000"]);
  check("a row with no output column prints no bill", !/bill at 1000 calls/.test(noRate.stdout), "a bill was printed");
  check("and names the missing field with the count it could not price",
    new RegExp(`no bill: rate row anthropic/claude-sonnet-5-5 declares no output_per_mtok, so the ${fixtureOutput} reported completion tok/call have no rate to bill at`).test(noRate.stdout),
    noRate.stdout.split("\n").find((l) => l.includes("no bill")) || "no line");

  // Reconcile with `usage --price --calls` on cap-3 shaped data (same numbers, no
  // `created`: a request-shaped capture has no response timestamp, so both
  // commands price at the peak columns and the output leg must be the SAME money).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-bill-"));
  try {
    const cap3 = JSON.parse(fs.readFileSync(path.join(ROOT, "test", "provider-usage", "cap-3.json"), "utf8"));
    delete cap3.created;
    delete cap3.usage.completion_tokens_details;
    const capturePath = path.join(tmp, "capture.json");
    fs.writeFileSync(capturePath, JSON.stringify(cap3));
    const usageRun = run(["usage", capturePath, "--price", "--provider", "deepseek",
      "--model", "deepseek-flash", "--calls", "10", "--json"]);
    let usageDoc = null;
    try { usageDoc = JSON.parse(usageRun.stdout); } catch { usageDoc = null; }
    check("usage --price --calls --json prints a JSON document (cap-3 capture)", usageDoc !== null,
      `exit ${usageRun.code} · stdout ${excerpt(usageRun.stdout)} · stderr ${excerpt(usageRun.stderr)}`);
    const request = {
      model: "deepseek-v4.1-flash",
      system: "You are a careful assistant. Reply OK.",
      messages: [{ role: "user", content: "reply OK" }],
      usage: {
        prompt_tokens: cap3.usage.prompt_tokens,
        completion_tokens: cap3.usage.completion_tokens,
        total_tokens: cap3.usage.total_tokens,
        prompt_tokens_details: { cached_tokens: cap3.usage.prompt_tokens_details.cached_tokens },
      },
    };
    fs.writeFileSync(path.join(tmp, "a.json"), JSON.stringify(request));
    fs.writeFileSync(path.join(tmp, "b.json"), JSON.stringify(request));
    const checkRun = run(["check", path.join(tmp, "a.json"), path.join(tmp, "b.json"),
      "--provider", "deepseek", "--model", "deepseek-flash", "--calls", "10", "--json"]);
    let checkDoc = null;
    try { checkDoc = JSON.parse(checkRun.stdout); } catch { checkDoc = null; }
    check("check --calls --json prints a JSON document (cap-3 capture)", checkDoc !== null,
      `exit ${checkRun.code} · stdout ${excerpt(checkRun.stdout)} · stderr ${excerpt(checkRun.stderr)}`);
    const checkBill = checkDoc && checkDoc.bill ? checkDoc.bill : null;
    const usageOutput = usageDoc && usageDoc.pricing && usageDoc.pricing.classes && usageDoc.pricing.classes.output
      ? usageDoc.pricing.classes.output.cost : NaN;
    const checkOutputPerCall = checkBill && checkDoc.prefill ? (checkBill.hit_cost_usd - checkDoc.prefill.hit_cost_usd) / checkBill.calls : NaN;
    check("the check-derived bill and usage --price agree on the output component",
      Number.isFinite(checkOutputPerCall) && Number.isFinite(usageOutput) &&
        Math.abs(checkOutputPerCall - usageOutput) < 1e-12,
      `check ${checkOutputPerCall} vs usage ${Number.isFinite(usageOutput) ? usageOutput : "no document"}`);
    const usageRate = usageDoc && usageDoc.pricing && usageDoc.pricing.rates_used && usageDoc.pricing.rates_used.output
      ? usageDoc.pricing.rates_used.output : null;
    check("both read the same output rate field",
      Boolean(checkBill && usageRate) && checkBill.output_rate_field === usageRate.field &&
        checkBill.output_rate_per_mtok === usageRate.per_mtok,
      checkBill && usageRate
        ? `check ${checkBill.output_rate_field} ${checkBill.output_rate_per_mtok} vs usage ${usageRate.field} ${usageRate.per_mtok}`
        : "no document");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

section("the rate basis is decided once per run, from request B's created");

{
  // The defect this section exists for: `check` priced EVERY leg from the peak
  // columns (computePrice read input/cache_read/cache_write and nothing else), while
  // `usage --price` read the capture's `created` and switched the whole bill to the
  // `offpeak_*` columns. One captured exchange was 2x cheaper in one command than the
  // other, and the `bill at N calls` line made the two numbers sit side by side.
  //
  // The fix decides the basis ONCE (request B's `created`), hands it to every leg —
  // prefill, write, and the bill's output leg — prints it in `usage`'s own words, and
  // refuses a row that would bill a write at peak under an off-peak figure.
  const fs = require("fs");
  const os = require("os");
  const BILL = path.join(ROOT, "test", "bill-fixtures");
  const RATES = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));
  const row = RATES.providers.deepseek.models["deepseek-flash"];
  const OFF_A = path.join(BILL, "offpeak-a.json");
  const OFF_B = path.join(BILL, "offpeak-b.json");
  const controlA = path.join(BILL, "a.json");
  const controlB = path.join(BILL, "b.json");
  const created = JSON.parse(fs.readFileSync(OFF_B, "utf8")).created;
  const pairArgs = (a, b) => ["check", a, b, "--provider", "deepseek", "--model", "deepseek-flash", "--calls", "1000"];

  const offDoc = runJson(pairArgs(OFF_A, OFF_B)).json;
  const offHuman = run(pairArgs(OFF_A, OFF_B)).stdout;
  // The CONTROL: the same bytes with no `created`. Same token counts, so every figure
  // there is this section's peak reference — and it is the shape every existing
  // transcript has, which is why those transcripts did not move.
  const controlDoc = runJson(pairArgs(controlA, controlB)).json;
  const controlHuman = run(pairArgs(controlA, controlB)).stdout;

  check("a capture created outside the peak window prices off-peak",
    Boolean(offDoc && offDoc.basis) && offDoc.basis.basis === "off-peak",
    offDoc && offDoc.basis ? offDoc.basis.basis : "no basis block");
  check("the basis names the timestamp and where it was read",
    Boolean(offDoc && offDoc.basis) &&
      offDoc.basis.from_created === created &&
      /outside 01:00-04:00 \/ 06:00-10:00 UTC Mon-Fri/.test(offDoc.basis.reason),
    offDoc && offDoc.basis ? JSON.stringify(offDoc.basis) : "no basis block");
  check("the human report prints the basis in usage's own words",
    new RegExp(`^basis  off-peak: created ${created} = .* outside 01:00-04:00 / 06:00-10:00 UTC Mon-Fri$`, "m").test(offHuman),
    offHuman.split("\n").find((line) => line.startsWith("basis")) || "no basis line");

  // The arithmetic, not the label: each prefill leg must be that leg's off-peak
  // column, which on this row is exactly half the peak figure for the same bytes.
  const offPrefix = offDoc && offDoc.price ? offDoc.price.prefix_tokens : NaN;
  const offTail = offDoc && offDoc.price ? offDoc.price.tail_tokens : NaN;
  const expectedHit = (offPrefix * row.offpeak_cache_read_per_mtok + offTail * row.offpeak_input_per_mtok) / 1e6;
  const expectedMiss = (offDoc && offDoc.price ? offDoc.price.total_tokens : NaN) * row.offpeak_input_per_mtok / 1e6;
  check("the hit leg is billed at offpeak_cache_read_per_mtok (and the tail at offpeak_input)",
    Boolean(offDoc && offDoc.price && offDoc.price.hit_cost_usd !== undefined) &&
      Math.abs(offDoc.price.hit_cost_usd - expectedHit) < 1e-15,
    offDoc && offDoc.price ? `${offDoc.price.hit_cost_usd} vs ${expectedHit}` : "no price block");
  check("the miss leg is billed at offpeak_input_per_mtok",
    Boolean(offDoc && offDoc.price) && Math.abs(offDoc.price.miss_cost_usd - expectedMiss) < 1e-15,
    offDoc && offDoc.price ? `${offDoc.price.miss_cost_usd} vs ${expectedMiss}` : "no price block");
  check("every prefill figure is exactly half the no-created control's",
    Boolean(offDoc && offDoc.price && controlDoc && controlDoc.price) &&
      Math.abs(offDoc.price.hit_cost_usd - controlDoc.price.hit_cost_usd / 2) < 1e-12 &&
      Math.abs(offDoc.price.miss_cost_usd - controlDoc.price.miss_cost_usd / 2) < 1e-12,
    offDoc && offDoc.price && controlDoc && controlDoc.price
      ? `off-peak ${offDoc.price.hit_cost_usd}/${offDoc.price.miss_cost_usd} vs control ${controlDoc.price.hit_cost_usd}/${controlDoc.price.miss_cost_usd}`
      : "missing price block");

  // The bill must not carry a second basis: its output leg is picked from the same
  // decision as the legs above it.
  const offBill = offDoc && offDoc.bill ? offDoc.bill : null;
  const capturedOutput = JSON.parse(fs.readFileSync(OFF_B, "utf8")).usage.completion_tokens;
  check("the bill's output leg is priced on the same basis as the prefill legs",
    Boolean(offBill) && offBill.basis === "off-peak" &&
      offBill.output_rate_field === "offpeak_output_per_mtok" &&
      offBill.output_rate_per_mtok === row.offpeak_output_per_mtok,
    offBill ? `${offBill.basis} ${offBill.output_rate_field} ${offBill.output_rate_per_mtok}` : "no bill block");
  check("the bill adds exactly the off-peak output cost (no peak column inside the figure)",
    Boolean(offBill) && Boolean(offDoc && offDoc.prefill) &&
      Math.abs((offBill.hit_cost_usd - offDoc.prefill.hit_cost_usd) / offBill.calls -
        (capturedOutput * row.offpeak_output_per_mtok) / 1e6) < 1e-15,
    offBill && offDoc && offDoc.prefill
      ? String((offBill.hit_cost_usd - offDoc.prefill.hit_cost_usd) / offBill.calls)
      : "no bill block");

  // Reconcile against the command that already made this decision: the same capture,
  // priced by `usage --price`, must agree on the output component AND on the field.
  const usageRun = run(["usage", OFF_B, "--price", "--provider", "deepseek",
    "--model", "deepseek-flash", "--calls", "10", "--json"]);
  let usageDoc = null;
  try { usageDoc = JSON.parse(usageRun.stdout); } catch { usageDoc = null; }
  check("usage --price --calls --json prints a JSON document (off-peak capture)", usageDoc !== null,
    `exit ${usageRun.code} · stdout ${excerpt(usageRun.stdout)} · stderr ${excerpt(usageRun.stderr)}`);
  const checkDoc = runJson(["check", OFF_A, OFF_B, "--provider", "deepseek",
    "--model", "deepseek-flash", "--calls", "10"]).json;
  const checkPerCall = checkDoc && checkDoc.bill && checkDoc.prefill
    ? (checkDoc.bill.hit_cost_usd - checkDoc.prefill.hit_cost_usd) / checkDoc.bill.calls
    : NaN;
  const usageOutput = usageDoc && usageDoc.pricing && usageDoc.pricing.classes && usageDoc.pricing.classes.output
    ? usageDoc.pricing.classes.output.cost : NaN;
  const usageRate = usageDoc && usageDoc.pricing && usageDoc.pricing.rates_used && usageDoc.pricing.rates_used.output
    ? usageDoc.pricing.rates_used.output : null;
  check("usage --price and check agree on the output component of one off-peak capture",
    Number.isFinite(checkPerCall) && Number.isFinite(usageOutput) && Math.abs(checkPerCall - usageOutput) < 1e-12,
    `check ${checkPerCall} vs usage ${Number.isFinite(usageOutput) ? usageOutput : "no document"}`);
  check("and read the number off the same column",
    Boolean(checkDoc && checkDoc.bill && usageRate) &&
      checkDoc.bill.output_rate_field === usageRate.field &&
      checkDoc.bill.output_rate_per_mtok === usageRate.per_mtok,
    checkDoc && checkDoc.bill && usageRate
      ? `check ${checkDoc.bill.output_rate_field} ${checkDoc.bill.output_rate_per_mtok} vs usage ${usageRate.field} ${usageRate.per_mtok}`
      : "no document");
  check("and on the basis itself",
    Boolean(checkDoc && checkDoc.basis && usageDoc && usageDoc.pricing) && usageDoc.pricing.basis === "off-peak" &&
      checkDoc.basis.basis === "off-peak",
    checkDoc && checkDoc.basis && usageDoc && usageDoc.pricing
      ? `check ${checkDoc.basis.basis} vs usage ${usageDoc.pricing.basis}`
      : "no document");

  // Third branch: a timestamp INSIDE the peak window keeps the peak columns and says
  // which window it fell in — "peak" because of the clock, not because nothing was read.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-basis-"));
  try {
    const peakStamp = 1796351400; // Fri 2026-12-04 02:30:00 UTC
    for (const [src, name] of [[OFF_A, "peak-a.json"], [OFF_B, "peak-b.json"]]) {
      const doc = JSON.parse(fs.readFileSync(src, "utf8"));
      doc.created = peakStamp;
      fs.writeFileSync(path.join(tmp, name), JSON.stringify(doc));
    }
    const peakArgs = pairArgs(path.join(tmp, "peak-a.json"), path.join(tmp, "peak-b.json"));
    const peakDoc = runJson(peakArgs).json;
    const peakHuman = run(peakArgs).stdout;
    check("a timestamp inside the peak window keeps the peak columns",
      Boolean(peakDoc && peakDoc.basis) && peakDoc.basis.basis === "peak" &&
        new RegExp(`created ${peakStamp} = .* inside 01:00-04:00 / 06:00-10:00`).test(peakDoc.basis.reason),
      peakDoc && peakDoc.basis ? JSON.stringify(peakDoc.basis) : "no basis block");
    check("and its figures are the no-created control's, to the cent",
      Boolean(peakDoc && peakDoc.price && controlDoc && controlDoc.price) &&
        Math.abs(peakDoc.price.hit_cost_usd - controlDoc.price.hit_cost_usd) < 1e-15 &&
        Math.abs(peakDoc.price.miss_cost_usd - controlDoc.price.miss_cost_usd) < 1e-15,
      peakDoc && peakDoc.price && controlDoc && controlDoc.price
        ? `${peakDoc.price.hit_cost_usd} vs ${controlDoc.price.hit_cost_usd}`
        : "missing price block");
    check("the human line names the window it fell inside",
      /^basis  peak: created .* inside 01:00-04:00 \/ 06:00-10:00 UTC Mon-Fri/m.test(peakHuman),
      peakHuman.split("\n").find((line) => line.startsWith("basis")) || "no basis line");

    // With no timestamp the line still appears on a row that CAN price both bases:
    // silence there would read as "the basis was not considered".
    check("with no timestamp the report says so instead of staying silent",
      /^basis  peak \(no created timestamp in the payload\)$/m.test(controlHuman),
      controlHuman.split("\n").find((line) => line.startsWith("basis")) || "no basis line");

    // The control the README needs: an anthropic row publishes no off-peak columns, so
    // there was no choice to announce and no transcript gained a line.
    const anthArgs = ["check", path.join(ROOT, "test", "baseline-fixtures", "a.json"),
      path.join(ROOT, "test", "baseline-fixtures", "b.json"), "--model", "claude-sonnet-5-5"];
    const anthHuman = run(anthArgs).stdout;
    const anthDoc = runJson(anthArgs).json;
    check("a peak-only row adds no basis line to the report",
      !/^basis  /m.test(anthHuman),
      anthHuman.split("\n").find((line) => line.startsWith("basis")) || "no basis line (expected)");
    check("but --json still states the basis and its reason",
      Boolean(anthDoc && anthDoc.basis) && anthDoc.basis.basis === "peak" &&
        anthDoc.basis.from_created === null && /no created timestamp/.test(anthDoc.basis.reason),
      anthDoc && anthDoc.basis ? JSON.stringify(anthDoc.basis) : "no basis block");

    // One run, one basis: a row that could only honour off-peak for some legs must be
    // refused, never half-billed. cache_mode is what decides whether a write leg exists.
    const mixed = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));
    mixed.providers.deepseek.cache_mode = "explicit";
    const mixedPath = path.join(tmp, "mixed-rates.json");
    fs.writeFileSync(mixedPath, JSON.stringify(mixed));
    const mixedRun = run(["check", OFF_A, OFF_B, "--provider", "deepseek", "--model", "deepseek-flash",
      "--rates", mixedPath]);
    check("a row that would bill a write at peak inside an off-peak figure is refused",
      mixedRun.code === 2 && /no off-peak column/.test(mixedRun.stderr) && /one number on two bases/.test(mixedRun.stderr),
      `exit ${mixedRun.code}: ${mixedRun.stderr.trim().slice(0, 160)}`);
    check("and the refusal prints no report on stdout", mixedRun.stdout === "", mixedRun.stdout.slice(0, 120));

    // `created` decides money, so a value that is not a timestamp is named, not parsed.
    const badDoc = JSON.parse(fs.readFileSync(OFF_B, "utf8"));
    badDoc.created = "2026-12-04T12:00:00Z";
    fs.copyFileSync(OFF_A, path.join(tmp, "bad-a.json"));
    fs.writeFileSync(path.join(tmp, "bad-b.json"), JSON.stringify(badDoc));
    const badRun = run(["check", path.join(tmp, "bad-a.json"), path.join(tmp, "bad-b.json"),
      "--provider", "deepseek", "--model", "deepseek-flash"]);
    check("a created value that is not epoch seconds is refused by name",
      badRun.code === 2 && /"created" is "2026-12-04T12:00:00Z"/.test(badRun.stderr) && /epoch/.test(badRun.stderr),
      `exit ${badRun.code}: ${badRun.stderr.trim().slice(0, 160)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // The card's rule is "from request B's `created`". Until now no fixture could tell B from
  // A: offpeak-a.json and offpeak-b.json differ from the control, not from each other, so
  // rewriting the call site to `selectRateBasis(a.created, …)` stayed green. These two pairs
  // disagree on purpose — the basis must follow B even when A says the opposite — which is
  // what makes the stated rule falsifiable.
  const SPLIT_A = path.join(BILL, "split-a.json");    // A: peak
  const SPLIT_B = path.join(BILL, "split-b.json");    // B: off-peak
  const MIRROR_A = path.join(BILL, "mirror-a.json");  // A: off-peak
  const MIRROR_B = path.join(BILL, "mirror-b.json");  // B: peak
  const splitDoc = runJson(pairArgs(SPLIT_A, SPLIT_B)).json;
  const splitHuman = run(pairArgs(SPLIT_A, SPLIT_B)).stdout;
  const mirrorDoc = runJson(pairArgs(MIRROR_A, MIRROR_B)).json;
  const mirrorHuman = run(pairArgs(MIRROR_A, MIRROR_B)).stdout;
  check("A peak + B off-peak: the basis follows B, not A",
    Boolean(splitDoc && splitDoc.basis) && splitDoc.basis.basis === "off-peak" &&
      splitDoc.basis.from_created === 1796385600,
    splitDoc && splitDoc.basis ? JSON.stringify(splitDoc.basis) : "no basis block");
  check("and the prefill figure is the off-peak one, half the peak control",
    Boolean(splitDoc && splitDoc.price && controlDoc && controlDoc.price) &&
      Math.abs(splitDoc.price.miss_cost_usd - controlDoc.price.miss_cost_usd / 2) < 1e-12,
    splitDoc && splitDoc.price && controlDoc && controlDoc.price
      ? `${splitDoc.price.miss_cost_usd} vs control ${controlDoc.price.miss_cost_usd}`
      : "missing price block");
  check("A off-peak + B peak: the basis follows B the other way",
    Boolean(mirrorDoc && mirrorDoc.basis) && mirrorDoc.basis.basis === "peak" &&
      mirrorDoc.basis.from_created === 1796351400,
    mirrorDoc && mirrorDoc.basis ? JSON.stringify(mirrorDoc.basis) : "no basis block");
  check("and its prefill figure is the peak one, unmoved from the control",
    Boolean(mirrorDoc && mirrorDoc.price && controlDoc && controlDoc.price) &&
      Math.abs(mirrorDoc.price.miss_cost_usd - controlDoc.price.miss_cost_usd) < 1e-15,
    mirrorDoc && mirrorDoc.price && controlDoc && controlDoc.price
      ? `${mirrorDoc.price.miss_cost_usd} vs control ${controlDoc.price.miss_cost_usd}`
      : "missing price block");
  check("both human reports name B's own timestamp and direction",
    /^basis  off-peak: created 1796385600 = /m.test(splitHuman) &&
      /^basis  peak: created 1796351400 = .* inside /m.test(mirrorHuman),
    `${splitHuman.split("\n").find((line) => line.startsWith("basis")) || "no line"} | ` +
      `${mirrorHuman.split("\n").find((line) => line.startsWith("basis")) || "no line"}`);

  // `price --tokens-*` reads no capture, so it can never see a `created`: its basis is
  // peak and the report says WHY, so nobody reads its figure as a time-of-day price.
  const priceJson = runJson(["price", "--provider", "anthropic", "--model", "claude-sonnet-5-5",
    "--tokens-prefix", "640", "--tokens-total", "695"]).json;
  const priceHuman = run(["price", "--provider", "anthropic", "--model", "claude-sonnet-5-5",
    "--tokens-prefix", "640", "--tokens-total", "695"]).stdout;
  check("price has no capture, so its basis is peak",
    Boolean(priceJson && priceJson.basis) && priceJson.basis.basis === "peak" &&
      /no captured request/.test(priceJson.basis.reason),
    priceJson && priceJson.basis ? JSON.stringify(priceJson.basis) : "no basis block");
  check("and its human report prints that line beside the rate it used",
    /^basis  peak \(no captured request/m.test(priceHuman),
    priceHuman.split("\n").find((line) => line.startsWith("basis")) || "no basis line");
}

section("the money fields agree with each other");

{
  // Three numbers price a row: input, cache-write and cache-read per Mtok. A
  // fourth, cache_read_multiplier, restated the read price as a fraction of
  // input — and nothing that computes money ever read it, so two rows shipped
  // without it for weeks while every total stayed correct. It is gone. These
  // are the three numbers the pricer actually reads, pinned to each other.
  const fs = require("fs");
  const table = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));

  // A row must price all three quantities, and a cache hit must cost less than
  // fresh input: that is the claim the tool exists to make, so a row where it
  // does not hold is a wrong row rather than a rounding difference.
  const priceProblem = (row) => {
    for (const field of ["input_per_mtok", "cache_write_per_mtok", "cache_read_per_mtok"]) {
      const value = row[field];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return `${field} is ${JSON.stringify(value)}, not a price`;
      }
    }
    if (!(row.input_per_mtok > 0)) return `input_per_mtok is ${row.input_per_mtok}, not a positive price`;
    if (row.cache_read_per_mtok < 0) return `cache_read_per_mtok is negative`;
    if (row.cache_read_per_mtok >= row.input_per_mtok) {
      return `cache_read_per_mtok (${row.cache_read_per_mtok}) is not below input (${row.input_per_mtok})`;
    }
    return null;
  };

  const problems = [];
  for (const [vendor, provider] of Object.entries(table.providers)) {
    for (const [model, row] of Object.entries(provider.models)) {
      const problem = priceProblem(row);
      if (problem) problems.push(`${vendor}|${model}|${problem}`);
    }
  }
  check("every rate row prices input, cache-write and cache-read, and a hit is cheaper than a miss",
    problems.length === 0, problems.slice(0, 6).join(" | "));

  // Positive controls: the shapes this check exists for must be catchable. The
  // first is the state the table was actually in — a row carrying the retired
  // multiplier and no read price, which every total survived because nothing
  // read the multiplier either.
  check("the check catches a row that states only a multiplier and no cached-read price",
    priceProblem({ input_per_mtok: 2, cache_write_per_mtok: 2.5, cache_read_multiplier: 0.1 }) !== null,
    "a multiple is not a price");
  check("the check catches a cached-read price that is not a discount",
    /not below input/.test(String(priceProblem({ input_per_mtok: 2, cache_write_per_mtok: 2.5, cache_read_per_mtok: 2 }))),
    String(priceProblem({ input_per_mtok: 2, cache_write_per_mtok: 2.5, cache_read_per_mtok: 2 })));
  check("the check catches a missing input price",
    priceProblem({ cache_write_per_mtok: 2.5, cache_read_per_mtok: 0.1 }) !== null,
    "input is what the other two are relative to");
}

section("a 1h cache write is priced at the 1h rate (a 5m one is unchanged)");

{
  // The defect this section exists for: `cache_write_1h_per_mtok` was declared in
  // the rate table and in the type, and read by nothing — so a capture that asked
  // Anthropic for a 1-hour cache entry was priced at the 5-minute rate, ~6% low on
  // the write leg, with no line in the report saying so. The fix reads the TTL the
  // capture declares, refuses by name when the row cannot honour it, and prints the
  // rate it used. Each of those three is a claim, so each gets a check, and the
  // 5m capture is the CONTROL: its figure is the one that must not move.
  const fs = require("fs");
  const os = require("os");
  const TTL_FIXTURES = path.join(ROOT, "test", "ttl-fixtures");
  const pairArgs = (name) => [
    "check",
    path.join(TTL_FIXTURES, name, "a.json"),
    path.join(TTL_FIXTURES, name, "b.json"),
    "--model",
    "claude-sonnet-5-5",
  ];
  // claude-sonnet-5-5 in rates/rates.json: input 2.0, 5m write 2.5, 1h write 4.0.
  const ROW_5M = 2.5;
  const ROW_1H = 4.0;
  const ROW_READ = 0.1;
  const ROW_INPUT = 2.0;

  const control = runJson(pairArgs("ttl-write-5m__clean"));
  const longTtl = runJson(pairArgs("ttl-write-1h__hostile"));

  check("the 5m control capture is clean and exits 0", control.code === 0, `exit ${control.code} ${control.stderr.trim()}`);
  check("the 1h capture is clean and exits 0", longTtl.code === 0, `exit ${longTtl.code} ${longTtl.stderr.trim()}`);

  const controlPrice = control.json && control.json.price;
  const longPrice = longTtl.json && longTtl.json.price;

  // 1. The default is stated as a default, not quoted as a declaration.
  check("a capture that declares no TTL prices the write at cache_write_per_mtok",
    controlPrice && controlPrice.write && controlPrice.write.rate_field === "cache_write_per_mtok",
    controlPrice ? JSON.stringify(controlPrice.write) : "absent");
  check("and says so: ttl_source=default, no block quoted as the source",
    controlPrice && controlPrice.write && controlPrice.write.ttl === "5m" &&
      controlPrice.write.ttl_source === "default" && controlPrice.write.declared_at === null,
    controlPrice ? JSON.stringify(controlPrice.write) : "absent");
  check(`the control's miss figure is total tokens x the 5m rate (${ROW_5M}/Mtok)`,
    controlPrice && near(controlPrice.miss_cost_usd, (controlPrice.total_tokens * ROW_5M) / 1e6, 1e-12),
    controlPrice ? `${controlPrice.miss_cost_usd} vs ${(controlPrice.total_tokens * ROW_5M) / 1e6}` : "absent");

  // 2. The declared 1h TTL selects the 1h rate, and names the block it came from.
  check("a capture that declares cache_control.ttl \"1h\" prices the write at cache_write_1h_per_mtok",
    longPrice && longPrice.write && longPrice.write.rate_field === "cache_write_1h_per_mtok" &&
      longPrice.write.rate_per_mtok === ROW_1H,
    longPrice ? JSON.stringify(longPrice.write) : "absent");
  check("and says which block declared it",
    longPrice && longPrice.write && longPrice.write.ttl_source === "declared" &&
      longPrice.write.ttl === "1h" && longPrice.write.declared_at === "system[0]",
    longPrice ? JSON.stringify(longPrice.write) : "absent");
  check(`the 1h miss figure is total tokens x the 1h rate (${ROW_1H}/Mtok)`,
    longPrice && near(longPrice.miss_cost_usd, (longPrice.total_tokens * ROW_1H) / 1e6, 1e-12),
    longPrice ? `${longPrice.miss_cost_usd} vs ${(longPrice.total_tokens * ROW_1H) / 1e6}` : "absent");

  // 3. THE PAIR: same capture, one declaration apart. The 1h rewrite costs more.
  check("the same capture at 1h prices HIGHER than at 5m",
    controlPrice && longPrice && longPrice.miss_cost_usd > controlPrice.miss_cost_usd,
    controlPrice && longPrice ? `${longPrice.miss_cost_usd} vs ${controlPrice.miss_cost_usd}` : "absent");
  check("the 1h write is the recorded multiplier over the 5m one, not a rounding difference",
    controlPrice && longPrice &&
      near(longPrice.miss_cost_usd / controlPrice.miss_cost_usd,
        (ROW_1H / ROW_5M) * (longPrice.total_tokens / controlPrice.total_tokens), 1e-9),
    controlPrice && longPrice ? `${longPrice.miss_cost_usd / controlPrice.miss_cost_usd}` : "absent");
  // The TTL governs the WRITE leg only: a hit bills the cached prefix at the read
  // rate, so its arithmetic must be untouched by the declaration.
  check("the hit leg ignores the TTL — prefix at the read rate, tail at input",
    longPrice && near(longPrice.hit_cost_usd,
      (longPrice.prefix_tokens * ROW_READ + longPrice.tail_tokens * ROW_INPUT) / 1e6, 1e-12),
    longPrice ? `${longPrice.hit_cost_usd}` : "absent");

  // 4. The report line names the rate and its source. Reading the TTL and pricing it
  // correctly while printing nothing would leave the next reader inferring it again.
  // (The runs above carried --json, so the human report gets its own two runs.)
  const longText = run(pairArgs("ttl-write-1h__hostile"));
  const controlText = run(pairArgs("ttl-write-5m__clean"));
  check("the 1h report names the 1h rate and the block that declared it",
    /write rate: 1h — 4 USD\/Mtok \(cache_control\.ttl "1h" declared at system\[0\]\)/.test(longText.stdout),
    longText.stdout.split("\n").find((line) => line.startsWith("write rate:")) || "no write-rate line");
  check("the 5m report names the 5m rate as an ASSUMPTION",
    /write rate: 5m — 2\.5 USD\/Mtok \(no cache_control\.ttl on the cached blocks, so the 5m default is assumed\)/
      .test(controlText.stdout),
    controlText.stdout.split("\n").find((line) => line.startsWith("write rate:")) || "no write-rate line");

  // 5. Refusal, by name (exit 2). A row that cannot price a 1h write must not fall
  // back to the 5m rate: that fallback IS the defect, so it is now the loud path.
  const noColumn = run(["check",
    path.join(TTL_FIXTURES, "ttl-write-1h__hostile", "a.json"),
    path.join(TTL_FIXTURES, "ttl-write-1h__hostile", "b.json"),
    "--model", "claude-3-5-sonnet"]);
  check("a 1h capture on a row with no 1h column exits 2", noColumn.code === 2,
    `exit ${noColumn.code}`);
  check("the refusal names the missing field, the row and the declaring block",
    /cache_write_1h_per_mtok/.test(noColumn.stderr) && /claude-3-5-sonnet/.test(noColumn.stderr) &&
      /system\[0\]/.test(noColumn.stderr),
    noColumn.stderr.trim().slice(0, 200));
  check("and prints no price for the request it refused", !/cost per request/.test(noColumn.stdout),
    noColumn.stdout.slice(0, 120));

  // 6. The two shapes the reader must not silently resolve: an unknown lifetime and
  // two lifetimes in one request. Both are exit 2 with the reason on stderr.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-ttl-"));
  const writeTmp = (name, value) => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, JSON.stringify(value));
    return file;
  };
  const base = {
    model: "claude-sonnet-5-5",
    system: [{ type: "text", text: "HOUSE RULES (stable).", cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: "why is my cache cold?" }],
  };
  const withTtl = (ttl) => JSON.parse(JSON.stringify(base, (key, value) =>
    (key === "cache_control" ? { type: "ephemeral", ttl } : value)));
  const unknownTtl = writeTmp("unknown-ttl.json", withTtl("2h"));
  const unknown = run(["check", unknownTtl, unknownTtl, "--model", "claude-sonnet-5-5"]);
  check("an unknown cache_control.ttl is refused, not rounded to a known rate", unknown.code === 2,
    `exit ${unknown.code}`);
  check("the unknown-lifetime refusal quotes the value it could not price",
    /"2h"/.test(unknown.stderr) && /"5m" and "1h"/.test(unknown.stderr), unknown.stderr.trim().slice(0, 200));

  const mixed = JSON.parse(JSON.stringify(base));
  mixed.system[0].cache_control = { type: "ephemeral", ttl: "1h" };
  mixed.messages = [{
    role: "user",
    content: [{ type: "text", text: "why is my cache cold?", cache_control: { type: "ephemeral" } }],
  }];
  const mixedFile = writeTmp("mixed-ttl.json", mixed);
  const mixedRun = run(["check", mixedFile, mixedFile, "--model", "claude-sonnet-5-5"]);
  check("mixed cache_control.ttl across breakpoints is refused, not resolved", mixedRun.code === 2,
    `exit ${mixedRun.code}`);
  check("the mixed-lifetime refusal names both lifetimes and both blocks",
    /mixed cache_control\.ttl/.test(mixedRun.stderr) && /system\[0\]/.test(mixedRun.stderr) &&
      /messages\[0\]\.content\[0\]/.test(mixedRun.stderr), mixedRun.stderr.trim().slice(0, 240));

  // 7. A rate row whose 1h column contradicts its own multiplier is a broken table,
  // and the contradiction is refused rather than billed from one half of it.
  const table = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));
  table.providers.anthropic.models["claude-sonnet-5-5"].cache_write_1h_per_mtok = 5.0;
  const brokenTable = writeTmp("broken-1h-table.json", table);
  const inconsistent = run(["check",
    path.join(TTL_FIXTURES, "ttl-write-1h__hostile", "a.json"),
    path.join(TTL_FIXTURES, "ttl-write-1h__hostile", "b.json"),
    "--model", "claude-sonnet-5-5", "--rates", brokenTable]);
  check("a 1h rate that contradicts cache_write_1h_multiplier is refused", inconsistent.code === 2,
    `exit ${inconsistent.code}`);
  check("the inconsistency refusal shows the arithmetic it compared",
    /cache_write_1h_per_mtok 5/.test(inconsistent.stderr) &&
      /input_per_mtok 2 x cache_write_1h_multiplier 2/.test(inconsistent.stderr),
    inconsistent.stderr.trim().slice(0, 220));
  fs.rmSync(tmp, { recursive: true, force: true });

  // 8. Negative controls: an implicit provider prices no write leg at all (so there
  // is no rate to name), and `price` — which reads no capture — says its TTL is an
  // assumption instead of quietly inheriting the 5m default.
  const implicit = runJson(["check",
    path.join(FIXTURES, "r2-tool-order__clean", "a.json"),
    path.join(FIXTURES, "r2-tool-order__clean", "b.json"),
    "--provider", "openai"]);
  check("an implicit provider reports no write leg (write: null), not a defaulted one",
    implicit.json && implicit.json.price && implicit.json.price.write === null,
    implicit.json ? JSON.stringify(implicit.json.price.write) : "absent");
  check("and prints no write-rate line for a leg it never priced",
    !/write rate:/.test(implicit.stdout), implicit.stdout.split("\n").find((l) => l.startsWith("write rate:")) || "none");
  const priced = run(["price", "--provider", "anthropic", "--model", "claude-sonnet-5-5",
    "--tokens-prefix", "640", "--tokens-total", "695"]);
  check("price states that its write rate is an assumption it cannot read",
    /write rate: 5m — 2\.5 USD\/Mtok \(no captured request, so no cache_control\.ttl to read/.test(priced.stdout),
    priced.stdout.split("\n").find((line) => line.startsWith("write rate:")) || "no write-rate line");
  const priceWriteRun = run(["price", "--provider", "anthropic", "--model", "claude-sonnet-5-5",
    "--tokens-prefix", "640", "--tokens-total", "695", "--json"]);
  let priceWriteDoc = null;
  try { priceWriteDoc = JSON.parse(priceWriteRun.stdout); } catch { priceWriteDoc = null; }
  check("price --json prints a JSON document (write block)", priceWriteDoc !== null,
    `exit ${priceWriteRun.code} · stdout ${excerpt(priceWriteRun.stdout)} · stderr ${excerpt(priceWriteRun.stderr)}`);
  check("price --json carries the same write block as check",
    Boolean(priceWriteDoc && priceWriteDoc.write) &&
      Object.keys(priceWriteDoc.write).sort().join(",") ===
        ["declared_at", "rate_field", "rate_per_mtok", "ttl", "ttl_source"].sort().join(","),
    priceWriteDoc && priceWriteDoc.write ? Object.keys(priceWriteDoc.write).join(",") : "no document");

  // 9. The table's own claim, checked on every row that makes it: a 1h write is the
  // recorded multiplier over input. Read at the point of use in src/price.ts, and
  // pinned here so a hand-edited rate cannot make the two disagree in silence.
  // (Fresh read: check 7 above deliberately corrupted its own copy of the table.)
  const published = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));
  const rows = [];
  for (const [vendor, provider] of Object.entries(published.providers)) {
    for (const [model, row] of Object.entries(provider.models)) {
      if (row.cache_write_1h_per_mtok === undefined) continue;
      if (row.cache_write_1h_multiplier === undefined) continue;
      const implied = row.input_per_mtok * row.cache_write_1h_multiplier;
      if (Math.abs(row.cache_write_1h_per_mtok - implied) > 1e-9) {
        rows.push(`${vendor}|${model}|${row.cache_write_1h_per_mtok} != ${row.input_per_mtok} x ${row.cache_write_1h_multiplier}`);
      }
    }
  }
  check("every row's cache_write_1h_per_mtok equals input x cache_write_1h_multiplier",
    rows.length === 0, rows.slice(0, 4).join(" | "));
}

section("rate provenance is a rule the data can fail");

{
  // The header promised that any row not read at the vendor page would say
  // INFERRED. Four rows said "LEGACY … not on the vendor page" instead, and the
  // token INFERRED appeared only inside the sentence defining it — so the rule
  // could never fire on the data it governed. Same class as a documented flag
  // that prints nothing: prose describing behaviour nothing enforces.
  const fs = require("fs");
  const table = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));
  const ALLOWED = new Set(["verified", "legacy"]);
  const bad = [];

  // The header's definition, as data: a price field is either printed as a number
  // on the vendor's own page — then it must never appear in inferred_fields — or
  // it is derived from printed values, and then it must always appear there, with
  // the arithmetic named in the note. This table lists what each vendor prints;
  // anything price-shaped outside it (bar a "not published" zero) is derived.
  //
  // Anthropic states its multiples in words (1.25x write, 2x 1h write, and the
  // 0.1x / 0.05x / 0.025x read rates), so its multiplier fields are printed.
  // OpenAI publishes dollar columns only (input, output, cached input, 30m write,
  // 12h write), so every multiplier there is arithmetic. DeepSeek prints dollar
  // rates (input, cache-read, output) and says nothing about how a write is billed, so
  // its write column is an ASSUMPTION the note must declare — which is why it is absent
  // from this list and named in inferred_fields instead. Its read multiplier is arithmetic.
  const PRINTED = {
    anthropic: ["input_per_mtok", "cache_write_per_mtok", "cache_read_per_mtok", "output_per_mtok",
      "cache_write_1h_per_mtok", "cache_write_1h_multiplier"],
    openai: ["input_per_mtok", "cache_write_per_mtok", "cache_read_per_mtok", "cache_write_12h_per_mtok", "output_per_mtok"],
    deepseek: ["input_per_mtok", "cache_read_per_mtok", "output_per_mtok",
      "offpeak_input_per_mtok", "offpeak_cache_read_per_mtok", "offpeak_output_per_mtok"],
  };
  const PRICE_FIELD = /_per_mtok$|_multiplier$/;
  const isNotPublished = (row, field) => row[field] === 0 && /not published/i.test(String(row.note || ""));
  const derivedFields = (row, vendor) =>
    Object.keys(row).filter((f) => PRICE_FIELD.test(f) && !(PRINTED[vendor] || []).includes(f) && !isNotPublished(row, f));

  for (const [vendor, provider] of Object.entries(table.providers)) {
    for (const [model, row] of Object.entries(provider.models)) {
      const where = (field) => `${vendor}|${model}|${field}`;
      const note = String(row.note || "");
      const prov = row.provenance;

      if (prov === undefined) { bad.push(`${where("provenance")} missing`); continue; }
      if (!ALLOWED.has(prov)) bad.push(`${where("provenance")} is "${prov}", not one of verified|legacy`);

      const saysAbsent = /not on the vendor page|not re-verified/i.test(note);
      if (prov === "legacy" && !saysAbsent) {
        bad.push(`${where("note")} is provenance=legacy but does not say the id is absent from the vendor page`);
      }
      if (prov === "verified" && saysAbsent) {
        bad.push(`${where("note")} claims provenance=verified while its note says the id is not on the vendor page`);
      }

      for (const field of row.inferred_fields || []) {
        if (!Object.prototype.hasOwnProperty.call(row, field) || field === "inferred_fields") {
          bad.push(`${where("inferred_fields")} names "${field}", which is not a field of the row`);
        }
        if (!/INFERRED/.test(note)) {
          bad.push(`${where("note")} has inferred_fields but never uses the token INFERRED`);
        }
        if ((PRINTED[vendor] || []).includes(field)) {
          bad.push(`${where("inferred_fields")} calls "${field}" inferred, but the ${vendor} page prints it — printed values never appear here`);
        }
        if (!note.includes(`INFERRED (${field})`)) {
          bad.push(`${where("note")} lists "${field}" as inferred but never names it as INFERRED (${field})`);
        }
        if (prov === "legacy") {
          bad.push(`${where("inferred_fields")} is pointless on a legacy row — the whole row is unverified`);
        }
      }
      // Completeness: a verified row may not leave a derived price field unlabelled,
      // or a reader would take a computed figure for a quoted one.
      if (prov === "verified") {
        const labelled = new Set(row.inferred_fields || []);
        for (const field of derivedFields(row, vendor)) {
          if (!labelled.has(field)) {
            bad.push(`${where("inferred_fields")} omits "${field}", which the ${vendor} page does not print`);
          }
        }
      }
    }
  }
  // A row that tells a caller a model is retired or deprecated is making a claim only
  // one page prints. Saying it without pointing there is a claim with no citation —
  // which is how claude-opus-4-5 shipped with no note at all while the vendor had
  // already printed Deprecated and a retirement date.
  const statusClaims = [];
  for (const [vendor, provider] of Object.entries(table.providers)) {
    for (const [model, row] of Object.entries(provider.models)) {
      const n = String(row.note || "");
      if (/\b(RETIRED|DEPRECATED)\b/.test(n) && !/model-deprecations/.test(n)) {
        statusClaims.push(`${vendor}|${model}|note claims a retirement without citing model-deprecations`);
      }
    }
  }
  // The permanent claim gate. Words that assert what a vendor charges must carry the
  // page that says it, on the same line. It exists because "the vendor charges no write
  // fee" shipped inside a published package for a page that says no such thing.
  // Unconditional, with no citation escape. The first version required a URL on the
  // same line — and a JSON note is one long line carrying three URLs, so "no write fee"
  // rode in beside them and the gate stayed green. The lesson is not "add a URL check",
  // it is that a citation cannot redeem a sentence the cited page does not contain:
  // these phrases assert what a vendor charges, no vendor page here says them, so they
  // are banned outright. Shipping one means editing this list, which review can see.
  const CLAIM = /charges no|does not charge|no write fee|\bwaives\b|\bfree\b/i;
  const claimHits = [];
  for (const file of ["README.md", "rates/rates.json"]) {
    const text = fs.readFileSync(path.join(ROOT, file), "utf8");
    text.split("\n").forEach((line, i) => {
      if (CLAIM.test(line)) claimHits.push(`${file}:${i + 1}| ${line.trim().slice(0, 90)}`);
    });
  }
  check("no sentence asserts what a vendor charges unless the vendor page says it",
    claimHits.length === 0, claimHits.slice(0, 4).join(" | "));

  check("a row claiming a retirement cites the page that prints retirements",
    statusClaims.length === 0, statusClaims.slice(0, 4).join(" | "));

  check("every rate row's provenance obeys the header, named by vendor|model|field",
    bad.length === 0, bad.slice(0, 6).join(" | "));

  // Positive controls: the rule must be able to fire on each shape it governs.
  const probe = (row, vendor = "openai") => {
    const note = String(row.note || "");
    const saysAbsent = /not on the vendor page|not re-verified/i.test(note);
    if (row.provenance === undefined) return "missing";
    if (!ALLOWED.has(row.provenance)) return "vocabulary";
    if (row.provenance === "legacy" && !saysAbsent) return "legacy-silent";
    if (row.provenance === "verified" && saysAbsent) return "verified-but-absent";
    for (const f of row.inferred_fields || []) {
      if (!Object.prototype.hasOwnProperty.call(row, f)) return "phantom-field";
      if ((PRINTED[vendor] || []).includes(f)) return "printed-labelled";
      if (!note.includes(`INFERRED (${f})`)) return "unattributed-inference";
    }
    if (row.provenance === "verified") {
      const labelled = new Set(row.inferred_fields || []);
      for (const f of derivedFields(row, vendor)) if (!labelled.has(f)) return "derived-unlabelled";
    }
    return "ok";
  };
  check("the rule catches a row with no provenance", probe({ note: "" }) === "missing", probe({ note: "" }));
  check("the rule catches a row outside the vocabulary",
    probe({ provenance: "INFERRED", note: "" }) === "vocabulary", probe({ provenance: "INFERRED", note: "" }));
  check("the rule catches a legacy row whose note does not say so",
    probe({ provenance: "legacy", note: "old model" }) === "legacy-silent",
    probe({ provenance: "legacy", note: "old model" }));
  check("the rule catches verified-while-absent — the shape Iris found",
    probe({ provenance: "verified", note: "not on the vendor page on 2026-12-03" }) === "verified-but-absent",
    probe({ provenance: "verified", note: "not on the vendor page on 2026-12-03" }));
  check("the rule catches an inferred field that does not exist",
    probe({ provenance: "verified", note: "INFERRED (nope_per_mtok)", inferred_fields: ["nope_per_mtok"] }) === "phantom-field",
    probe({ provenance: "verified", note: "INFERRED (nope_per_mtok)", inferred_fields: ["nope_per_mtok"] }));

  // The definition itself must fail the two shapes it names.
  check("the rule catches a printed column labelled inferred — the gpt-6-luna shape",
    probe({
      provenance: "verified", note: "INFERRED (cache_write_per_mtok) old text",
      inferred_fields: ["cache_write_per_mtok"],
      input_per_mtok: 0.1, cache_write_per_mtok: 0.125,
      cache_read_per_mtok: 0.01, cache_read_multiplier: 0.1,
    }) === "printed-labelled",
    "a quoted $0.125 must not be labelled inferred");
  check("the rule catches a derived field left unlabelled",
    probe({ provenance: "verified", note: "all quoted", input_per_mtok: 2, cache_read_per_mtok: 0.1, cache_read_multiplier: 0.05 })
      === "derived-unlabelled",
    "0.05 is arithmetic, so it must not pass as quoted");
  check("the rule catches an inference that does not name its field",
    probe({ provenance: "verified", note: "INFERRED somewhere", input_per_mtok: 2, cache_read_per_mtok: 0.1,
      cache_read_multiplier: 0.05, inferred_fields: ["cache_read_multiplier"] }) === "unattributed-inference",
    "the note must say INFERRED (cache_read_multiplier)");
  check("and a row that labels every derived field, names it, and no printed one passes",
    probe({ provenance: "verified", note: "INFERRED (cache_read_multiplier): 0.1/2",
      input_per_mtok: 2, cache_read_per_mtok: 0.1, cache_read_multiplier: 0.05,
      inferred_fields: ["cache_read_multiplier"] }) === "ok", "the clean shape");
  check("a 'not published' zero is a sentinel, not a derived value",
    probe({ provenance: "verified", note: "no write column is published — that is not published, not free. INFERRED (cache_read_multiplier): 0.5 is 1/2",
      input_per_mtok: 2, cache_write_per_mtok: 0, cache_read_per_mtok: 1,
      cache_read_multiplier: 0.5, inferred_fields: ["cache_read_multiplier"] }) === "ok",
    "gpt-4o's absent write column");

  // And the header must describe the fields the data actually carries, and say
  // which meaning of inferred_fields is in force.
  const header = String(table.provenance || "");
  for (const token of ["provenance", "verified", "legacy", "inferred_fields", "INFERRED"]) {
    check(`the provenance header mentions ${token}`, header.includes(token), header.slice(0, 120));
  }
  check("the provenance header defines inferred_fields as 'not printed on the named page'",
    header.includes("not printed on the named page"), header.slice(0, 160));
}

section("model id resolution");

{
  const fs = require("fs");
  const os = require("os");

  // The fleet sends this id; the row is keyed "deepseek-flash".
  const byAlias = run(["price", "--tokens-prefix", "2000", "--tokens-total", "2437",
    "--provider", "deepseek", "--model", "deepseek-v4.1-flash"]);
  check("an alias resolves", byAlias.code === 0, byAlias.stderr.trim());
  check("and the report names the row it used", /deepseek \/ deepseek-flash/.test(byAlias.stdout),
    byAlias.stdout.split("\n").filter((l) => l.includes("deepseek")).slice(0, 2).join(" | "));
  check("and says it resolved from the requested id", /resolved from "deepseek-v4\.1-flash"/.test(byAlias.stdout),
    byAlias.stdout.split("\n").find((l) => l.includes("resolved from")));

  // The vendor's own version string, read by nothing before this card.
  const byVersion = run(["price", "--tokens-prefix", "2000", "--tokens-total", "2437",
    "--provider", "deepseek", "--model", "DeepSeek-V4.1-Flash-1017"]);
  check("the vendor model_version resolves", byVersion.code === 0, byVersion.stderr.trim());
  check("to the same row", /deepseek-flash/.test(byVersion.stdout), byVersion.stdout.split("\n")[1]);

  // Case and surrounding space are not a different model.
  const shouting = run(["price", "--tokens-prefix", "2000", "--tokens-total", "2437",
    "--provider", "deepseek", "--model", "  DEEPSEEK-V4.1-FLASH  "]);
  check("case and padding do not change the row", shouting.code === 0, shouting.stderr.trim());
  check("and it still names deepseek-flash", /deepseek-flash/.test(shouting.stdout), shouting.stdout.split("\n")[1]);

  // An exact id needs no resolution line: nothing was resolved.
  const exact = run(["price", "--tokens-prefix", "2000", "--tokens-total", "2437",
    "--provider", "deepseek", "--model", "deepseek-flash"]);
  check("an exact id resolves", exact.code === 0, exact.stderr.trim());
  check("and claims no resolution it did not do", !/resolved from/.test(exact.stdout), exact.stdout.split("\n")[1]);

  // A typo is not an alias. This is the assertion the card exists for: resolution
  // must not become guessing.
  const typo = run(["price", "--tokens-prefix", "2000", "--tokens-total", "2437",
    "--provider", "deepseek", "--model", "deepseek-flashh"]);
  check("a typo still fails", typo.code === 2, `exit ${typo.code}`);
  check("a typo is not fuzzy-matched", /not in the rate table/.test(typo.stderr), typo.stderr.trim().slice(0, 120));
  check("a typo reports the ids that would have worked", /also answers to/.test(typo.stderr), "no alias list");
  check("a typo does not silently price at the default", !/miss cost/.test(typo.stdout), "priced anyway");

  // A near-miss that is one character from a REAL id must not resolve either.
  const nearMiss = run(["price", "--tokens-prefix", "100", "--tokens-total", "200",
    "--provider", "deepseek", "--model", "deepseek-v4.1-flashh"]);
  check("a near-miss alias fails too", nearMiss.code === 2, `exit ${nearMiss.code}`);

  // --json carries both ids, so a pipeline can see the substitution.
  const asJson = run(["price", "--tokens-prefix", "2000", "--tokens-total", "2437",
    "--provider", "deepseek", "--model", "deepseek-v4.1-flash", "--json"]);
  let doc = null;
  try { doc = JSON.parse(asJson.stdout); } catch { doc = null; }
  check("--json records the requested id", doc && doc.model_requested === "deepseek-v4.1-flash",
    doc ? String(doc.model_requested) : "unparsed");
  check("--json records the row actually used", doc && doc.model === "deepseek-flash",
    doc ? String(doc.model) : "unparsed");

  // Two rows claiming the same alias is an ambiguous table, not a coin flip.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-ambiguous-"));
  const table = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));
  table.providers.deepseek.models["deepseek-v4-pro"].aliases =
    (table.providers.deepseek.models["deepseek-v4-pro"].aliases || []).concat("deepseek-v4.1-flash");
  const tablePath = path.join(tmp, "ambiguous.json");
  fs.writeFileSync(tablePath, JSON.stringify(table));
  const ambiguous = run(["price", "--tokens-prefix", "100", "--tokens-total", "200",
    "--provider", "deepseek", "--model", "deepseek-v4.1-flash", "--rates", tablePath]);
  check("an ambiguous alias exits 2", ambiguous.code === 2, `exit ${ambiguous.code}`);
  check("an ambiguous alias names both rows",
    /ambiguous/.test(ambiguous.stderr) && /deepseek-flash/.test(ambiguous.stderr) && /deepseek-v4-pro/.test(ambiguous.stderr),
    ambiguous.stderr.trim());
  fs.rmSync(tmp, { recursive: true, force: true });
}

section("rate fields that nothing reads");

{
  // Every field in rates.json is either consumed by src/ or listed here with a
  // reason. A new field that nobody reads fails this check, because silence is
  // how "recorded" becomes "believed".
  const fs = require("fs");
  const pathMod = require("path");
  const table = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));

  const fields = new Set();
  for (const provider of Object.values(table.providers)) {
    for (const row of Object.values(provider.models)) {
      for (const key of Object.keys(row)) fields.add(key);
    }
  }

  const sources = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = pathMod.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) sources.push(fs.readFileSync(full, "utf8"));
    }
  };
  walk(path.join(ROOT, "src"));
  const code = sources.join("\n");
  // A field named ONLY in an `interface` is not read: the declaration is the shape
  // a value must have, not a place a value is used. Counting it as readership is how
  // `cache_write_1h_per_mtok` shipped declared in ModelRate and read by nothing,
  // with this guard green — so interface bodies are removed before the scan. A field
  // that survives only in its declaration therefore fails as unread, which is the
  // truth the guard was written to tell.
  const withoutInterfaces = (text) => {
    const kept = [];
    let inBody = false;
    for (const line of text.split("\n")) {
      if (!inBody && /^\s*(?:export\s+)?interface\s+[A-Za-z_$][\w$]*/.test(line)) {
        // A one-line interface declares a field and closes on the same line; only
        // the multi-line shape (the one this repo uses for rate rows) opens a body.
        if (!/\}\s*;?\s*$/.test(line)) inBody = true;
        continue;
      }
      if (inBody) {
        if (/^\}/.test(line)) inBody = false;
        continue;
      }
      kept.push(line);
    }
    return kept.join("\n");
  };
  const readership = withoutInterfaces(code);
  const unread = [...fields].filter((f) => !new RegExp(`\\b${f}\\b`).test(readership)).sort();

  const DECLARED_UNREAD = {
    cache_write_12h_per_mtok: "recorded because the vendor publishes it; no TTL variant is modelled yet",
  };

  const undeclared = unread.filter((f) => !DECLARED_UNREAD[f]);
  check("no rate field is read by nothing without a stated reason", undeclared.length === 0,
    `undeclared unread: ${undeclared.join(", ")}`);

  const staleReasons = Object.keys(DECLARED_UNREAD).filter((f) => !unread.includes(f));
  check("and no field is still declared unread after it started being read", staleReasons.length === 0,
    `now read, remove the excuse: ${staleReasons.join(", ")}`);
}

section("a performance claim about a third party needs a source");

{
  // The README carried Cloudflare +12.400 ms, Portkey +28.500 ms and LiteLLM
  // +42.100 ms under a QA seal that certified release integrity, not latency —
  // and no harness in this repo ever measured them. A number attributed to a named
  // competitor is the most expensive kind to get wrong, so it is now gated.
  const fs = require("fs");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const VENDORS = /cloudflare|portkey|litellm|helicone/i;

  const offenders = [];
  readme.split(/\r?\n/).forEach((line, index) => {
    if (!VENDORS.test(line)) return;
    // A millisecond magnitude attached to a vendor name.
    if (/\b\d{1,3}(?:\.\d+)?\s*ms\b/i.test(line)) {
      const hasSource = /https?:\/\//.test(line);
      if (!hasSource) offenders.push(`${index + 1}: ${line.trim().slice(0, 110)}`);
    }
  });
  check("no vendor is given a latency figure without a source on the same line",
    offenders.length === 0, offenders.slice(0, 4).join(" | "));

  // The seal sentence must keep saying what it did NOT certify.
  const seal = (readme.match(/ZORWERK-QA-CACHEPROOF-V02-[0-9]+-PASS[^\n]*(\n[^\n]*){0,4}/) || [""])[0];
  check("the QA seal sentence states it certifies no latency figure",
    /certif(?:y|ies) no latency/i.test(seal), seal.replace(/\s+/g, " ").slice(0, 140));

  // Two identical values for different quantities restarted the trust problem
  // once already: "+0.54 ms" overhead beside "0.54 ms" hit TTFT. The columns must
  // say which is a delta and which is a total.
  const row = (readme.match(/^\| \*\*Cacheproof v[0-9.]+\*\*.*$/m) || [""])[0];
  check("the latency row distinguishes an added figure from an absolute one",
    /added/i.test(row) && /absolute/i.test(row), row.slice(0, 140));
  // The row names a version as well, and it is the tree the numbers were taken
  // on. That is provenance, not a claim about what you install — but it was a bare
  // "v0.3.0" in a 0.3.1 tarball until the published-README gate caught it. If the
  // label differs from package.json it must say what it is.
  const rowVersion = (row.match(/Cacheproof v([0-9.]+)/) || [])[1];
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  check("the latency row's version label is either current or explicitly scoped",
    rowVersion === pkgVersion || /the tree these .* runs were taken on/i.test(row),
    `row says v${rowVersion}, package.json says ${pkgVersion}, and the label is unexplained`);

  check("and the page explains that the two 0.54 figures are different quantities",
    /different quantities/i.test(readme) && /delta/i.test(readme) && /total/i.test(readme),
    "no delta/total explanation");

  // No unsourced speed-up ratio against "traditional gateways".
  check("no unsourced speed-up ratio is claimed against other gateways",
    !/\d+\s*x\s*[–-]\s*\d+\s*x\s+faster/i.test(readme),
    (readme.match(/\d+\s*x\s*[–-]\s*\d+\s*x\s+faster/i) || [""])[0]);

  // Positive controls: the rule must fire on the shapes that shipped.
  const probe = (text) => text.split(/\r?\n/).filter((line) =>
    VENDORS.test(line) && /\b\d{1,3}(?:\.\d+)?\s*ms\b/i.test(line) && !/https?:\/\//.test(line)).length;
  check("the rule catches a vendor row with a bare figure",
    probe("| **LiteLLM Proxy** | Python | +42.100 ms |") === 1, "did not catch it");
  check("and accepts the same figure when it carries a source",
    probe("| **LiteLLM Proxy** | Python | +42.100 ms | https://example.com/bench |") === 0, "rejected a sourced row");
}

section("a retraction must hold inside code blocks, not just in prose");

{
  // a7e5fa6 said in prose that the competitor figures were "not restated" and then
  // printed all three inside a fenced chart eleven lines below. A guard that reads
  // prose and skips fences checks the sentence, not the page — so this one scans
  // every line of the file, fences included, and fails on the digits themselves,
  // never on the phrase that surrounds them.
  const fs = require("fs");
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const RETRACTED = ["12.40", "28.50", "42.10"];
  const lines = readme.split(/\r?\n/).map((line, i) => ({ line, n: i + 1 }));

  const printed = lines.filter(({ line }) => RETRACTED.some((figure) => line.includes(figure)));
  check("no retracted competitor figure is printed anywhere, fenced blocks included",
    printed.length === 0,
    printed.slice(0, 4).map(({ n, line }) => `${n}: ${line.trim().slice(0, 90)}`).join(" | "));

  // Positive control: the rule must fire on the shape that shipped.
  const digitProbe = (text) => text.split(/\r?\n/)
    .filter((line) => RETRACTED.some((figure) => line.includes(figure))).length;
  check("the figure rule catches the fenced chart that shipped",
    digitProbe("```\nchart — 12.40, 28.50 and 42.10 ms — were removed\n```") === 1, "did not catch it");

  // Same hole, next shape: a version string in a fence is not decoration.
  const stale = lines.filter(({ line }) => /0\.2\.0/.test(line) && !/deprecat/i.test(line));
  check("every 0.2.0 in the README sits on a line that calls it deprecated, fences included",
    stale.length === 0,
    stale.slice(0, 4).map(({ n, line }) => `${n}: ${line.trim().slice(0, 90)}`).join(" | "));

  // A `v0.2` label is allowed only where the sentence says it did not happen: the
  // shared_bytes note has to name the promise it is breaking, and forbidding the
  // token outright would forbid the disclosure.
  const legacyLabel = lines.filter(
    ({ line }) => /\bv0\.2(?!\.)/.test(line) && !/(not removed|never|deprecat)/i.test(line),
  );
  check("no row or chart labels a figure v0.2, outside a sentence saying it was never removed",
    legacyLabel.length === 0,
    legacyLabel.slice(0, 4).map(({ n, line }) => `${n}: ${line.trim().slice(0, 90)}`).join(" | "));
}

section("a note cannot name a field the row does not carry");

{
  // This is the gap that let five notes keep referring to cache_write_multiplier
  // after the field was deleted: the provenance rule only inspected
  // `inferred_fields`, so prose naming a removed key sailed through, and a reader
  // following the note looks for a field that is not there.
  const fs = require("fs");
  const table = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));
  // Underscores are part of the prefix (`cache_write_multiplier`), so a pattern
  // that stops at the first underscore silently extracts `write_per_mtok` and
  // then reports it as an unknown field. My own control caught that.
  const FIELD = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)*_(?:per_mtok|multiplier)\b/g;
  const NOT_A_ROW_FIELD = new Set(["inferred_fields"]);

  const dangling = [];
  for (const [vendor, provider] of Object.entries(table.providers)) {
    for (const [model, row] of Object.entries(provider.models)) {
      const note = String(row.note || "");
      for (const token of note.match(FIELD) || []) {
        if (NOT_A_ROW_FIELD.has(token)) continue;
        if (!Object.prototype.hasOwnProperty.call(row, token)) {
          dangling.push(`${vendor}|${model}|note names "${token}", which the row does not carry`);
        }
      }
    }
  }
  check("no note names a rate field the row does not carry", dangling.length === 0,
    dangling.slice(0, 5).join(" | "));

  const probe = (row) => {
    const out = [];
    for (const token of String(row.note || "").match(FIELD) || []) {
      if (NOT_A_ROW_FIELD.has(token)) continue;
      if (!Object.prototype.hasOwnProperty.call(row, token)) out.push(token);
    }
    return out;
  };
  check("the rule catches a note naming a deleted field",
    probe({ note: "INFERRED (cache_write_multiplier): 1.25x", input_per_mtok: 2 }).includes("cache_write_multiplier"),
    "did not flag the shipped shape");
  check("and does not flag a note naming a field the row does carry",
    probe({ note: "derived from cache_write_per_mtok", cache_write_per_mtok: 2.5 }).length === 0,
    "false positive on a real field");
}

section("the README names the version that is actually on npm");

{
  // A README naming an unpublished version is the same defect as a spacing figure
  // measured around a deleted label: true of the intention, false of the artefact.
  // These are the places the README makes a VERSION CLAIM about what to install.
  const fs = require("fs");
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const cli = fs.readFileSync(path.join(ROOT, "src", "cli.ts"), "utf8");
  const version = pkg.version;

  const cliVersion = (fs.readFileSync(path.join(ROOT, "src", "version.ts"), "utf8")
    .match(/export const VERSION = "([^"]+)"/) || [])[1];
  check("the CLI announces the package version", cliVersion === version, `${cliVersion} vs ${version}`);

  // Every claim-bearing line, with the reason each one is a claim.
  const claims = [
    [/^\$ npm view cacheproof@([0-9][^ ]*) /gm, "npm view command"],
    [/^\$ npm pack cacheproof@([0-9][^ ]*) /gm, "npm pack command"],
    [/npm view cacheproof@([0-9][^ ]*) dist/g, "npm view command"],
    [/^Published on npm[^\n]*/gm, "install sentence"],
    [/git checkout v([0-9][^\s]*) /gm, "CI checkout tag"],
    [/(?:^|\s)cacheproof ([0-9]+\.[0-9]+\.[0-9]+) — /gm, "transcript banner"],
  ];
  const wrong = [];
  for (const [pattern, label] of claims) {
    for (const match of readme.matchAll(pattern)) {
      const found = match[1];
      if (label === "transcript banner" && !found) continue;
      if (found && found !== version) wrong.push(`${label}: "${found}" (README) != ${version} (package.json)`);
      if (!found && label === "install sentence" && !readme.match(/Published on npm[^\n]*`0\.|Published on npm[^\n]*— \*\*`([0-9.]+)`/)) {
        wrong.push("install sentence names no version");
      }
    }
  }
  check("every README version claim equals package.json", wrong.length === 0, wrong.slice(0, 5).join(" | "));

  // The install sentence must name a version at all, and it must be the live one.
  const install = (readme.match(/^Published on npm[^\n]*$/m) || [""])[0];
  check("the install sentence names the current release", install.includes(`\`${version}\``),
    install.slice(0, 120));

  // A deliberate exclusion, stated rather than silently skipped: a CAPTURED
  // response header (`x-cacheproof-version: 0.2.0`) records the version that
  // produced it, and rewriting it to the current version would falsify evidence.
  // It is therefore not covered by the claim scan above. An earlier version of
  // this file asserted something about those lines that was satisfied by `|| true`
  // — a check that could not fail. It is deleted rather than kept for the look.

  // No forward-reference to an unpublished version.
  const published = version;
  const nextPatch = `${published.split(".").slice(0, 2).join(".")}.${Number(published.split(".")[2]) + 1}`;
  check(`the README does not name the unreleased ${nextPatch}`,
    !new RegExp(`\\b${nextPatch.replace(/\./g, "\\.")}\\b`).test(readme.slice(0, 2000)),
    `found ${nextPatch} in the first 2000 chars`);

  // Item 4: the transcript claims to be real output, so it must carry the current
  // qualifier and not the stale bare form.
  check("the README transcript carries the scoped noun", /prefill cost at 18420 calls/.test(readme),
    "no 'prefill cost at 18420 calls'");
  check("and not the stale bare form it replaced", !/[^t] at 18420 calls:/.test(readme),
    "stale 'at 18420 calls:' present");
  check("and states the omission", /output tokens are not included/.test(readme), "no omission line");
}

section("README examples against the PUBLISHED tarball");

{
  // The suite has always run the README examples against dist/, which is why it
  // could not see that the front page exits 2 for a reader on npm: dist/ carries
  // the current rate table, the published tarball carries an older one. Same
  // instrument Iris used on the wedge — unpack what npm serves and run it.
  const fs = require("fs");
  const os = require("os");
  const { spawnSync } = require("child_process");

  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const marker = readme.match(/<!--\s*cacheproof-examples:\s*([^>]*?)-->/);
  check("README declares what its examples need", Boolean(marker), "no cacheproof-examples marker");

  const meta = {};
  if (marker) {
    for (const pair of marker[1].trim().split(/\s+/)) {
      const [k, v] = pair.split("=");
      if (k && v) meta[k] = v;
    }
  }
  check("the marker names a minimum version", Boolean(meta.min), JSON.stringify(meta));
  check("the marker names the release it was verified against", Boolean(meta.verified), JSON.stringify(meta));
  check("the marker names the date of that verification", Boolean(meta.date), JSON.stringify(meta));
  // The prose and the marker are two statements of one fact, and nothing compared them:
  // the README claimed verification of 0.3.2 on a date before 0.3.2 existed.
  // One place writes the version down, and nothing else may. The banner introduced a
  // 0.3.2 install as "v0.2.0" for two releases because five files each had their own copy.
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  const versionSrc = fs.readFileSync(path.join(ROOT, "src/version.ts"), "utf8");
  const declared = (versionSrc.match(/export const VERSION = "([^"]+)"/) || [])[1];
  check("the shipped version is written in exactly one place and matches package.json",
    declared === pkgVersion, `src/version.ts says ${declared}, package.json says ${pkgVersion}`);

  const strays = [];
  for (const file of fs.readdirSync(path.join(ROOT, "src"), { recursive: true })) {
    const f = String(file);
    if (!/\.ts$/.test(f) || f.endsWith("version.ts")) continue;
    const text = fs.readFileSync(path.join(ROOT, "src", f), "utf8");
    text.split("\n").forEach((line, i) => {
      const t = line.trim();
      // a comment describing history ("v0.1.0 shipped this key") is not a version claim
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
      if (/["'`]v?\d+\.\d+\.\d+["'`]|v\d+\.\d+\.\d+/.test(line)) {
        strays.push(`src/${f}:${i + 1}| ${t.slice(0, 80)}`);
      }
    });
  }
  check("no other file under src/ carries its own version literal",
    strays.length === 0, strays.slice(0, 4).join(" | "));

  // A release record is a set of claims like any other. "Shipped work filed as
  // unreleased" and "unreleased work filed as shipped" are the same defect in opposite
  // directions, and both shipped inside the package, because CHANGELOG.md is in `files`.
  // So each versioned section declares its publish commit and each bullet declares the
  // commit that made it; a bullet whose commit is not an ancestor of the release it sits
  // under is a claim that version does not contain.
  const changelog = fs.readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8");
  const isAncestor = (a, b) => {
    try { execFileSync("git", ["merge-base", "--is-ancestor", a, b], { cwd: ROOT, stdio: "ignore" }); return true; }
    catch { return false; }
  };
  const clBad = [];
  const blocks = changelog.split(/^## /m).slice(1);
  for (const block of blocks) {
    const title = block.split("\n")[0].trim();
    const versioned = /^\d+\.\d+\.\d+/.test(title);
    const ships = (block.match(/<!--\s*ships:\s*([0-9a-f]{7,40})\s*-->/) || [])[1];
    // Enforced from 0.3.0 forward, the releases this record can still be checked against:
    // inventing a publish commit for 0.1.0 would be the same class of false claim.
    const vm = title.match(/^(\d+)\.(\d+)\.(\d+)/);
    const enforced = vm && (+vm[1] > 0 || +vm[2] > 3 || (+vm[2] === 3 && +vm[3] >= 0));
    if (versioned && !enforced) continue;
    if (versioned && !ships) { clBad.push(`${title}: no <!-- ships: SHA --> marker`); continue; }
    if (!versioned && ships) { clBad.push(`${title}: an unversioned section declares a ship commit`); continue; }
    if (!versioned) continue;
    if (!isAncestor(ships, "HEAD")) { clBad.push(`${title}: ships ${ships}, which is not an ancestor of HEAD`); continue; }
    // Annotation became mandatory at 0.3.1 — the first release whose record was machine-
    // checked. Sections before that are still ancestry-checked for any bullet that does
    // declare a commit; reconstructing a `by:` for every 0.3.0 bullet would be invented
    // history, which is the thing this guard exists to prevent.
    const strict = isAncestor("cbc6636", ships);
    for (const line of block.split("\n")) {
      if (!/^- /.test(line)) continue;
      const by = (line.match(/<!--\s*by:\s*([0-9a-f]{7,40})\s*-->/) || [])[1];
      if (!by) { if (strict) clBad.push(`${title}: a bullet declares no <!-- by: SHA --> — ${line.slice(0, 60)}`); continue; }
      if (!isAncestor(by, ships)) {
        clBad.push(`${title}: claims ${by}, which ${ships} does not contain — ${line.slice(0, 60)}`);
      }
    }
  }
  check("a version section claims only changes that version shipped",
    clBad.length === 0, clBad.slice(0, 4).join(" | "));

  check("the prose names the release and date the marker records",
    readme.includes(`cacheproof@${meta.verified}`) && readme.includes(`**${meta.date}**`),
    `marker says ${meta.verified} on ${meta.date}; prose names neither together`);

  check("the marker states the expected behaviour on that release",
    ["exit2", "exit0", "not-exit2"].includes(meta["expect-on-verified"]), meta["expect-on-verified"]);
  check("and the requirement is VISIBLE prose, not only a comment",
    /Version requirement/.test(readme) && readme.includes(`cacheproof@${meta.verified || "0.3.0"}`),
    "reader would not see it");

  // Transcript freshness: README claims to show real CLI output, so guard against
  // the stale bare `at 18420 calls:` phrasing returning without `prefill cost`.
  check(
    "README transcript uses current 'prefill cost at 18420 calls:' phrasing",
    readme.includes("prefill cost at 18420 calls:"),
    "missing 'prefill cost at 18420 calls:'",
  );
  check(
    "README transcript does not carry stale bare 'at 18420 calls:' without 'prefill cost'",
    !/(?<!prefill cost )at 18420 calls:/.test(readme),
    "found stale bare 'at 18420 calls:'",
  );

  // Every runnable example: the command line from README, reduced to argv.
  const examples = [];
  let inFence = false;
  readme.split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) { inFence = !inFence; return; }
    const isRunStep = /^\s*(?:-\s*)?run:\s/.test(line);
    if (!inFence && !isRunStep) return;
    if (trimmed.startsWith("#") || /\bwithout\b/i.test(line)) return;
    const m = line.match(/(?:npx\s+(?:--yes\s+)?)?cacheproof\s+((?:check|price)\b.*)$/);
    if (!m) return;
    const argv = m[1].replace(/\s+#.*$/, "").trim().split(/\s+/);
    // A positional is an argument that is neither a flag nor a flag's VALUE. The
    // value list is explicit because treating "claude-sonnet-5-5" as a filename
    // made every example look unrunnable and the check silently passed nothing.
    const VALUE_FLAGS = new Set(["--provider", "--model", "--rates", "--max-miss-multiple",
      "--calls", "--tokens-prefix", "--tokens-total", "--port", "--upstream",
      "--baseline", "--write-baseline"]);
    const positional = [];
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (VALUE_FLAGS.has(token)) { i += 1; continue; }
      if (token.startsWith("-")) continue;
      positional.push(token);
    }
    const missing = positional.filter((a) => !fs.existsSync(path.join(ROOT, a)));
    examples.push({ line: trimmed, argv, runnable: missing.length === 0, missing });
  });

  check("README yields examples to run", examples.length > 0, "none found");
  const runnable = examples.filter((e) => e.runnable);
  check("at least the headline example is runnable from the repo",
    runnable.length >= 1, `${runnable.length} of ${examples.length}`);

  // 1. Against THIS build no example may exit 2. Exit 0 and exit 1 are both real
  // answers — the headline example deliberately demonstrates a gate firing on a
  // broken prefix, so demanding 0 would force the docs to show something safer
  // and less true. Exit 2 is the one that means "I could not do the job".
  const selfFailures = runnable.filter(
    (e) => spawnSync(process.execPath, [CLI, ...e.argv], { encoding: "utf8" }).status === 2,
  );
  check("no runnable README example exits 2 on this build", selfFailures.length === 0,
    selfFailures.map((e) => e.line).join(" | "));

  // 2. Against the PUBLISHED tarball the behaviour must match what the README says.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-published-"));
  const ver = meta.verified || "0.2.0";
  let tarball = path.join(ROOT, `cacheproof-${ver}.tgz`);
  let unavailable = "";
  if (!fs.existsSync(tarball)) {
    // --prefer-online for the same reason the runbook now uses it: a cached
    // answer would let this instrument pass against a registry it never reached.
    const pack = spawnSync("npm", ["pack", `cacheproof@${ver}`, "--prefer-online", "--pack-destination", tmp],
      { encoding: "utf8" });
    if (pack.status !== 0) unavailable = `${pack.stderr || ""}\n${pack.stdout || ""}`;
    else tarball = path.join(tmp, `cacheproof-${ver}.tgz`);
  }
  if (unavailable) {
    // A cause TOKEN, not a log path. The old check asserted `reason.length > 0`,
    // which npm's "A complete log of this run can be found in: /home/…" satisfies
    // while telling a reader nothing. If npm's wording changes, this goes red —
    // which is the point: the reason has to stay a reason.
    const KNOWN_CAUSES = ["E404", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT",
      "ENETUNREACH", "E403", "ECONNRESET"];
    const cause = KNOWN_CAUSES.find((code) => new RegExp(`\\b${code}\\b`).test(unavailable));
    check(`the skip cause for cacheproof@${ver} is a known error token, not a log path`,
      Boolean(cause), `no known cause token in: ${unavailable.replace(/\s+/g, " ").trim().slice(0, 160)}`);
    skip(`published-tarball instrument (cacheproof@${ver})`, `cannot obtain the tarball: ${cause || "unrecognised npm failure"}`,
      { mandatory: true });
  } else {
    const unpack = path.join(tmp, "unpacked");
    fs.mkdirSync(unpack, { recursive: true });
    const untar = spawnSync("tar", ["xzf", tarball, "-C", unpack], { encoding: "utf8" });
    check(`cacheproof@${ver} unpacks`, untar.status === 0, untar.stderr);
    const publishedCli = path.join(unpack, "package", "dist", "cli.js");
    check(`cacheproof@${ver} ships a cli`, fs.existsSync(publishedCli), publishedCli);

    if (fs.existsSync(publishedCli)) {
      const expectMode = meta["expect-on-verified"];
      const matchesExpectation = (status, mode) => {
        if (mode === "not-exit2") return status !== 2;
        if (mode === "exit2") return status === 2;
        if (mode === "exit0") return status === 0;
        return false;
      };
      // Verify both exit2 and not-exit2 semantics stay intact regardless of which token README currently uses.
      check("not-exit2 accepts exit 0 and 1 and rejects exit 2",
        matchesExpectation(0, "not-exit2") && matchesExpectation(1, "not-exit2") && !matchesExpectation(2, "not-exit2"),
        "not-exit2 matcher broken");
      check("exit2 accepts exit 2 and rejects exit 0 and 1",
        matchesExpectation(2, "exit2") && !matchesExpectation(0, "exit2") && !matchesExpectation(1, "exit2"),
        "exit2 matcher broken");

      const wrong = [];
      for (const e of runnable) {
        const out = spawnSync(process.execPath, [publishedCli, ...e.argv], { encoding: "utf8" });
        if (!matchesExpectation(out.status, expectMode)) {
          wrong.push(`${e.line} -> exit ${out.status}, README says ${expectMode}`);
        }
      }
      check(`every README example behaves on cacheproof@${ver} as the README states (${expectMode})`,
        wrong.length === 0, wrong.join(" | "));
      const publishedModels = JSON.stringify(
        JSON.parse(fs.readFileSync(path.join(unpack, "package", "rates", "rates.json"), "utf8")).providers.anthropic.models
      );
      check(`the published table matches README expectation (${expectMode}) on cacheproof@${ver}`,
        expectMode === "exit2" ? !publishedModels.includes("claude-sonnet-5-5") : publishedModels.includes("claude-sonnet-5-5"),
        "published table disagrees with README expectation");
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
}

section("baseline wedge");

{
  const fs = require("fs");
  const os = require("os");
  const { spawnSync } = require("child_process");
  // `run()` drops stderr on success; a diagnostic that only appears on stderr
  // still has to be assertable, or "it says what it wrote" is untested.
  const runCapture = (args) => {
    const out = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
    return { code: out.status, stdout: out.stdout || "", stderr: out.stderr || "" };
  };
  const FIX = path.join(ROOT, "test", "baseline-fixtures");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-baseline-"));
  const baseFile = path.join(tmp, "baseline.json");
  const fx = (name) => path.join(FIX, name);

  // Every fixture names its model explicitly: a fixture that leans on
  // rates.json's default is pinned to whatever that default happens to be.
  for (const name of ["a.json", "b.json", "a-later.json", "tools-a.json", "tools-b.json"]) {
    const parsed = JSON.parse(fs.readFileSync(fx(name), "utf8"));
    check(
      `fixture ${name} names its model`,
      typeof parsed.model === "string" && parsed.model.length > 0,
      parsed.model,
    );
  }

  const author = runCapture(["check", fx("a.json"), fx("b.json"), "--write-baseline", baseFile]);
  check("--write-baseline exits 0", author.code === 0, `exit ${author.code}`);
  check("--write-baseline says what it wrote", /wrote 1 finding/.test(author.stderr), author.stderr);
  const authored = JSON.parse(fs.readFileSync(baseFile, "utf8"));
  check("baseline names the tool", authored.tool === "cacheproof", String(authored.tool));
  check("baseline is versioned", typeof authored.baseline_version === "number", String(authored.baseline_version));
  const keys = Object.keys(authored.findings);
  check("baseline records the finding", keys.length === 1, keys.join(","));
  check(
    "baseline key is rule + path, never the byte offset",
    keys.length === 1 && /^[a-z-]+\|[^|]+$/.test(keys[0]),
    keys[0],
  );
  check("baseline key carries no value shape", !keys[0].includes("->"), keys[0]);

  // KNOWN — the same rule at the same path, different content.
  const known = run(["check", fx("a.json"), fx("a-later.json"), "--baseline", baseFile, "--fail-on-new-miss"]);
  check("a KNOWN finding cannot fail the run", known.code === 0, `exit ${known.code}`);
  check("known verdict is stated", /baseline: KNOWN/.test(known.stdout), known.stdout.split("\n").find((l) => l.startsWith("baseline")));

  // NEW — a different rule that the baseline has never seen.
  const fresh = run(["check", fx("tools-a.json"), fx("tools-b.json"), "--baseline", baseFile, "--fail-on-new-miss"]);
  check("a NEW finding exits 1", fresh.code === 1, `exit ${fresh.code}`);
  check("new verdict is stated", /baseline: NEW/.test(fresh.stdout), fresh.stdout.split("\n").find((l) => l.startsWith("baseline")));

  // CLEAN — nothing broke, so there is nothing to compare.
  const clean = run(["check", fx("a.json"), fx("a.json"), "--baseline", baseFile, "--fail-on-new-miss"]);
  check("a clean run exits 0 under the baseline gate", clean.code === 0, `exit ${clean.code}`);

  // The same defect the baseline already knows, WITHOUT the flag, still gates on
  // --max-miss-multiple: a baseline is opt-in, never a silent loosening.
  const ungated = run(["check", fx("a.json"), fx("a-later.json"), "--baseline", baseFile]);
  check("known findings still exit 1 without --fail-on-new-miss", ungated.code === 1, `exit ${ungated.code}`);

  // ERROR paths — all exit 2, all named.
  const badInput = run(["check", fx("not-json.json"), fx("b.json"), "--baseline", baseFile, "--fail-on-new-miss"]);
  check("bad input exits 2 under the baseline gate", badInput.code === 2, `exit ${badInput.code}`);

  const missing = run(["check", fx("a.json"), fx("b.json"), "--baseline", path.join(tmp, "nope.json"), "--fail-on-new-miss"]);
  check("a missing baseline exits 2", missing.code === 2, `exit ${missing.code}`);
  check("a missing baseline is named, not guessed", /cannot read baseline/.test(missing.stderr), missing.stderr);

  const noBaseline = run(["check", fx("a.json"), fx("b.json"), "--fail-on-new-miss"]);
  check("--fail-on-new-miss without --baseline exits 2", noBaseline.code === 2, `exit ${noBaseline.code}`);
  check("and says why", /needs --baseline/.test(noBaseline.stderr), noBaseline.stderr);

  const both = run(["check", fx("a.json"), fx("b.json"), "--baseline", baseFile, "--write-baseline", baseFile]);
  check("--baseline with --write-baseline exits 2", both.code === 2, `exit ${both.code}`);

  const onDiff = run(["diff", fx("a.json"), fx("b.json"), "--baseline", baseFile]);
  check("--baseline on diff exits 2", onDiff.code === 2, `exit ${onDiff.code}`);

  // Machine-readable: the status must be in --json, not only in prose.
  const jsonRun = run(["check", fx("a.json"), fx("a-later.json"), "--baseline", baseFile, "--fail-on-new-miss", "--json"]);
  let jsonDoc = null;
  try { jsonDoc = JSON.parse(jsonRun.stdout); } catch { jsonDoc = null; }
  check("--json carries baseline.status", jsonDoc && jsonDoc.baseline && jsonDoc.baseline.status === "known",
    jsonDoc && jsonDoc.baseline ? jsonDoc.baseline.status : "absent");
  check("--json carries the baseline key", jsonDoc && jsonDoc.baseline && typeof jsonDoc.baseline.key === "string",
    jsonDoc && jsonDoc.baseline ? String(jsonDoc.baseline.key) : "absent");

  // A newer baseline_version is refused rather than half-understood.
  const future = path.join(tmp, "future.json");
  fs.writeFileSync(future, JSON.stringify({ tool: "cacheproof", baseline_version: 99, findings: {} }));
  const tooNew = run(["check", fx("a.json"), fx("b.json"), "--baseline", future, "--fail-on-new-miss"]);
  check("a future baseline_version exits 2", tooNew.code === 2, `exit ${tooNew.code}`);

  // shapeOf correctness: matches documented timestamp shape and does not collide past char 60.
  const { shapeOf } = require(path.join(ROOT, "dist", "baseline.js"));
  check(
    "shapeOf matches documented ISO-8601 timestamp output",
    shapeOf("2026-12-03T09:15:00Z") === "#-#-#A#:#:#A",
    shapeOf("2026-12-03T09:15:00Z"),
  );
  const s100 = "g1".repeat(50);
  const s101 = "g1".repeat(50) + "g";
  check(
    "shapeOf does not conflate 100-char and 101-char shapes past the 60-char cap",
    shapeOf(s100) !== shapeOf(s101),
    `${shapeOf(s100)} === ${shapeOf(s101)}`,
  );
  const d1 = "g1".repeat(40) + "!";
  const d2 = "g1".repeat(40) + "?";
  check(
    "shapeOf distinguishes equal-length shapes differing past char 60",
    shapeOf(d1) !== shapeOf(d2),
    `${shapeOf(d1)} === ${shapeOf(d2)}`,
  );

  fs.rmSync(tmp, { recursive: true, force: true });
}

section("action entry point");

{
  const fs = require("fs");
  const os = require("os");
  const { spawnSync } = require("child_process");
  const FIX = path.join(ROOT, "test", "baseline-fixtures");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-action-"));
  const baseline = path.join(tmp, "baseline.json");
  const script = path.join(ROOT, "scripts", "action-run.sh");

  const wrapper = path.join(tmp, "cacheproof-wrapper.sh");
  fs.writeFileSync(
    wrapper,
    `#!/usr/bin/env bash\nexec "${process.execPath}" "${CLI}" "$@"\n`,
    { mode: 0o755 },
  );

  const runAction = (env) =>
    spawnSync("bash", [script], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        // The action calls a released version in CI; locally it calls this build.
        // A wrapper with no spaces in its path: the repo path here contains one,
        // and a CI runner's `npx --yes cacheproof@latest` does not.
        CP_COMMAND: wrapper,
        CP_BASELINE: baseline,
        CP_OUTPUT: path.join(tmp, "report.json"),
        ...env,
      },
    });

  // 1. First run with no baseline: refuse rather than silently pass.
  const noBaseline = runAction({ CP_BEFORE: path.join(FIX, "a.json"), CP_AFTER: path.join(FIX, "b.json") });
  check("action: no baseline exits 2", noBaseline.status === 2, `exit ${noBaseline.status}`);
  check("action: says how to create one", /update-baseline: true/.test(noBaseline.stderr), noBaseline.stderr.trim());

  // 2. Record the baseline.
  const record = runAction({
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "b.json"),
    CP_UPDATE_BASELINE: "true",
  });
  check("action: update-baseline exits 0", record.status === 0, `exit ${record.status}`);
  check("action: update-baseline writes the file", fs.existsSync(baseline), "missing");
  // The child writes the baseline; if it refused (exit 2, e.g. a flag its COMMAND_FLAGS row no
  // longer declares), there is no file and a bare read+parse kills the run with ENOENT instead of
  // failing these pins. Same rule as the stdout parses: read under try, fail by name.
  let recorded = null;
  try { recorded = JSON.parse(fs.readFileSync(baseline, "utf8")); } catch { recorded = null; }
  check("action: update-baseline leaves a readable baseline document", recorded !== null,
    `exit ${record.status} · stdout ${excerpt(record.stdout)} · stderr ${excerpt(record.stderr)}`);
  check("action: recorded baseline holds the finding",
    Boolean(recorded && recorded.findings) && Object.keys(recorded.findings).length === 1,
    recorded && recorded.findings ? String(Object.keys(recorded.findings).length) : "no document");

  // 3. Known finding: pass, and say so.
  const known = runAction({ CP_BEFORE: path.join(FIX, "a.json"), CP_AFTER: path.join(FIX, "a-later.json") });
  check("action: a known miss exits 0", known.status === 0, `exit ${known.status}`);
  check("action: names it known", /known and recorded/.test(known.stdout), known.stdout.trim());

  // 4. New finding: fail, with an annotation a reviewer can see.
  const fresh = runAction({ CP_BEFORE: path.join(FIX, "tools-a.json"), CP_AFTER: path.join(FIX, "tools-b.json") });
  check("action: a new miss exits 1", fresh.status === 1, `exit ${fresh.status}`);
  check("action: annotates the failure", /::error::/.test(fresh.stdout), fresh.stdout.trim());

  // 5. The report is written even when the gate fails — evidence survives the red.
  let report = null;
  try { report = JSON.parse(fs.readFileSync(path.join(tmp, "report.json"), "utf8")); } catch { report = null; }
  check("action: the run leaves a readable report document", report !== null,
    `exit ${fresh.status} · stdout ${excerpt(fresh.stdout)} · stderr ${excerpt(fresh.stderr)}`);
  check("action: report survives a failing run", report && report.baseline && report.baseline.status === "new",
    report && report.baseline ? report.baseline.status : "absent");

  // 5c. A command that runs but whose --help fails is BROKEN, not old. Reporting
  // it as "too old to gate" would be a failure wearing a friendlier diagnosis.
  const brokenBuild = path.join(tmp, "broken-cacheproof.sh");
  fs.writeFileSync(
    brokenBuild,
    "#!/usr/bin/env bash\n" +
      'if [ "$1" = "--help" ]; then echo "MODULE_NOT_FOUND" >&2; exit 1; fi\n' +
      "exit 2\n",
    { mode: 0o755 },
  );
  const broken = runAction({
    CP_COMMAND: brokenBuild,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "b.json"),
  });
  check("action: a broken install exits 2", broken.status === 2, `exit ${broken.status}`);
  check(
    "action: a broken install is not reported as merely old",
    /installation is broken|help failed/.test(broken.stdout + broken.stderr) &&
      !/too old to gate/.test(broken.stdout + broken.stderr),
    (broken.stdout + broken.stderr).trim(),
  );

  // 5b. A cacheproof WITHOUT --baseline must not look like a working gate. The
  // stub below is the shape of 0.2.0: help that omits the flag, and exit 2 on an
  // option it does not know — which a caller cannot tell from "your change broke
  // the cache". The guard has to name the real problem instead.
  const oldBuild = path.join(tmp, "old-cacheproof.sh");
  fs.writeFileSync(
    oldBuild,
    "#!/usr/bin/env bash\n" +
      'if [ "$1" = "--help" ]; then echo "cacheproof 0.2.0 — check <a> <b>"; exit 0; fi\n' +
      'echo "cacheproof: unknown option" >&2\nexit 2\n',
    { mode: 0o755 },
  );
  const stale = runAction({
    CP_COMMAND: oldBuild,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "b.json"),
  });
  check("action: a build without --baseline exits 2", stale.status === 2, `exit ${stale.status}`);
  check(
    "action: names the missing capability, not the user's diff",
    /does not support --baseline/.test(stale.stderr),
    stale.stderr.trim(),
  );
  check("action: annotates the capability failure", /::error::/.test(stale.stdout), stale.stdout.trim());

  // 6. Bad input under the action still exits 2, not 1: cannot-decide never reads as a regression,
  //    and exit 2 must preserve status="error" + emit ::error:: even if a stale report was present.
  const badGhOut = path.join(tmp, "bad-gh-output.txt");
  fs.writeFileSync(path.join(tmp, "report.json"), JSON.stringify({ clean: true }), "utf8");
  const bad = runAction({
    CP_BEFORE: path.join(FIX, "not-json.json"),
    CP_AFTER: path.join(FIX, "b.json"),
    GITHUB_OUTPUT: badGhOut,
  });
  check("action: bad input exits 2", bad.status === 2, `exit ${bad.status}`);
  check("action: bad input (exit 2) emits ::error:: annotation", /::error::/.test(bad.stdout), bad.stdout.trim());
  // The GITHUB_OUTPUT file is written by the action script; a script that bailed before the
  // coverage block leaves no file. Read under try so the run fails these pins by name.
  let badOutText = "";
  try { badOutText = fs.readFileSync(badGhOut, "utf8"); } catch { badOutText = ""; }
  check("action: exit 2 keeps status=error", /^status=error$/m.test(badOutText),
    badOutText.trim() || `no GITHUB_OUTPUT document · exit ${bad.status} · stdout ${excerpt(bad.stdout)} · stderr ${excerpt(bad.stderr)}`);

  // 7. CP_COMMAND with quoted spaces (`node "/path with spaces/cli.js"`) and single executable with spaces both work.
  const spacedDir = path.join(tmp, "dir with spaces");
  fs.mkdirSync(spacedDir, { recursive: true });
  const spacedCli = path.join(spacedDir, "cli.js");
  fs.symlinkSync(CLI, spacedCli);
  const spacedRun = runAction({
    CP_COMMAND: `${process.execPath} "${spacedCli}"`,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "a-later.json"),
  });
  check("action: node with quoted space path exits 0", spacedRun.status === 0, `exit ${spacedRun.status} ${spacedRun.stderr.trim()}`);
  check("action: node with quoted space path reports known", /known and recorded/.test(spacedRun.stdout), spacedRun.stdout.trim());

  const spacedExec = path.join(spacedDir, "cacheproof exec");
  fs.writeFileSync(
    spacedExec,
    `#!/usr/bin/env bash\nexec "${process.execPath}" "${CLI}" "$@"\n`,
    { mode: 0o755 },
  );
  const spacedExecRun = runAction({
    CP_COMMAND: spacedExec,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "a-later.json"),
  });
  check("action: single executable path with spaces exits 0", spacedExecRun.status === 0, `exit ${spacedExecRun.status} ${spacedExecRun.stderr.trim()}`);

  // 7b. The measured flake, made deterministic. When --help is larger than one pipe
  // buffer and the flag is early, `printf … | grep -q` ALWAYS ends in printf=141
  // (SIGPIPE: grep -q returns at its first match and closes the read end) while grep
  // is 0 — 20 of 20 sampled runs. Under `set -o pipefail` that 141 is the pipeline's
  // status, so the guard inverted and told a CORRECT build it was "too old to gate".
  // Measured on the shipped 3 388-byte help text: 7 of 5000 guard executions under
  // load, which is the 1-in-4 full-suite red this pin exists to keep from returning.
  const bigEarlyBuild = path.join(tmp, "big-help-early-cacheproof.sh");
  fs.writeFileSync(
    bigEarlyBuild,
    "#!/usr/bin/env bash\n" +
      'if [ "$1" = "--help" ]; then\n' +
      '  echo "  --baseline <file>   compare against a recorded baseline"\n' +
      '  for i in $(seq 1 3000); do echo "usage line $i — filler text that pushes this document past a pipe buffer"; done\n' +
      "  exit 0\n" +
      "fi\n" +
      "exit 0\n",
    { mode: 0o755 },
  );
  const bigEarly = runAction({
    CP_COMMAND: bigEarlyBuild,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "b.json"),
  });
  check(
    "action: a --help past one pipe buffer, flag early, still clears the guard",
    bigEarly.status === 0 && !/too old to gate/.test(bigEarly.stdout + bigEarly.stderr),
    `exit ${bigEarly.status} ${bigEarly.stderr.trim()}`,
  );

  // 7b2. The capability decision must not be delegated to a pipeline to grep either.
  // A grep that refuses to read stdin and exits 1 decides nothing here: the same
  // hostile PATH is used for the good build and the old one, so the pair cannot both
  // pass by loosening the guard — the good build must pass, the old one must still
  // be refused.
  const hostileBin = path.join(tmp, "hostile-bin");
  fs.mkdirSync(hostileBin, { recursive: true });
  fs.writeFileSync(path.join(hostileBin, "grep"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
  const hostilePath = `${hostileBin}:${process.env.PATH}`;
  const goodUnderHostileGrep = runAction({
    PATH: hostilePath,
    CP_COMMAND: `${process.execPath} "${spacedCli}"`,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "a-later.json"),
  });
  check(
    "action: a build with --baseline passes the guard whatever grep does",
    goodUnderHostileGrep.status === 0 && /known and recorded/.test(goodUnderHostileGrep.stdout),
    `exit ${goodUnderHostileGrep.status} ${goodUnderHostileGrep.stderr.trim()}`,
  );
  const oldUnderHostileGrep = runAction({
    PATH: hostilePath,
    CP_COMMAND: oldBuild,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "b.json"),
  });
  check(
    "action: and a build without --baseline is still refused whatever grep does",
    oldUnderHostileGrep.status === 2 && /does not support --baseline/.test(oldUnderHostileGrep.stderr),
    `exit ${oldUnderHostileGrep.status} ${oldUnderHostileGrep.stderr.trim()}`,
  );
  // The refusal carries the size of what --help produced, so a short read reads as a
  // read problem and not as a version fact.
  check(
    "action: the capability refusal says how much --help produced",
    /--help produced \d+ bytes/.test(oldUnderHostileGrep.stderr),
    oldUnderHostileGrep.stderr.trim(),
  );

  // 7c. An install whose --help prints nothing is BROKEN, not old — same rule as 5c,
  // for the empty read rather than the failing exit. Silence is not evidence of age.
  const silentBuild = path.join(tmp, "silent-cacheproof.sh");
  fs.writeFileSync(
    silentBuild,
    "#!/usr/bin/env bash\n" + 'if [ "$1" = "--help" ]; then exit 0; fi\n' + "exit 2\n",
    { mode: 0o755 },
  );
  const silent = runAction({
    CP_COMMAND: silentBuild,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "b.json"),
  });
  check("action: a silent --help exits 2", silent.status === 2, `exit ${silent.status}`);
  check(
    "action: a silent --help is reported as broken, not as merely old",
    /printed no text|printed nothing/.test(silent.stdout + silent.stderr) &&
      !/too old to gate/.test(silent.stdout + silent.stderr),
    (silent.stdout + silent.stderr).trim(),
  );

  // 7d. The whole --help document is read, not its first buffer: a build whose flag is
  // the LAST thing it prints must still pass the guard. This is the truncation pin the
  // guard's own input deserves — 200 KB of text with --baseline at the end.
  const bigHelpBuild = path.join(tmp, "big-help-cacheproof.sh");
  fs.writeFileSync(
    bigHelpBuild,
    "#!/usr/bin/env bash\n" +
      'if [ "$1" = "--help" ]; then\n' +
      '  for i in $(seq 1 4000); do echo "usage line $i — filler text for the tail pin"; done\n' +
      '  echo "  --baseline <file>   compare against a recorded baseline"\n' +
      "  exit 0\n" +
      "fi\n" +
      "exit 0\n",
    { mode: 0o755 },
  );
  const bigHelp = runAction({
    CP_COMMAND: bigHelpBuild,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "b.json"),
  });
  check(
    "action: a --help whose flag is its last line still clears the guard",
    bigHelp.status === 0 && !/too old to gate/.test(bigHelp.stdout + bigHelp.stderr),
    `exit ${bigHelp.status} ${bigHelp.stderr.trim()}`,
  );

  // 8. Missing CP_COMMAND (127) fails with exit 2 and names the command in ::error::.
  const missingCmd = path.join(tmp, "no such binary");
  const missingRun = runAction({
    CP_COMMAND: `"${missingCmd}"`,
    CP_BEFORE: path.join(FIX, "a.json"),
    CP_AFTER: path.join(FIX, "b.json"),
  });
  check("action: missing CP_COMMAND exits 2", missingRun.status === 2, `exit ${missingRun.status}`);
  check(
    "action: missing CP_COMMAND emits ::error:: naming the command",
    /::error::.*no such binary/.test(missingRun.stdout),
    missingRun.stdout.trim(),
  );

  fs.rmSync(tmp, { recursive: true, force: true });
}

section("README model discipline");

{
  const fs = require("fs");
  // Every `check` / `price` command example in README.md must pass `--model` on the
  // same line so readers never price at an implicit provider default.
  const findMissingModelExamples = (markdown) => {
    const missing = [];
    let inFence = false;
    markdown.split(/\r?\n/).forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("```")) {
        inFence = !inFence;
        return;
      }
      const isYamlRun = /^\s*(?:-\s*)?run:\s/.test(line);
      if (!inFence && !isYamlRun) return;
      if (trimmed.startsWith("#") || /\bwithout\b/i.test(line)) return;
      if (/(?:cacheproof(?:\s+|\/dist\/cli\.js\s+)|dist\/cli\.js\s+)(?:check|price)\b/.test(line)) {
        if (!/--model\b/.test(line)) {
          missing.push(`${idx + 1}: ${trimmed}`);
        }
      }
    });
    return missing;
  };

  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const offenders = findMissingModelExamples(readme);
  check(
    "every README check/price example specifies --model",
    offenders.length === 0,
    offenders.join(" | "),
  );
  check(
    "README model guard catches a check example omitting --model",
    findMissingModelExamples("```bash\ncacheproof check a.json b.json\n```").length === 1,
    "failed to flag unmodelled check",
  );
  check(
    "README model guard catches a price example omitting --model",
    findMissingModelExamples("```bash\ncacheproof price --tokens-prefix 100 --tokens-total 200\n```").length === 1,
    "failed to flag unmodelled price",
  );
}

section("provider usage");

{
  const fs = require("fs");
  const os = require("os");
  const UFIX = path.join(ROOT, "test", "provider-usage");
  const tmpUsage = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-usage-"));

  // 1-4. All committed cap-1/2/3 fixtures: five classes in order, usage.* source paths,
  //      cache-write split, raw usage echo, and cap-3 reconciliation identity.
  const expectedOrder = ["input", "cache-read", "cache-write", "output", "reasoning"];
  const distinctiveByFixture = {
    "cap-1.json": /"list_cost":\s*0\.00045675/,
    "cap-2.json": /"list_cost":\s*0\.00045975/,
    "cap-3.json": /"list_cost":\s*0\.00002698/,
  };

  for (const name of ["cap-1.json", "cap-2.json", "cap-3.json"]) {
    const res = run(["usage", path.join(UFIX, name)]);
    check(`usage ${name} exits 0`, res.code === 0, `exit ${res.code} ${res.stderr.trim()}`);
    check(
      `usage ${name} prints model deepseek-v4.1-flash`,
      /model\s+deepseek-v4\.1-flash/.test(res.stdout),
      res.stdout,
    );
    const classLines = res.stdout
      .split("\n")
      .filter((l) => /^  (input|cache-read|cache-write|output|reasoning)\s+/.test(l));
    const gotOrder = classLines.map((l) => l.trim().split(/\s+/)[0]);
    check(
      `usage ${name} prints all five classes in exact order`,
      JSON.stringify(gotOrder) === JSON.stringify(expectedOrder),
      JSON.stringify(gotOrder),
    );
    check(
      `usage ${name} gives every class line a usage.* source path`,
      classLines.length === 5 && classLines.every((l) => /<- usage\./.test(l)),
      classLines.join(" | "),
    );
    const writeLine = classLines.find((l) => l.trim().startsWith("cache-write")) || "";
    check(
      `usage ${name} shows cache-write 5m/1h split`,
      /cache_write_5m/.test(writeLine) && /cache_write_1h/.test(writeLine),
      writeLine,
    );
    check(
      `usage ${name} echoes raw usage object`,
      /"billing_source":\s*"go"/.test(res.stdout) && distinctiveByFixture[name].test(res.stdout),
      name,
    );
  }

  const cap3 = run(["usage", path.join(UFIX, "cap-3.json")]);
  check(
    "usage cap-3 prints reconciliation 89 + 2944 = 3033",
    /89 \+ 2944 = 3033/.test(cap3.stdout) && /reconciliation: OK/.test(cap3.stdout),
    cap3.stdout,
  );

  // 5. --json output carries per-class { value, source_path, reported } and split.
  const cap3JsonRes = run(["usage", path.join(UFIX, "cap-3.json"), "--json"]);
  check("usage cap-3 --json exits 0", cap3JsonRes.code === 0, cap3JsonRes.stderr.trim());
  // Guarded, same rule: from the 7th site of this class — found by dropping `--json` from
  // `usage`'s COMMAND_FLAGS row, where this bare parse killed the run at exit 1 with no FAIL line.
  let cap3Json = null;
  try { cap3Json = JSON.parse(cap3JsonRes.stdout); } catch { cap3Json = null; }
  check("usage cap-3 --json prints a JSON document", cap3Json !== null,
    `exit ${cap3JsonRes.code} · stdout ${excerpt(cap3JsonRes.stdout)} · stderr ${excerpt(cap3JsonRes.stderr)}`);
  check(
    "usage cap-3 --json has all five classes with value/source_path/reported",
    Boolean(cap3Json && cap3Json.classes) && expectedOrder.every((k) => {
      const c = cap3Json.classes && cap3Json.classes[k];
      return (
        c &&
        typeof c.value === "number" &&
        typeof c.source_path === "string" &&
        c.source_path.startsWith("usage.") &&
        c.reported === true
      );
    }),
    cap3Json && cap3Json.classes ? JSON.stringify(cap3Json.classes) : "no document",
  );
  check(
    "usage cap-3 --json input=89 and cache-read=2944",
    Boolean(cap3Json && cap3Json.classes && cap3Json.classes.input && cap3Json.classes["cache-read"]) &&
      cap3Json.classes.input.value === 89 && cap3Json.classes["cache-read"].value === 2944,
    cap3Json && cap3Json.classes ? JSON.stringify(cap3Json.classes) : "no document",
  );

  // 6. Refusal (exit 2, no partial stdout): missing usage + positive control.
  const noUsageFile = path.join(tmpUsage, "no-usage.json");
  fs.writeFileSync(noUsageFile, JSON.stringify({ id: "resp-1", model: "gpt-4o", choices: [] }));
  const noUsageRes = run(["usage", noUsageFile]);
  check("usage missing usage exits 2", noUsageRes.code === 2, `exit ${noUsageRes.code}`);
  check("usage missing usage prints no token table", noUsageRes.stdout === "", noUsageRes.stdout);
  check(
    "usage missing usage names reason on stderr",
    /missing or non-object "usage"/.test(noUsageRes.stderr),
    noUsageRes.stderr.trim(),
  );

  // Also test multi-file refusal produces zero partial stdout.
  const multiRefusal = run(["usage", path.join(UFIX, "cap-1.json"), noUsageFile]);
  check("usage multi-file refusal exits 2", multiRefusal.code === 2, `exit ${multiRefusal.code}`);
  check("usage multi-file refusal prints no partial stdout", multiRefusal.stdout === "", multiRefusal.stdout);

  // Positive control for missing-usage: valid OpenAI payload exits 0.
  const validOpenAi = path.join(tmpUsage, "openai-valid.json");
  fs.writeFileSync(
    validOpenAi,
    JSON.stringify({
      model: "gpt-6.1-sol",
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 50,
        total_tokens: 1050,
        prompt_tokens_details: { cached_tokens: 400 },
      },
    }),
  );
  const validOpenAiRes = run(["usage", validOpenAi]);
  check("usage positive control (OpenAI) exits 0", validOpenAiRes.code === 0, validOpenAiRes.stderr.trim());
  check(
    "usage OpenAI computes fresh input = prompt_tokens - cached_tokens (600)",
    /input\s+600\s+<- usage\.prompt_tokens - usage\.prompt_tokens_details\.cached_tokens/.test(
      validOpenAiRes.stdout,
    ),
    validOpenAiRes.stdout,
  );

  // 7. Unknown usage shape exits 2 naming why + positive control (Anthropic).
  const unknownShapeFile = path.join(tmpUsage, "unknown-shape.json");
  fs.writeFileSync(unknownShapeFile, JSON.stringify({ model: "custom", usage: { tokens_used: 42 } }));
  const unknownRes = run(["usage", unknownShapeFile]);
  check("usage unknown shape exits 2", unknownRes.code === 2, `exit ${unknownRes.code}`);
  check(
    "usage unknown shape names why on stderr",
    /unknown usage shape/.test(unknownRes.stderr),
    unknownRes.stderr.trim(),
  );

  // Negative/non-integer token value exits 2.
  const badNumFile = path.join(tmpUsage, "bad-num.json");
  fs.writeFileSync(
    badNumFile,
    JSON.stringify({ model: "claude-sonnet-5-5", usage: { input_tokens: -5, output_tokens: 10 } }),
  );
  const badNumRes = run(["usage", badNumFile]);
  check("usage negative token count exits 2", badNumRes.code === 2, `exit ${badNumRes.code}`);
  check("usage negative token prints no partial stdout", badNumRes.stdout === "", badNumRes.stdout);

  // 8. Unreported classes print "-" and are listed as not reported, never 0 (Anthropic & OpenAI).
  const anthropicFile = path.join(tmpUsage, "anthropic.json");
  fs.writeFileSync(
    anthropicFile,
    JSON.stringify({
      model: "claude-sonnet-5-5",
      usage: {
        input_tokens: 120,
        cache_read_input_tokens: 800,
        cache_creation_input_tokens: 0,
        output_tokens: 25,
      },
    }),
  );
  const anthRes = run(["usage", anthropicFile]);
  check("usage Anthropic positive control exits 0", anthRes.code === 0, anthRes.stderr.trim());
  check(
    "usage Anthropic prints '-' for unreported reasoning, never 0",
    /^  reasoning\s+-\s+<- not reported$/m.test(anthRes.stdout) &&
      /^not reported: reasoning$/m.test(anthRes.stdout),
    anthRes.stdout,
  );
  const anthJsonRun = run(["usage", anthropicFile, "--json"]);
  let anthJson = null;
  try { anthJson = JSON.parse(anthJsonRun.stdout); } catch { anthJson = null; }
  check(
    "usage Anthropic --json prints a JSON document",
    anthJson !== null,
    `exit ${anthJsonRun.code} · stdout ${excerpt(anthJsonRun.stdout)} · stderr ${excerpt(anthJsonRun.stderr)}`,
  );
  const anthReasoning = anthJson && anthJson.classes ? anthJson.classes.reasoning : null;
  check(
    "usage Anthropic --json marks reasoning reported=false, value=null",
    Boolean(anthReasoning) && anthReasoning.reported === false &&
      anthReasoning.value === null &&
      anthReasoning.source_path === null,
    anthReasoning ? JSON.stringify(anthReasoning) : "no document",
  );

  // Also check OpenAI unreported cache-write + reasoning prints "-" and lists both.
  check(
    "usage OpenAI prints '-' for unreported cache-write and reasoning",
    /^  cache-write\s+-\s+<- not reported$/m.test(validOpenAiRes.stdout) &&
      /^  reasoning\s+-\s+<- not reported$/m.test(validOpenAiRes.stdout) &&
      /^not reported: cache-write, reasoning$/m.test(validOpenAiRes.stdout),
    validOpenAiRes.stdout,
  );

  // 9. Reconciliation mismatch exits 1 loudly.
  const mismatchFile = path.join(tmpUsage, "mismatch.json");
  fs.writeFileSync(
    mismatchFile,
    JSON.stringify({
      model: "deepseek-v4.1-flash",
      usage: {
        prompt_tokens: 3033,
        completion_tokens: 8,
        total_tokens: 3041,
        opencode: {
          tokens: {
            input: 90,
            output: 8,
            reasoning: 8,
            cache_read: 2944,
            cache_write_5m: 0,
            cache_write_1h: 0,
          },
        },
      },
    }),
  );
  const mismatchRes = run(["usage", mismatchFile]);
  check("usage reconciliation mismatch exits 1", mismatchRes.code === 1, `exit ${mismatchRes.code}`);
  check(
    "usage reconciliation mismatch reports MISMATCH loudly",
    /MISMATCH/.test(mismatchRes.stdout) && /MISMATCH/.test(mismatchRes.stderr),
    `${mismatchRes.stdout} || ${mismatchRes.stderr}`,
  );

  fs.rmSync(tmpUsage, { recursive: true, force: true });
}

section("provider usage pricing");

{
  const fs = require("fs");
  const os = require("os");
  const UFIX = path.join(ROOT, "test", "provider-usage");
  const tmpPriced = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-usage-price-"));

  // 1-5. cap-3 priced against deepseek off-peak rates.
  const cap3Priced = run(["usage", path.join(UFIX, "cap-3.json"), "--price", "--provider", "deepseek"]);
  check("usage cap-3 --price exits 0", cap3Priced.code === 0, `exit ${cap3Priced.code} ${cap3Priced.stderr.trim()}`);
  check(
    "usage cap-3 --price prints input 89 at 0.15/Mtok = 0.000013350",
    /input\s+89\s+0\.15\/Mtok\s+0\.000013350/.test(cap3Priced.stdout),
    cap3Priced.stdout,
  );
  check(
    "usage cap-3 --price prints cache-read 2944 at 0.003/Mtok = 0.000008832",
    /cache-read\s+2944\s+0\.003\/Mtok\s+0\.000008832/.test(cap3Priced.stdout),
    cap3Priced.stdout,
  );
  check(
    "usage cap-3 --price prints output 8 at 0.6/Mtok = 0.000004800",
    /output\s+8\s+0\.6\/Mtok\s+0\.000004800/.test(cap3Priced.stdout),
    cap3Priced.stdout,
  );
  check(
    "usage cap-3 --price prints total 0.000026982 and arithmetic verbatim",
    cap3Priced.stdout.includes("total (off-peak) 0.000026982 USD") &&
      cap3Priced.stdout.includes("= 89×0.15/1e6 + 2944×0.003/1e6 + 8×0.6/1e6"),
    cap3Priced.stdout,
  );
  check(
    "usage cap-3 --price prints both provider figures on one line with ratio and billing_source",
    (() => {
      const line = cap3Priced.stdout.split("\n").find((l) => l.startsWith("costs      ")) ?? "";
      return (
        line.includes("list_cost 0.00002698 reported (list price)") &&
        line.includes("allowance 0.00001619 reported (undefined by provider)") &&
        line.includes("allowance/list 0.600074") &&
        line.includes("billing_source go")
      );
    })(),
    cap3Priced.stdout,
  );
  check(
    "usage cap-3 --price labels allowance undefined by provider and never calls it the cost",
    cap3Priced.stdout.includes("reported (undefined by provider)") &&
      !/allowance[^\n]*\bthe cost is\b/i.test(cap3Priced.stdout),
    cap3Priced.stdout,
  );
  check(
    "usage cap-3 --price scopes 'measured' to the payload and states the 8 dp cause beside the delta",
    cap3Priced.stdout.includes("measured: read from the payload, never what you spent") &&
      cap3Priced.stdout.includes("delta 2.0e-9 vs our listed-price total (provider rounds at 8 dp)"),
    cap3Priced.stdout,
  );
  check(
    "usage cap-3 --price basis says off-peak and names Thu 2026-12-03 13:38:56 UTC",
    /basis\s+off-peak:.*Thu 2026-12-03 13:38:56 UTC/.test(cap3Priced.stdout),
    cap3Priced.stdout,
  );
  check(
    "usage cap-3 --price reasoning says inside output with total_tokens 3041 ==",
    /reasoning is inside output \(total_tokens 3041 == 89 \+ 2944 \+ 0 \+ 8\)/.test(cap3Priced.stdout),
    cap3Priced.stdout,
  );

  // 6. --json carries per-class rates, arithmetic, and total_usd near 2.6982e-5.
  const cap3Json = runJson(["usage", path.join(UFIX, "cap-3.json"), "--price", "--provider", "deepseek"]);
  check("usage cap-3 --price --json exits 0", cap3Json.code === 0, cap3Json.stderr.trim());
  check(
    "usage cap-3 --price --json carries rates_used, arithmetic, and total_usd near 2.6982e-5",
    cap3Json.json &&
      cap3Json.json.pricing &&
      cap3Json.json.pricing.rates_used &&
      cap3Json.json.pricing.rates_used.input.per_mtok === 0.15 &&
      cap3Json.json.pricing.rates_used["cache-read"].per_mtok === 0.003 &&
      cap3Json.json.pricing.rates_used.output.per_mtok === 0.6 &&
      cap3Json.json.pricing.arithmetic === "89×0.15/1e6 + 2944×0.003/1e6 + 8×0.6/1e6" &&
      near(cap3Json.json.pricing.total_usd, 2.6982e-5, 1e-12) &&
      cap3Json.json.pricing.provider_allowance === 0.00001619 &&
      cap3Json.json.pricing.allowance_to_list_ratio === 0.600074 &&
      cap3Json.json.pricing.billing_source === "go" &&
      cap3Json.json.pricing.delta_note === "provider rounds at 8 dp",
    cap3Json.stdout,
  );

  // 7. cap-1 prices to 0.000456750 and cap-2 prices to 0.000459750.
  const cap1Json = runJson(["usage", path.join(UFIX, "cap-1.json"), "--price", "--provider", "deepseek"]);
  const cap2Json = runJson(["usage", path.join(UFIX, "cap-2.json"), "--price", "--provider", "deepseek"]);
  check(
    "usage cap-1 prices to 0.000456750 and cap-2 to 0.000459750",
    cap1Json.json &&
      cap2Json.json &&
      near(cap1Json.json.pricing.total_usd, 0.00045675, 1e-12) &&
      near(cap2Json.json.pricing.total_usd, 0.00045975, 1e-12),
    `${cap1Json.json?.pricing?.total_usd} / ${cap2Json.json?.pricing?.total_usd}`,
  );

  // 7b. Every capture prints the provider's two figures on one line, ratio 0.600000 for cap-1/cap-2.
  const providerFigureCases = [
    ["cap-1.json", cap1Json, "0.00045675", "0.00027405", "0.600000"],
    ["cap-2.json", cap2Json, "0.00045975", "0.00027585", "0.600000"],
    ["cap-3.json", cap3Json, "0.00002698", "0.00001619", "0.600074"],
  ];
  for (const [name, priced, listCost, allowance, ratio] of providerFigureCases) {
    check(
      `usage ${name} --price --json carries both provider figures and their ratio`,
      priced.json?.pricing?.provider_list_cost === Number(listCost) &&
        priced.json?.pricing?.provider_allowance === Number(allowance) &&
        priced.json?.pricing?.allowance_to_list_ratio === Number(ratio) &&
        priced.json?.pricing?.billing_source === "go",
      JSON.stringify(priced.json?.pricing ?? null),
    );
  }
  for (const [name, listCost, allowance, ratio] of [
    ["cap-1.json", "0.00045675", "0.00027405", "0.600000"],
    ["cap-2.json", "0.00045975", "0.00027585", "0.600000"],
  ]) {
    const res = run(["usage", path.join(UFIX, name), "--price", "--provider", "deepseek"]);
    const line = res.stdout.split("\n").find((l) => l.startsWith("costs      ")) ?? "";
    check(
      `usage ${name} --price prints both provider figures on one line`,
      res.code === 0 &&
        line.includes(`list_cost ${listCost} reported (list price)`) &&
        line.includes(`allowance ${allowance} reported (undefined by provider)`) &&
        line.includes(`allowance/list ${ratio}`) &&
        line.includes("billing_source go"),
      line || res.stdout,
    );
  }

  // 7c. The provenance doc must PIN the rates blob the tree actually uses, not merely mention it.
  // The doc legitimately carries several blob hashes (the pin, plus the older blob the captures were
  // taken against), so asserting "the hash appears somewhere" cannot tell a real pin from a leaked
  // hash. Read the pin itself: the FIRST full blob hash after the pin label, within that paragraph.
  const captureDoc = fs.readFileSync(path.join(UFIX, "CAPTURE.md"), "utf8");
  const rateBytes = fs.readFileSync(path.join(ROOT, "rates", "rates.json"));
  const rateBlobSha = require("crypto")
    .createHash("sha1")
    .update(`blob ${rateBytes.length}\0`)
    .update(rateBytes)
    .digest("hex");
  const pinLabel = "**Rate table this fixture is priced against:**";
  const labelAt = captureDoc.indexOf(pinLabel);
  let pinParagraph = "";
  if (labelAt !== -1) {
    const paraStart = labelAt + pinLabel.length;
    const paraEnd = captureDoc.indexOf("\n\n", paraStart);
    pinParagraph = captureDoc.slice(paraStart, paraEnd === -1 ? captureDoc.length : paraEnd);
  }
  const pinnedBlob = (pinParagraph.match(/\b[0-9a-f]{40}\b/) ?? [null])[0];
  check(
    "CAPTURE.md pins the rates.json blob this tree actually uses",
    pinnedBlob === rateBlobSha,
    `expected the first blob hash after "${pinLabel}" to be ${rateBlobSha}, found ${pinnedBlob ?? "no blob hash"}`,
  );

  // 8. Unknown model refuses cleanly: exit 2, names model + known ids, stdout empty.
  const unknownModel = run([
    "usage",
    path.join(UFIX, "cap-3.json"),
    "--price",
    "--provider",
    "deepseek",
    "--model",
    "deepseek-flashh",
  ]);
  check("usage --price unknown model exits 2", unknownModel.code === 2, `exit ${unknownModel.code}`);
  check(
    "usage --price unknown model names model and known ids on stderr with empty stdout",
    unknownModel.stdout === "" &&
      /deepseek-flashh/.test(unknownModel.stderr) &&
      /deepseek-flash/.test(unknownModel.stderr),
    `${unknownModel.stdout} || ${unknownModel.stderr}`,
  );

  // 9. Missing --provider and missing model both refuse (never default).
  const missingProv = run(["usage", path.join(UFIX, "cap-3.json"), "--price"]);
  check(
    "usage --price without --provider exits 2 with named reason",
    missingProv.code === 2 &&
      missingProv.stdout === "" &&
      /usage --price needs --provider/.test(missingProv.stderr),
    `${missingProv.code} ${missingProv.stderr.trim()}`,
  );
  const noModelFile = path.join(tmpPriced, "no-model.json");
  fs.writeFileSync(
    noModelFile,
    JSON.stringify({
      created: 1796305136,
      usage: {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        opencode: {
          tokens: { input: 100, output: 10, reasoning: 0, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 },
        },
      },
    }),
  );
  const missingModel = run(["usage", noModelFile, "--price", "--provider", "deepseek"]);
  check(
    "usage --price without model in payload or flag exits 2 instead of pricing default_model",
    missingModel.code === 2 &&
      missingModel.stdout === "" &&
      /refusing to price the provider default/.test(missingModel.stderr),
    `${missingModel.code} ${missingModel.stderr.trim()}`,
  );

  // 10. Non-zero cache_write_5m refuses (exit 2 naming cache_write_5m).
  const splitWriteFile = path.join(tmpPriced, "split-write.json");
  fs.writeFileSync(
    splitWriteFile,
    JSON.stringify({
      model: "deepseek-v4.1-flash",
      created: 1796305136,
      usage: {
        prompt_tokens: 500,
        completion_tokens: 10,
        total_tokens: 510,
        opencode: {
          tokens: { input: 0, output: 10, reasoning: 0, cache_read: 0, cache_write_5m: 500, cache_write_1h: 0 },
        },
      },
    }),
  );
  const splitWriteRes = run(["usage", splitWriteFile, "--price", "--provider", "deepseek"]);
  check(
    "usage --price with cache_write_5m=500 exits 2 naming cache_write_5m",
    splitWriteRes.code === 2 &&
      splitWriteRes.stdout === "" &&
      /cache_write_5m/.test(splitWriteRes.stderr),
    `${splitWriteRes.code} ${splitWriteRes.stderr.trim()}`,
  );

  // 10b. A duration-less cache-creation bucket refuses too: a 5m write and a 1h write bill
  // by different rates, so one un-TTL'd bucket cannot be priced without picking one.
  const anthropicWriteFile = path.join(tmpPriced, "anthropic-write.json");
  fs.writeFileSync(
    anthropicWriteFile,
    JSON.stringify({
      model: "claude-sonnet-5-5",
      created: 1796305136,
      usage: { input_tokens: 10, cache_creation_input_tokens: 500, cache_read_input_tokens: 0, output_tokens: 0 },
    }),
  );
  const anthropicWriteRes = run(["usage", anthropicWriteFile, "--price", "--provider", "anthropic"]);
  check(
    "usage --price refuses a cache-creation bucket with no TTL, naming the duration ambiguity",
    anthropicWriteRes.code === 2 &&
      anthropicWriteRes.stdout === "" &&
      /no TTL/.test(anthropicWriteRes.stderr) &&
      /picking a duration/.test(anthropicWriteRes.stderr),
    `${anthropicWriteRes.code} ${anthropicWriteRes.stderr.trim()}`,
  );

  // 10c. The Anthropic rows carry no output rate, so a payload with completion tokens must
  // refuse rather than print a bill that silently omits output.
  const anthropicOutFile = path.join(tmpPriced, "anthropic-output.json");
  fs.writeFileSync(
    anthropicOutFile,
    JSON.stringify({
      model: "claude-sonnet-5-5",
      created: 1796305136,
      usage: { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 20 },
    }),
  );
  const anthropicOutRes = run(["usage", anthropicOutFile, "--price", "--provider", "anthropic"]);
  check(
    "usage --price refuses an Anthropic payload whose row declares no output rate",
    anthropicOutRes.code === 2 &&
      anthropicOutRes.stdout === "" &&
      /declares no output_per_mtok/.test(anthropicOutRes.stderr),
    `${anthropicOutRes.code} ${anthropicOutRes.stderr.trim()}`,
  );

  // 11. Additive reasoning with reasoning=5 refuses (exit 2 naming reasoning).
  const additiveReasonFile = path.join(tmpPriced, "additive-reasoning.json");
  fs.writeFileSync(
    additiveReasonFile,
    JSON.stringify({
      model: "deepseek-v4.1-flash",
      created: 1796305136,
      usage: {
        prompt_tokens: 100,
        completion_tokens: 15,
        total_tokens: 115,
        opencode: {
          tokens: { input: 100, output: 10, reasoning: 5, cache_read: 0, cache_write_5m: 0, cache_write_1h: 0 },
        },
      },
    }),
  );
  const additiveReasonRes = run(["usage", additiveReasonFile, "--price", "--provider", "deepseek"]);
  check(
    "usage --price with additive reasoning=5 exits 2 naming reasoning and unpriced",
    additiveReasonRes.code === 2 &&
      additiveReasonRes.stdout === "" &&
      /reasoning/.test(additiveReasonRes.stderr) &&
      /unpriced/.test(additiveReasonRes.stderr),
    `${additiveReasonRes.code} ${additiveReasonRes.stderr.trim()}`,
  );

  // 12. C3 multi-file attribution on cap-1, cap-2, cap-3.
  const multiPriced = run([
    "usage",
    path.join(UFIX, "cap-1.json"),
    path.join(UFIX, "cap-2.json"),
    path.join(UFIX, "cap-3.json"),
    "--price",
    "--provider",
    "deepseek",
  ]);
  check("usage cap-1..3 --price exits 0", multiPriced.code === 0, multiPriced.stderr.trim());
  check(
    "C3 cap-1 notes no prior payload",
    multiPriced.stdout.includes("no prior payload in this invocation — nothing to attribute"),
    multiPriced.stdout,
  );
  check(
    "C3 cap-1->cap-2 attributes whole 3033-token prior prefix and excess 0.000445851",
    multiPriced.stdout.includes("3033 tokens — whole 3033-token prior prefix broke") &&
      multiPriced.stdout.includes("0.000445851 USD"),
    multiPriced.stdout,
  );
  check(
    "C3 cap-2->cap-3 attributes [2944, 3033), 89 tokens, excess 0.000013083",
    multiPriced.stdout.includes("[2944, 3033) (89 tokens)") &&
      multiPriced.stdout.includes("0.000013083 USD"),
    multiPriced.stdout,
  );

  // 12b. --calls on `usage --price` is honoured, not advertised and dropped. The bill is the
  // priced total × the count, and the test computes that product from the JSON rather than
  // matching a printed string, so a wrong multiplier cannot pass on formatting.
  const noCalls = runJson(["usage", path.join(UFIX, "cap-3.json"), "--price", "--provider", "deepseek"]);
  const billed = run([
    "usage",
    path.join(UFIX, "cap-3.json"),
    "--price",
    "--provider",
    "deepseek",
    "--calls",
    "18420",
  ]);
  const billedJson = runJson([
    "usage",
    path.join(UFIX, "cap-3.json"),
    "--price",
    "--provider",
    "deepseek",
    "--calls",
    "18420",
  ]);
  check(
    "usage --price --calls exits 0 and prints a bill naming the call count",
    billed.code === 0 && /bill at 18420 calls/.test(billed.stdout),
    `${billed.code} :: ${billed.stdout.split("\n").filter((l) => /bill|total/.test(l)).join(" | ")}`,
  );
  check(
    "the bill is the priced total × the count, computed from the JSON",
    near(
      billedJson.json?.pricing?.extrapolated_usd,
      (noCalls.json?.pricing?.total_usd ?? 0) * 18420,
      1e-12,
    ) &&
      (noCalls.json?.pricing?.total_usd ?? 0) > 0,
    `${billedJson.json?.pricing?.extrapolated_usd} vs ${noCalls.json?.pricing?.total_usd} × 18420`,
  );
  check(
    "the human bill prints that same figure, and the peak bill beside it in one line",
    billed.stdout.includes(billedJson.json?.pricing?.extrapolated_usd?.toFixed(9) ?? "<none>") &&
      billed.stdout.includes(
        billedJson.json?.pricing?.extrapolated_peak_usd?.toFixed(9) ?? "<none>",
      ) &&
      /bill at 18420 calls {2}off-peak [\d.]+ USD · peak [\d.]+ USD/.test(billed.stdout),
    billed.stdout.split("\n").find((l) => /bill at/.test(l)) ?? "no bill line",
  );
  check(
    "the bill states the assumption it rests on instead of leaving it to be inferred",
    /every call assumed to carry this capture's shape, cache-read share included/.test(
      billed.stdout,
    ),
    billed.stdout.split("\n").filter((l) => /assumed/.test(l)).join(" | "),
  );
  check(
    "the reproduce line carries --calls, so it reproduces the bill it sits under",
    /reproduce {2}.*--calls 18420/.test(billed.stdout),
    billed.stdout.split("\n").find((l) => /reproduce/.test(l)) ?? "no reproduce line",
  );
  // Negative control: without the flag there is no bill, so the checks above are grading the
  // flag and not a line that prints unconditionally.
  check(
    "no --calls, no bill line (the check above can fail)",
    !/bill at /.test(noCalls.stdout),
    noCalls.stdout.split("\n").filter((l) => /bill at/.test(l)).join(" | "),
  );
  // The assumption is only meaningful for ONE captured shape: refuse rather than average.
  const billMulti = run([
    "usage",
    path.join(UFIX, "cap-1.json"),
    path.join(UFIX, "cap-2.json"),
    "--price",
    "--provider",
    "deepseek",
    "--calls",
    "10",
  ]);
  check(
    "usage --price --calls with two captures exits 2 instead of billing an averaged shape",
    billMulti.code === 2 && /extrapolates one captured call/.test(billMulti.stderr),
    `${billMulti.code} ${billMulti.stderr.trim()}`,
  );

  // 12c. The other flags `usage` cannot honour were accepted and silently ignored — the exact
  // defect class the CLI names for --price ("a documented flag that does nothing"). Each is now
  // refused by name; the control is the same command on `check`, where the flag still works.
  const callsNoPrice = run(["usage", path.join(UFIX, "cap-3.json"), "--calls", "5"]);
  check(
    "usage --calls without --price exits 2, naming --price",
    callsNoPrice.code === 2 && /--calls needs --price/.test(callsNoPrice.stderr),
    `${callsNoPrice.code} ${callsNoPrice.stderr.trim()}`,
  );
  for (const [flag, value] of [
    ["--baseline", path.join(tmpPriced, "never-written.json")],
    ["--write-baseline", path.join(tmpPriced, "never-written.json")],
    ["--fail-on-new-miss", null],
    ["--max-miss-multiple", "2"],
  ]) {
    const args = ["usage", path.join(UFIX, "cap-3.json"), flag];
    if (value !== null) args.push(value);
    const refused = run(args);
    check(
      `usage refuses ${flag} by name instead of accepting it and doing nothing`,
      refused.code === 2 &&
        refused.stdout === "" &&
        // The judgement, not one sentence: the flag is named and the command it is wrong for is
        // named. (The sentence gained "only valid on check" when the per-command table landed.)
        new RegExp(`${flag} is (?:only valid on check, not|not valid on) usage`).test(refused.stderr),
      `${refused.code} ${refused.stderr.trim()} :: ${refused.stdout.slice(0, 60)}`,
    );
  }

  // 13. Ratio guard on `price` (withheld without both flags; printed with both flags; differing ratios).
  const guardedHuman = run(["price", "--tokens-prefix", "2000", "--tokens-total", "2437"]);
  check(
    "price without --provider/--model prints miss, prints multiple withheld, and omits x-multiple",
    guardedHuman.code === 0 &&
      /miss /.test(guardedHuman.stdout) &&
      /multiple\s+withheld/.test(guardedHuman.stdout) &&
      !/\d+\.\d{4}x/.test(guardedHuman.stdout),
    guardedHuman.stdout,
  );
  const guardedJson = runJson(["price", "--tokens-prefix", "2000", "--tokens-total", "2437"]);
  const namedHuman = run([
    "price",
    "--tokens-prefix",
    "2000",
    "--tokens-total",
    "2437",
    "--provider",
    "deepseek",
    "--model",
    "deepseek-flash",
  ]);
  const namedJson = runJson([
    "price",
    "--tokens-prefix",
    "2000",
    "--tokens-total",
    "2437",
    "--provider",
    "deepseek",
    "--model",
    "deepseek-flash",
  ]);
  const defaultNamedJson = runJson([
    "price",
    "--tokens-prefix",
    "2000",
    "--tokens-total",
    "2437",
    "--provider",
    "anthropic",
    "--model",
    "claude-3-5-sonnet",
  ]);
  check(
    "price with both --provider and --model prints multiple and reproduce line",
    namedHuman.code === 0 &&
      /\d+\.\d{4}x/.test(namedHuman.stdout) &&
      /reproduce\s+cacheproof price --provider deepseek --model deepseek-flash/.test(namedHuman.stdout),
    namedHuman.stdout,
  );
  check(
    "price --json multiple is null when withheld, number when named, and differs from the default provider's ratio",
    guardedJson.json &&
      guardedJson.json.multiple === null &&
      typeof guardedJson.json.multiple_withheld === "string" &&
      namedJson.json &&
      typeof namedJson.json.multiple === "number" &&
      // The live proof from t_7dd20a6a: the same token pair prices to a different multiple
      // per provider/model, which is exactly why the guarded form must not print one.
      near(namedJson.json.multiple, 5.109, 0.001) &&
      near(defaultNamedJson.json.multiple, 4.7822, 0.001),
    `${guardedJson.stdout} || ${namedJson.stdout} || ${defaultNamedJson.stdout}`,
  );
  const priceOnCheck = run(["check", path.join(UFIX, "cap-1.json"), "--price"]);
  check(
    "--price outside usage is refused, not silently ignored",
    priceOnCheck.code === 2 && /--price is only valid on usage/.test(priceOnCheck.stderr),
    priceOnCheck.stderr.trim(),
  );

  fs.rmSync(tmpPriced, { recursive: true, force: true });
}

section("gateway v0.2");
// The gateway suite is a CHILD process, and this section reports its verdict. It used to be a
// bare execFileSync: a child that exited non-zero threw HERE, the throw left the runner before
// any total existed, and the suite went red with no `cacheproof N checks` line and no FAIL line
// (t_033ffb63: a loaded host pushed the child's own timing assertion to 26.12 ms).
//
// Not retried, deliberately. A retry re-runs a child that already failed for a reason, and a
// genuine gateway regression would flip green on the second attempt — the failure has to be
// named once, carrying the child's own cause.
let gatewayTest = "";
let gatewayChildError = null;
try {
  gatewayTest = execFileSync(process.execPath, [path.join(ROOT, "test", "gateway.test.js")], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch (error) {
  gatewayChildError = error;
  gatewayTest = `${error.stdout || ""}${error.stderr || ""}`;
}

if (gatewayChildError) {
  const status = typeof gatewayChildError.status === "number" ? gatewayChildError.status : "no exit status";
  const counts = childCounts(gatewayTest);
  check(
    `gateway test suite exited ${status} — ${firstCauseLine(gatewayTest)}`,
    false,
    `child: tests ${counts.tests === null ? "?" : counts.tests}, pass ${counts.pass === null ? "?" : counts.pass}, fail ${counts.fail === null ? "?" : counts.fail} · ${childTail(gatewayTest)}`,
  );
} else {
  const counts = childCounts(gatewayTest);
  const shipped = counts.tests === null ? "every" : `all ${counts.tests}`;
  check(
    `gateway test suite passes (${shipped} unit & integration tests)`,
    !/✖ failing/.test(gatewayTest),
    childTail(gatewayTest),
  );
  check("gateway test suite reports 0 fails", /fail 0/.test(gatewayTest), childTail(gatewayTest));
}

// CLI gateway command execution test: invoking with invalid port exits 2 with diagnostic
let gwBadPort = null;
try {
  execFileSync(process.execPath, [CLI, "gateway", "--port", "99999"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
} catch (e) {
  gwBadPort = e;
}
check("gateway CLI with invalid port exits 2", gwBadPort && gwBadPort.status === 2, `got ${gwBadPort ? gwBadPort.status : 0}`);
check("gateway CLI with invalid port prints error", gwBadPort && /--port must be a valid port number/.test(gwBadPort.stderr));


// ---------------------------------------------- D3: --help and the parser must describe one CLI
// `usage --price --calls N` was advertised in --help, parsed, validated and then dropped: the run
// exited 0 with byte-identical output, so the silence read as arithmetic. That was found by hand.
// This section makes the class machine-detectable in three parts:
//   1. the flag set in --help EQUALS the flag set the parser accepts — no help-only flag (refused
//      as unknown) and no parser-only flag (`--port` was accepted on every command and read by one);
//   2. every advertised flag, on every command, either changes stdout/exit code or refuses BY NAME;
//   3. the refusal names the flag the caller typed — a bare exit 2, or "unknown option", is not a
//      refusal of a known flag.
section("help vs parser");

const cliModule = require(path.join(ROOT, "dist", "cli.js"));
// The parser's own accepted set. Guarded rather than asserted-inline: on a build that does not
// export it the sweep below still runs (and reports the no-ops), and this check names why the
// reverse-direction comparison cannot speak for that build.
const ACCEPTED_FLAGS = Array.isArray(cliModule.ACCEPTED_FLAGS) ? cliModule.ACCEPTED_FLAGS : [];
check("the built CLI exports the flag set its parser accepts",
  ACCEPTED_FLAGS.length > 0 && ACCEPTED_FLAGS.every((flag) => typeof flag === "string"),
  `${ACCEPTED_FLAGS.length} exported`);
const HELP_TEXT = run(["--help"]).stdout;
const helpFlags = new Set(HELP_TEXT.match(/--[a-z][a-z0-9-]*/g) || []);

// The comparison as a function, so a planted flag can prove it is able to fail.
function flagDrift(text, accepted) {
  const inHelp = new Set(text.match(/--[a-z][a-z0-9-]*/g) || []);
  return {
    notParsed: [...inHelp].filter((flag) => !accepted.includes(flag)),
    notHelp: accepted.filter((flag) => !inHelp.has(flag)),
  };
}
const drift = flagDrift(HELP_TEXT, ACCEPTED_FLAGS);
check("--help advertises no flag the parser rejects", drift.notParsed.length === 0, drift.notParsed.join(" "));
check("the parser accepts no flag --help omits", drift.notHelp.length === 0, drift.notHelp.join(" "));
check("--help advertises the whole flag surface", helpFlags.size >= 14, `${helpFlags.size} flags`);
// Positive control: a comparator that cannot see a planted flag is grading nothing. Also proves the
// extractor reads a line it has never seen, not a list of the flags it expects.
const plantedDrift = flagDrift(`${HELP_TEXT}\n  --not-a-real-flag <n>   planted\n`, ACCEPTED_FLAGS);
check("the help/parser comparison fails on a planted flag",
  plantedDrift.notParsed.includes("--not-a-real-flag"), JSON.stringify(plantedDrift));
// ...and the reverse direction, which is the one that hid --port: a parser flag missing from help.
// Every mention is removed, not one line — `--upstream` appears in the Usage block as well, and a
// control that leaves a mention behind would silently pass while the document really did omit it.
const plantedMissing = flagDrift(HELP_TEXT.split("--upstream").join("upstream"), ACCEPTED_FLAGS);
check("the help/parser comparison catches a flag deleted from help",
  plantedMissing.notHelp.length === 1 && plantedMissing.notHelp[0] === "--upstream", JSON.stringify(plantedMissing));

// Every advertised flag needs a probe value, so adding a flag to the CLI without sweeping it is red
// rather than silently uncovered.
const SWEEP_PROBE = {
  "--provider": "openai",
  "--model": "claude-opus-5-5",
  "--rates": null, // filled in below: a copy of the shipped table with a different display name
  "--max-miss-multiple": "5",
  "--calls": "10",
  "--tokens-prefix": "600",
  "--tokens-total": "900",
  "--port": null, // filled in below: this run's gateway port, derived from the pid (see gwPort)
  "--upstream": "http://127.0.0.1:9999",
  "--baseline": null, // filled in below: written from the sweep pair
  "--write-baseline": null,
  "--fail-on-new-miss": null,
  "--json": null,
  "--price": null,
  "--help": null,
  "--version": null,
};
const SWEEP_TMP = fs.mkdtempSync(path.join(os.tmpdir(), "cacheproof-sweep-"));
const sweepRatesFile = path.join(SWEEP_TMP, "rates-under-test.json");
{
  // A DIFFERENT table, not the shipped one: `check --rates rates/rates.json` is a no-op by
  // construction (same numbers), which would read as a silent no-op in the sweep and as a bug in
  // the fix. `display` is what the report prints as its header.
  const table = JSON.parse(fs.readFileSync(path.join(ROOT, "rates", "rates.json"), "utf8"));
  table.display = "rate table under test (help/parser sweep)";
  fs.writeFileSync(sweepRatesFile, `${JSON.stringify(table, null, 2)}\n`);
}
const sweepPair = path.join(FIXTURES, "r1-volatile-above-breakpoint__hostile");
const sweepA = path.join(sweepPair, "a.json");
const sweepB = path.join(sweepPair, "b.json");
const sweepBaselineFile = path.join(SWEEP_TMP, "baseline.json");
run(["check", sweepA, sweepB, "--write-baseline", sweepBaselineFile]);
SWEEP_PROBE["--rates"] = sweepRatesFile;
SWEEP_PROBE["--baseline"] = sweepBaselineFile;
SWEEP_PROBE["--write-baseline"] = path.join(SWEEP_TMP, "written-by-sweep.json");

const uncovered = [...helpFlags].filter((flag) => !(flag in SWEEP_PROBE));
check("every advertised flag has a sweep probe value", uncovered.length === 0, uncovered.join(" "));

const sweepCap3 = path.join(ROOT, "test", "provider-usage", "cap-3.json");
const sweepNoBreak = path.join(FIXTURES, "unusable__no-breakpoint");
// A fixed 8350/8351 pair is wrong here: this repo routinely has several worktrees running the suite
// at once, and a sibling run's listener made THIS row's baseline exit 1 on EADDRINUSE — every
// gateway cell then compared identical blank output and the row went red for a reason that had
// nothing to do with a flag. Derive both ports from this process instead; the probe port must
// differ from the baseline's or the cell is a no-op by construction.
const gwPort = 20000 + ((process.pid * 2) % 20000);
SWEEP_PROBE["--port"] = String(gwPort + 1);
const SWEEP_ROWS = [
  { name: "check", args: ["check", sweepA, sweepB] },
  // `diff` prints no price, so only --provider and --json reach it. --provider is measured on the
  // pair where it is OBSERVABLE (an Anthropic capture with no breakpoint is uncomparable, an
  // OpenAI one prices by shared prefix), not on the pair where both providers happen to agree.
  { name: "diff", args: ["diff", sweepA, sweepB], skip: ["--provider"] },
  { name: "diff (no breakpoint pair)", args: ["diff", path.join(sweepNoBreak, "a.json"), path.join(sweepNoBreak, "b.json")], only: ["--provider"] },
  { name: "price", args: ["price", "--tokens-prefix", "640", "--tokens-total", "695"] },
  { name: "usage", args: ["usage", sweepCap3] },
  // The priced row already carries --price and --provider; those two cells are measured by their
  // own rows (`usage` refuses them without --price), so they are not re-run here.
  { name: "usage --price", args: ["usage", sweepCap3, "--price", "--provider", "deepseek"], skip: ["--price", "--provider"], probe: { "--model": "deepseek-flash" } },
  { name: "rules", args: ["rules"] },
  // The two COMMAND spellings the first sweep never visited. `help` and `version` read no option,
  // so every flag handed to them must be refused by name — the early return they used to sit behind
  // could never reach the refusal loop. The same-command flag (`help --help`, `version --version`)
  // prints the same document and is the one conventional spelling, so it is the cell excluded.
  { name: "help", args: ["help"], skip: ["--help"] },
  { name: "version", args: ["version"], skip: ["--version"] },
  // --provider here must differ from the gateway's own default (openai) or the cell is a no-op by
  // construction; deepseek is a provider the rate table and the gateway both know.
  { name: "gateway", args: ["gateway", "--port", String(gwPort)], slow: true, probe: { "--provider": "deepseek" } },
];

// The denominator one level up. The flag set comes from --help and the parser; the COMMAND set used
// to come from this file's own SWEEP_ROWS literal, and the only assertion on it was a floor on the
// total cell count (`sweptCells >= 100`). Add a ninth command with a silently dropped flag and the
// sweep visits it zero times while every line stays green — the same defect as a refusal loop whose
// pair set is built from the table it is grading, one level up. So the command set is read from the
// CLI, and every command × flag cell must be graded by a row: a new command is red until it has a
// row, and a `skip` that hides a cell is red unless the same command grades it on another row.
const DECLARED_COMMANDS = Array.isArray(cliModule.COMMANDS) ? cliModule.COMMANDS : [];
// Two cells cannot be graded behaviourally: the command spelling of the flag it is named after
// prints the same document with and without it (`help --help`, `version --version`). Declared rather
// than skipped quietly — the comparison below is an equality, so an entry that is no longer needed
// also fails instead of silently widening the exception.
const UNGRADED_BY_DESIGN = new Set(["help\t--help", "version\t--version"]);

function ungradedCells(commands, flags, rows) {
  const graded = new Set();
  for (const row of rows) {
    for (const flag of flags) {
      if (row.only && !row.only.includes(flag)) continue;
      if (row.skip && row.skip.includes(flag)) continue;
      graded.add(`${row.args[0]}\t${flag}`);
    }
  }
  const missing = [];
  for (const command of commands) {
    for (const flag of flags) {
      if (!graded.has(`${command}\t${flag}`)) missing.push(`${command}\t${flag}`);
    }
  }
  return missing;
}

check("the built CLI exports the command set its table declares", DECLARED_COMMANDS.length > 0, `${DECLARED_COMMANDS.length} commands`);
const ungraded = ungradedCells(DECLARED_COMMANDS, helpFlags, SWEEP_ROWS);
const unswept = ungraded.filter((cell) => !UNGRADED_BY_DESIGN.has(cell));
const staleException = [...UNGRADED_BY_DESIGN].filter((cell) => !ungraded.includes(cell));
check(
  `${DECLARED_COMMANDS.length} commands × ${helpFlags.size} flags: every cell is swept by a row (except ${UNGRADED_BY_DESIGN.size} declared spellings)`,
  unswept.length === 0 && staleException.length === 0,
  `${unswept.length > 0 ? `no row sweeps: ${unswept.join(" ")}` : ""}${staleException.length > 0 ? ` declared ungraded but swept: ${staleException.join(" ")}` : ""}`,
);
// Positive controls: a comparator that cannot see a command with no row, or a skip that hides a
// cell, is grading a set it could never fail on.
const plantedCommand = ungradedCells([...DECLARED_COMMANDS, "planted-command"], helpFlags, SWEEP_ROWS).filter(
  (cell) => cell.startsWith("planted-command\t"),
);
check(
  "the sweep-coverage comparison fails on a planted command",
  plantedCommand.length === helpFlags.size,
  `${plantedCommand.length} of ${helpFlags.size} flags ungraded for the planted command`,
);
const plantedSkip = ungradedCells(
  ["rules"],
  helpFlags,
  SWEEP_ROWS.map((row) => (row.args[0] === "rules" ? { ...row, skip: ["--json"] } : row)),
);
check(
  "the sweep-coverage comparison fails on a skip that hides a cell",
  plantedSkip.length === 1 && plantedSkip[0] === "rules\t--json",
  plantedSkip.join(" ") || "nothing went ungraded — the comparator ignores skip",
);

// The command existence guard. The table is the running CLI's command set, so a dispatch branch
// with no row can never run: such a command reads no flags, would accept and drop every one of
// them (the exact harm this section exists for), and would be invisible to the coverage gate above
// because its command axis is the table itself. Both a bare unknown command and one carrying a
// flag the table knows must be refused BY NAME as a command — the flag loop must not be what
// answers, since an unknown command has no row for it to consult.
for (const args of [["diagnose"], ["diagnose", "--tokens-prefix=600"]]) {
  const refused = run(args);
  check(
    `a command the table does not name is refused as an unknown command: ${args.join(" ")}`,
    refused.code === 2 && refused.stdout === "" && refused.stderr.includes('unknown command "diagnose"'),
    `exit ${refused.code} stdout ${JSON.stringify(refused.stdout)} stderr ${JSON.stringify(refused.stderr)}`,
  );
}

// `gateway` listens until killed, so its baseline and its "changed" cells need a timeout; a
// refusal exits before the listen call and costs nothing.
function runTimed(args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    timeout: 900,
    killSignal: "SIGTERM",
  });
  return { code: result.status, stdout: String(result.stdout || ""), stderr: String(result.stderr || "") };
}

let sweptCells = 0;
for (const row of SWEEP_ROWS) {
  const invoke = row.slow ? runTimed : run;
  const before = invoke(row.args);
  // A slow row's evidence is a line the process prints while it runs. If the baseline never reached
  // that line (a busy port, a host slower than the window), every cell below would compare identical
  // blank output and report silence that is not the flag's doing — so say that out loud instead.
  if (row.slow) {
    check(
      `${row.name}: the baseline reached the listening line`,
      /listening on/.test(before.stdout),
      `exit ${before.code} stdout ${JSON.stringify(before.stdout.slice(0, 80))} stderr ${JSON.stringify(before.stderr.slice(0, 80))}`,
    );
  }
  const cells = [];
  for (const flag of helpFlags) {
    if (row.only && !row.only.includes(flag)) continue;
    if (row.skip && row.skip.includes(flag)) continue;
    const value = row.probe && flag in row.probe ? row.probe[flag] : SWEEP_PROBE[flag];
    const after = invoke([...row.args, flag, ...(value === null ? [] : [value])]);
    sweptCells += 1;
    if (after.code === 2 && after.stdout === "" && after.stderr.includes(flag)) {
      cells.push({ flag, verdict: "refused by name" });
    } else if (after.code !== before.code || after.stdout !== before.stdout) {
      cells.push({ flag, verdict: "changed" });
    } else {
      cells.push({ flag, verdict: "SILENT NO-OP" });
    }
  }
  const silent = cells.filter((cell) => cell.verdict === "SILENT NO-OP").map((cell) => cell.flag);
  // The matrix is the deliverable as much as the assertion: `CACHEPROOF_SWEEP_MATRIX=1 npm test`
  // prints every cell, so a reviewer reads the same table the suite graded instead of trusting a
  // summary of it.
  if (process.env.CACHEPROOF_SWEEP_MATRIX === "1") {
    for (const cell of cells) process.stdout.write(`MATRIX\t${row.name}\t${cell.flag}\t${cell.verdict}\n`);
  }
  check(
    `${row.name}: every advertised flag changes something or is refused by name`,
    silent.length === 0,
    silent.length === 0
      ? ""
      : `${silent.join(" ")} exit ${before.code} with byte-identical output — the flag is advertised and ignored`,
  );
  // A cell count of zero would pass the check above by sweeping nothing.
  check(`${row.name}: the sweep ran at least one cell`, cells.length > 0, `${cells.length}`);
}
check("the sweep covered the whole flag surface on every command", sweptCells >= 100, `${sweptCells} cells`);

// Negative control on the verdict itself: a flag whose value equals the default MUST read as a
// no-op, or the sweep is calling every flag "changed" and cannot fail.
const controlBefore = run(["check", sweepA, sweepB]);
const controlAfter = run(["check", sweepA, sweepB, "--max-miss-multiple", "1"]);
check(
  "the sweep's verdict can report a no-op (control: --max-miss-multiple 1 == the default)",
  controlAfter.code === controlBefore.code && controlAfter.stdout === controlBefore.stdout,
  "the control pair differed, so the verdict above proves nothing",
);

fs.rmSync(SWEEP_TMP, { recursive: true, force: true });


// with an unhandled EPIPE stack trace. Destroy the child's stdout immediately and assert a clean 0.
const epipeProbe = `
const { spawn } = require("child_process");
const child = spawn(process.execPath, [process.env.CP_CLI, "rules"], { stdio: ["ignore", "pipe", "pipe"] });
let err = "";
child.stderr.on("data", (chunk) => { err += chunk; });
child.stdout.destroy();
child.on("close", (code) => { process.stdout.write(JSON.stringify({ code: code, err: err })); });
`;
// Same shape as the gateway child above: the probe is spawned here, so a spawn failure or a
// probe that dies without printing its JSON must become a named failure rather than a throw
// that leaves the runner before the totals.
let epipeProbeOut = "";
let epipeProbeError = null;
try {
  epipeProbeOut = execFileSync(process.execPath, ["-e", epipeProbe], {
    encoding: "utf8",
    env: { ...process.env, CP_CLI: CLI },
  });
} catch (error) {
  epipeProbeError = error;
  epipeProbeOut = `${error.stdout || ""}${error.stderr || ""}`;
}

let epipe = null;
if (!epipeProbeError) {
  try {
    epipe = JSON.parse(epipeProbeOut);
  } catch {
    epipe = null;
  }
}

if (epipeProbeError || !epipe) {
  const status = epipeProbeError && typeof epipeProbeError.status === "number" ? epipeProbeError.status : "no exit status";
  check(
    `the EPIPE probe ran and reported — probe exited ${status}, ${epipe ? "reported" : "printed no JSON"}: ${firstCauseLine(epipeProbeOut)}`,
    false,
    childTail(epipeProbeOut),
  );
} else {
  check(
    "a prematurely closed stdout exits 0",
    epipe.code === 0,
    `rc ${epipe.code} · stderr ${JSON.stringify(String(epipe.err).slice(0, 200))}`,
  );
  check(
    "a prematurely closed stdout writes nothing to stderr",
    String(epipe.err) === "",
    JSON.stringify(String(epipe.err).slice(0, 200)),
  );
}

// ----------------------------------------------------------------------------
fs.rmSync(tmp, { recursive: true, force: true });

// Every path out of this file prints through renderTotals(), so a red always carries a count.
console.log(renderTotals());
if (failures.length > 0) {
  process.exitCode = 1;
}

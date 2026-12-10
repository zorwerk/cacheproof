#!/usr/bin/env node
/**
 * Declared vs read: the audit behind `test/run.js` section "declared vs read flags".
 *
 * The defect it exists for: `usage --price --calls N` was advertised in `--help` and silently
 * ignored, and the same shape had eight more instances (`check --tokens-prefix`, `diff --calls`,
 * `price --baseline`, `rules --json`, ...). A flag the parser accepts is a promise; this table
 * asks, per flag, which command honours it and where in the source it is read. A flag with no
 * read site is the defect, and this exits 1.
 *
 * The denominator is printed with the verdicts so the receipt carries it: `N declared flags
 * checked`, then any hits. The behavioural half — that each pair no row honours is *refused by
 * name* rather than merely absent from a table — is measured below by running the CLI on every one
 * of those pairs. It has to be measured: `--help` and `--version` are answered before the refusal
 * loop (`cli.ts`, `main()`), so they lie outside every row and still exit 0. Counting "pairs no row
 * honours" as refusals over-counts by exactly those cells, which is a claim the code does not back.
 * `scripts/flags-silent-matrix.js` re-measures the same surface from outside the suite.
 *
 * On this tree the three tables are module-private, so they are read out of `src/cli.ts` and then
 * cross-checked against what the built CLI exports (`ACCEPTED_FLAGS`, `COMMANDS`). If the source
 * parse and the build ever disagree, this says so and exits 1 instead of auditing a copy.
 *
 * Run: npm run build && node scripts/flags-audit.js
 */
const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const cli = require(path.join(ROOT, "dist", "cli.js"));
const sourcePath = path.join(ROOT, "src", "cli.ts");
const raw = fs.readFileSync(sourcePath, "utf8");
const source = raw.split("\n");

// The declared sets, taken from the parser itself rather than remembered from prose.
const declaredSet = (name) => {
  const match =
    raw.match(new RegExp(`const ${name} = new Set<[^>]*>\\(\\[([\\s\\S]*?)\\]\\)`)) ||
    raw.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`));
  if (!match) throw new Error(`cannot find ${name} in ${sourcePath}`);
  return [...match[1].matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]);
};
const valueFlags = declaredSet("VALUE_FLAGS");
const booleanFlags = declaredSet("BOOLEAN_FLAGS");
const declared = [...valueFlags, ...booleanFlags].sort();

// `COMMAND_FLAGS` rows, also out of the source. Keys are identifiers and values are flag
// literals; the rows are matched across newlines so one-flag-per-line arrays still parse.
const commandBlock = raw.match(/const COMMAND_FLAGS[^=]*=\s*\{([\s\S]*?)\n\};/);
if (!commandBlock) throw new Error(`cannot find COMMAND_FLAGS in ${sourcePath}`);
const commandFlags = {};
for (const row of commandBlock[1].matchAll(/(\w+):\s*\[([\s\S]*?)\]/g)) {
  commandFlags[row[1]] = [...row[2].matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]);
}

// The audit is worthless if it grades a copy: the source parse must be the set the build runs.
const required = (name, value) => {
  if (value === undefined) throw new Error(`dist/cli.js does not export ${name} — rebuild`);
  return value;
};
const exportedFlags = [...required("ACCEPTED_FLAGS", cli.ACCEPTED_FLAGS)].sort();
const exportedCommands = [...required("COMMANDS", cli.COMMANDS)];
const parseMatchesBuild =
  exportedFlags.join(" ") === declared.join(" ") &&
  exportedCommands.join(" ") === Object.keys(commandFlags).join(" ");
if (!parseMatchesBuild) {
  console.error("the parsed tables are not the build's tables — refusing to audit a copy");
  console.error(`  source: ${declared.join(" ")} | ${Object.keys(commandFlags).join(" ")}`);
  console.error(`  build:  ${exportedFlags.join(" ")} | ${exportedCommands.join(" ")}`);
  process.exit(1);
}

const honouredBy = (flag) =>
  Object.entries(commandFlags)
    .filter(([, flags]) => flags.includes(flag))
    .map(([command]) => command)
    .join(",");

// A read is `flags.get("--x")` / `flags.has("--x")` — the shape a Set declaration never has.
const readLines = (flag) => {
  const pattern = new RegExp(`flags\\.(get|has)\\(\\s*"${flag}"`);
  const hits = [];
  source.forEach((line, index) => {
    if (pattern.test(line)) hits.push(index + 1);
  });
  return hits;
};

const rows = declared.map((flag) => {
  const commands = honouredBy(flag);
  const lines = readLines(flag);
  return {
    flag,
    commands: commands || "(none)",
    reads: lines.length > 0 ? lines.map((n) => `cli.ts:${n}`).join(" ") : "NONE",
    verdict: lines.length > 0 ? "read" : "DECLARED, NEVER READ",
  };
});

const width = (text, n) => String(text).padEnd(n);
console.log(
  `${declared.length} flags declared in the parser (${valueFlags.length} value, ${booleanFlags.length} boolean), ${Object.keys(commandFlags).length} commands\n`,
);
console.log(width("flag", 22) + width("honoured by", 34) + width("read at", 46) + "verdict");
for (const row of rows) {
  console.log(width(row.flag, 22) + width(row.commands, 34) + width(row.reads, 46) + row.verdict);
}

const unread = rows.filter((row) => row.verdict !== "read");
// The behavioural half: every pair outside its command's row should be refused by name at run
// time — but `--help` and `--version` are answered before the refusal loop, so they are outside
// every row and still exit 0. This runs each pair instead of asserting the outcome, so the number
// printed is what the CLI did, not what the table implies.
const PROBE = {
  "--provider": "deepseek",
  "--model": "claude-opus-5-5",
  "--rates": "rates/rates.json",
  "--max-miss-multiple": "99",
  "--calls": "3",
  "--tokens-prefix": "1234",
  "--tokens-total": "5678",
  "--port": "8399",
  "--upstream": "https://api.openai.test",
  "--baseline": "/nonexistent/cacheproof-matrix-baseline.json",
  "--write-baseline": "/nonexistent/cacheproof-matrix-baseline.json",
};
const cliPath = path.join(ROOT, "dist", "cli.js");
const outsideRow = [];
for (const command of Object.keys(commandFlags)) {
  for (const flag of declared) {
    if (!commandFlags[command].includes(flag)) outsideRow.push({ command, flag });
  }
}
const refused = [];
const answeredBeforeTable = [];
const unexplained = [];
for (const pair of outsideRow) {
  // A value flag needs a value that parses; the refusal happens before the command reads anything,
  // so no fixture is needed for a pair whose outcome is the refusal.
  const args = [cliPath, pair.command, pair.flag in PROBE ? `${pair.flag}=${PROBE[pair.flag]}` : pair.flag];
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 5000,
    killSignal: "SIGKILL",
    env: { ...process.env, NO_COLOR: "1" },
  });
  const err = result.stderr || "";
  if (result.status === 2 && new RegExp(`${pair.flag} is (only valid on|not valid on)`).test(err)) {
    refused.push(pair);
  } else if (result.status === 0) {
    answeredBeforeTable.push(pair);
  } else {
    unexplained.push({ ...pair, code: result.status, err: err.split("\n")[0] });
  }
}
const preTableFlags = [...new Set(answeredBeforeTable.map((pair) => pair.flag))];

console.log(`\n${declared.length} declared flags checked · ${rows.length - unread.length} read · ${unread.length} declared-but-unread`);
console.log(
  `${refused.length} of the ${outsideRow.length} command × flag pairs outside their command's row are refused by name at run time (exit 2, the flag named on stderr).`,
);
if (answeredBeforeTable.length > 0) {
  console.log(
    `  The other ${answeredBeforeTable.length} exit 0 without reaching the table: ${preTableFlags.join(", ")} are answered before the refusal loop, so they are not refusals.`,
  );
}
if (unread.length > 0) {
  for (const row of unread) console.log(`  HIT ${row.flag} — declared, honoured by ${row.commands}, read nowhere`);
  process.exitCode = 1;
}
if (unexplained.length > 0) {
  // Neither refused nor answered before the table: a pair the table cannot account for, which is
  // the shape a silently dropped flag has. Fail rather than print a total over it.
  for (const pair of unexplained) {
    console.log(`  UNEXPLAINED ${pair.command} ${pair.flag} — exit ${pair.code} ${pair.err}`);
  }
  process.exitCode = 1;
}

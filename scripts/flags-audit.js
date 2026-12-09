#!/usr/bin/env node
/**
 * Declared vs read: the audit behind `test/run.js` section "declared vs read flags".
 *
 * The defect it exists for: `usage --price --calls N` was advertised in `--help` and silently
 * ignored, and the same shape had eight more instances (`check --tokens-prefix`, `diff --calls`,
 * `price --baseline`, `rules --json`, ...). A flag the parser accepts is a promise; this table
 * asks, per flag, which command reads it and where in the source. A flag with no read site is
 * the defect, and this exits 1.
 *
 * The denominator is printed with the verdicts so the receipt carries it: `N declared flags
 * checked`, then any hits. The behavioural half — that each unread flag is *refused by name*
 * rather than merely absent from a table — is the suite's `command × flag pairs` check.
 *
 * Run: npm run build && node scripts/flags-audit.js
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");
const cli = require(path.join(ROOT, "dist", "cli.js"));
const source = fs.readFileSync(path.join(ROOT, "src", "cli.ts"), "utf8").split("\n");

const declared = [...cli.VALUE_FLAGS, ...cli.BOOLEAN_FLAGS].sort();
const honouredBy = (flag) => {
  if (cli.GLOBAL_FLAGS.has(flag)) return "all";
  return Object.entries(cli.COMMAND_FLAGS)
    .filter(([, flags]) => flags.includes(flag))
    .map(([command]) => command)
    .join(",");
};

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
console.log(`${declared.length} flags declared in the parser (${cli.VALUE_FLAGS.size} value, ${cli.BOOLEAN_FLAGS.size} boolean)\n`);
console.log(width("flag", 22) + width("honoured by", 34) + width("read at", 46) + "verdict");
for (const row of rows) {
  console.log(width(row.flag, 22) + width(row.commands, 34) + width(row.reads, 46) + row.verdict);
}

const unread = rows.filter((row) => row.verdict !== "read");
const pairs = Object.entries(cli.COMMAND_FLAGS).reduce(
  (total, [, flags]) =>
    total + declared.filter((flag) => !flags.includes(flag) && !cli.GLOBAL_FLAGS.has(flag)).length,
  0,
);
console.log(`\n${declared.length} declared flags checked · ${rows.length - unread.length} read · ${unread.length} declared-but-unread`);
console.log(`${pairs} command × flag pairs are refused by name in the suite (every pair this table does not honour)`);
if (unread.length > 0) {
  for (const row of unread) console.log(`  HIT ${row.flag} — declared, honoured by ${row.commands}, read nowhere`);
  process.exitCode = 1;
}

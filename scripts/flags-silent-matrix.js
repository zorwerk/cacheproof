#!/usr/bin/env node
/**
 * The matrix behind the CHANGELOG line "N of the 96 command × flag pairs produced byte-identical
 * output with the flag and without it".
 *
 * It answers one question per pair: at a given checkout, does adding a flag the parser accepts
 * change *anything*? Same argv with the flag and without it, compared byte for byte. Identical
 * stdout, identical stderr and the same exit code means the flag was accepted and had no effect —
 * a silently dropped flag. A flag that is read but invisible on these fixtures (and a flag that is
 * refused by name) are the two ways a pair can be identical without being a drop; both are printed
 * so the reader can tell them apart instead of trusting a total.
 *
 * The matrix walks the six fixture-driven commands the sweep also uses, so the denominator is the
 * declared set × those six. Flags outside a command's row are refused by name on this tree — the
 * number refused is printed, because "identical" and "refused" both mean the flag reached nothing.
 *
 * Usage:
 *   npm run build && node scripts/flags-silent-matrix.js [<path-to-checkout>] [--quiet]
 *
 * The checkout defaults to this tree; the figure in CHANGELOG.md is the number this prints for
 * the commit that ships it:
 *   npm run build && node scripts/flags-silent-matrix.js .
 */
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const target = path.resolve(process.argv[2] || ".");
const quiet = process.argv.includes("--quiet");
const cli = path.join(target, "dist", "cli.js");
const sourcePath = path.join(target, "src", "cli.ts");

if (!fs.existsSync(cli)) {
  console.error(`no build at ${cli} — run \`npm run build\` in ${target} first`);
  process.exit(2);
}

// The declared set, read from the parser itself rather than remembered from prose.
const source = fs.readFileSync(sourcePath, "utf8");
const declaredSet = (name) => {
  const match = source.match(new RegExp(`const ${name} = new Set<[^>]*>\\(\\[([\\s\\S]*?)\\]\\)`))
    || source.match(new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`));
  if (!match) throw new Error(`cannot find ${name} in ${sourcePath}`);
  return [...match[1].matchAll(/"(--[a-z-]+)"/g)].map((m) => m[1]);
};
const valueFlags = declaredSet("VALUE_FLAGS");
const booleanFlags = declaredSet("BOOLEAN_FLAGS");
const declared = [...valueFlags, ...booleanFlags].sort();

// A value per value-flag, chosen so that a command which *reads* the flag cannot produce the same
// bytes as the run without it. That is the whole measurement: a probe set to the value the run
// already uses (`--port 8320` against a gateway already on 8320, `--rates` pointing at the table the
// fixtures already price with, `--provider openai` where openai is already the default) makes a read
// flag indistinguishable from a dropped one and silently deflates the count. Each entry below is
// therefore distinct from every default and from the fixture's own argv.
const probeRates = path.join(os.tmpdir(), `cacheproof-matrix-rates-${process.pid}.json`);
{
  const rates = JSON.parse(fs.readFileSync(path.join(target, "rates", "rates.json"), "utf8"));
  const model = rates.providers.anthropic.models["claude-3-5-sonnet"];
  model.input_per_mtok = Number((model.input_per_mtok * 1.5).toFixed(4));
  rates.display = `${rates.display} — matrix probe`;
  fs.writeFileSync(probeRates, JSON.stringify(rates));
}

// Per run, so `check --baseline` is measured against a file that does not exist and a second run of
// this script cannot inherit a baseline the first one's `--write-baseline` pair wrote.
const baselineFile = path.join(os.tmpdir(), `cacheproof-matrix-baseline-${process.pid}.json`);

const probe = {
  "--provider": "deepseek",
  "--model": "claude-opus-5-5",
  "--rates": probeRates,
  "--max-miss-multiple": "99",
  "--calls": "3",
  "--tokens-prefix": "1234",
  "--tokens-total": "5678",
  "--port": "8399",
  "--upstream": "https://api.openai.test",
  "--baseline": baselineFile,
  "--write-baseline": baselineFile,
};

// The six commands, driven by fixtures that exist in every checkout. `gateway` gets a port chosen at
// run time: a fixed 8320 collides with a developer's own gateway (or with a second copy of this run)
// and turns "server started" into "exit 1 both ways", which reads as identical output and inflates
// the count with a pair that never ran.
const net = require("net");
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const bases = {
  check: ["check", "samples/008.json", "samples/008.json"],
  diff: ["diff", "samples/008.json", "samples/009.json"],
  price: ["price", "--tokens-prefix", "1000", "--tokens-total", "2000"],
  usage: ["usage", "test/provider-usage/cap-2.json"],
  gateway: ["gateway"],
  rules: ["rules"],
};

// The matrix is worthless if it grades a copy of the tables. The flag axis is parsed out of
// `src/cli.ts` and the command axis is the literal above, so both are checked against the build the
// matrix spawns: with `src` ahead of `dist` every unknown-option rejection would otherwise be
// reported as "changed the output, so the flag is read there", with exit 0 and no warning. A parse
// that drifts from the build is a hard error, not a note.
const cliModule = require(cli);
const required = (name, value) => {
  if (value === undefined) throw new Error(`${cli} does not export ${name} — rebuild ${target}`);
  return value;
};
const buildFlags = [...required("ACCEPTED_FLAGS", cliModule.ACCEPTED_FLAGS)].sort();
const buildCommands = [...required("COMMANDS", cliModule.COMMANDS)];
const drift = [];
if (buildFlags.join(" ") !== declared.join(" ")) {
  drift.push(`flags: src ${declared.join(" ")} | build ${buildFlags.join(" ")}`);
}
const missingCommands = Object.keys(bases).filter((command) => !buildCommands.includes(command));
if (missingCommands.length > 0) {
  drift.push(
    `commands: the matrix drives ${missingCommands.join(", ")}, which the build's COMMANDS does not declare (${buildCommands.join(", ")})`,
  );
}
if (drift.length > 0) {
  console.error(`the parsed tables are not the build's tables — refusing to measure a copy (rebuild ${target})`);
  for (const line of drift) console.error(`  ${line}`);
  process.exit(1);
}

const timeout = Number(process.env.MATRIX_TIMEOUT_MS || 4000);
function run(args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: target,
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
    env: { ...process.env, NO_COLOR: "1" },
  });
  return {
    code: result.status,
    out: result.stdout || "",
    err: result.stderr || "",
    signal: result.signal || null,
  };
}

const pairs = [];
for (const [command, base] of Object.entries(bases)) {
  for (const flag of declared) {
    pairs.push({ command, flag, base });
  }
}

const dropped = [];
const identicalNonZero = [];
const refusedBy = [];
const different = [];
const instrumentFailures = [];

const argvFor = (pair, base) => (pair.flag in probe ? [...base, `${pair.flag}=${probe[pair.flag]}`] : [...base, pair.flag]);
const label = (pair) => `${pair.command} ${pair.flag}`;

async function measure() {
  for (const pair of pairs) {
    // A gateway pair is measured on the same port in both runs, so the startup line is comparable and
    // a real bind failure shows up as a failure rather than as two identical errors.
    let base = pair.base;
    let bare = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const port = pair.command === "gateway" ? await freePort() : null;
      base = port ? [...pair.base, "--port", String(port)] : pair.base;
      bare = run(base);
      if (!port || /listening on/.test(bare.out)) break;
      bare = null;
    }
    if (!bare) {
      instrumentFailures.push(pair);
      continue;
    }
    const withFlag = run(argvFor(pair, base));
    const identical = bare.code === withFlag.code && bare.out === withFlag.out && bare.err === withFlag.err;
    // The refusal wording is the CLI's own: "--port is only valid on gateway, not check" when some
    // command reads the flag and "--help is not valid on any command" when none does. Both name the
    // flag on stderr and exit 2, which is how a refusal is told apart from a drop.
    const refused =
      withFlag.code === 2 && new RegExp(`${pair.flag} is (only valid on|not valid on)`).test(withFlag.err);
    if (refused) {
      // Refused by name: the flag never reaches a behaviour to ignore.
      refusedBy.push(pair);
    } else if (!identical) {
      different.push(pair);
    } else if (withFlag.code === 0) {
      dropped.push(pair);
    } else {
      identicalNonZero.push({
        ...pair,
        detail: withFlag.signal ? `never exits (${withFlag.signal})` : `exit ${withFlag.code} both ways`,
      });
    }
  }

  const identicalTotal = dropped.length + identicalNonZero.length;
  const headResult = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: target, encoding: "utf8" });
  const head = headResult.status === 0 ? headResult.stdout.trim() : "";
  console.log(`${declared.length} declared flags (${valueFlags.length} value, ${booleanFlags.length} boolean) × ${Object.keys(bases).length} commands = ${pairs.length} pairs`);
  // A blank SHA used to print as "at " and read as provenance. Say what it is instead.
  console.log(`measured against ${target} at ${head || "(no git HEAD — not a checkout)"}`);
  console.log("");
  console.log(`${identicalTotal} of the ${pairs.length} pairs produced byte-identical output with the flag and without it (stdout, stderr and exit code all equal).`);
  console.log("");
  if (identicalTotal > 0) {
    // Identical is evidence, not a verdict: a flag that is read can still be invisible on these
    // fixtures. Every pair is named so the reader judges the list instead of the total.
    console.log(`  ${identicalTotal} identical pair(s) — read-but-invisible on this fixture, or dropped:`);
    for (const pair of dropped) console.log(`    ${label(pair)} — exit 0`);
    if (!quiet) for (const pair of identicalNonZero) console.log(`    ${label(pair)} — ${pair.detail}`);
  }
  if (refusedBy.length > 0) {
    console.log("");
    console.log(`  ${refusedBy.length} pair(s) were refused by name on stderr (exit 2), so accepted-and-ignored is gone there.`);
  }
  if (!quiet) {
    console.log("");
    console.log(`${different.length} pair(s) changed the output, so the flag is read there.`);
  }
  if (instrumentFailures.length > 0) {
    // A server that never started is not evidence of anything: fail instead of counting it.
    console.log("");
    console.log(`  INSTRUMENT FAILURE — no startup line after 3 ports, ${instrumentFailures.length} pair(s): ${instrumentFailures.map(label).join(", ")}`);
    process.exitCode = 3;
  }
}

async function main() {
  try {
    await measure();
  } finally {
    // The probes live in the temp dir; one file per run left behind is litter, not a receipt.
    for (const file of [probeRates, baselineFile]) {
      try {
        fs.unlinkSync(file);
      } catch {
        // already gone
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});

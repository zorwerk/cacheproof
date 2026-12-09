#!/usr/bin/env node
/**
 * cacheproof — find the byte that killed your prompt cache, and what it cost.
 *
 * Exit codes are the contract:
 *   0  clean (or the gate's threshold was met)
 *   1  broken cached prefix, over the threshold
 *   2  cannot decide — bad input, incomparable payloads, no breakpoint declared
 *
 * Zero runtime dependencies by design: a tool that needs a key, a network call or
 * an install step cannot be tested by the reviewer who decides whether to star it.
 */

import * as fs from "fs";
import * as path from "path";
import { Json, byteSlice, estimateTokens, firstDivergence } from "./canonical";
import { Change, diffJson } from "./diff";
import { RULE_DESCRIPTIONS, RULE_IDS, classify } from "./classify";
import {
  BaselineEntry,
  BaselineError,
  BaselineFile,
  buildEntry,
  compareEntry,
  loadBaseline,
  shapeDrifted,
  writeBaseline,
} from "./baseline";
import {
  Provider,
  PROVIDERS,
  IngestError,
  Ingested,
  ingest,
  isInCachedRegion,
} from "./ingest";
import { PriceInput, RateError, computePrice, loadRates, rateOnBasis, resolveRate } from "./price";
import {
  BillScope,
  OMIT_LINE,
  ReportContext,
  billScope,
  prefillLine,
  prefillScope,
  renderHuman,
  renderJson,
  writeBasisLine,
} from "./report";
import {
  UsageError,
  inspectUsageFile,
  priceUsageFiles,
  renderPricedUsageHuman,
  renderUsageHuman,
} from "./usage";
import { RateBasis, hasOffpeakRates, selectRateBasis } from "./basis";
import { createGatewayServer } from "./gateway/proxy";

import { VERSION } from "./version";
export { VERSION };

interface Parsed {
  command: string;
  positionals: string[];
  flags: Map<string, string | true>;
}

const VALUE_FLAGS = new Set([
  "--provider",
  "--model",
  "--rates",
  "--max-miss-multiple",
  "--calls",
  "--tokens-prefix",
  "--tokens-total",
  "--port",
  "--upstream",
  "--baseline",
  "--write-baseline",
]);

// Boolean flags consume nothing. Listed separately so `--json=true` stays accepted while an
// unknown key can never be mistaken for one of these.
const BOOLEAN_FLAGS = new Set(["--help", "--version", "--json", "--fail-on-new-miss", "--price"]);

// Fail closed: an option key outside the two sets above is an unknown option, never a silently
// ignored token. A one-character typo is how a documented flag becomes a no-op — `--rate
// /tmp/x10.json` parses as "unknown key, use the built-in table", turning a 10x pricing input into
// the default table with no diagnostic, and `--jsn` prints prose into a pipeline that asked for
// JSON. Neither is detectable downstream, so the CLI refuses to run at all (stderr + exit 2).
const KNOWN_FLAGS = new Set<string>([...VALUE_FLAGS, ...BOOLEAN_FLAGS]);

/**
 * Which commands actually READ which flag. The parser accepts any known flag anywhere and
 * `--help` advertises each one once, so this table is what keeps the two surfaces honest — the
 * third possibility, accepted and advertised and then ignored, is silent: `check --tokens-prefix
 * 640` and `price --baseline b.json` both exited 0 with byte-identical output to the same run
 * without the flag. That is the `usage --price --calls N` defect one command over, and silence
 * reads as arithmetic, which is why it is worse than a missing flag.
 *
 * A command that is handed a flag outside its row refuses it by name (exit 2) instead of running.
 */
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  check: [
    "--provider",
    "--model",
    "--rates",
    "--max-miss-multiple",
    "--calls",
    "--json",
    "--baseline",
    "--write-baseline",
    "--fail-on-new-miss",
  ],
  // `diff` prints no price, so only the flags that decide WHAT is compared are read: --provider
  // selects the cache mode (an Anthropic capture with no breakpoint cannot be compared at all,
  // an implicit-prefix provider can), and --json selects the format.
  diff: ["--provider", "--json"],
  price: ["--provider", "--model", "--rates", "--calls", "--tokens-prefix", "--tokens-total", "--json"],
  // `--provider`/`--model`/`--rates` are read only together with --price: an unpriced usage
  // report is read out of the payload's own numbers, so a rate table changes nothing in it.
  usage: ["--provider", "--model", "--rates", "--calls", "--price", "--json"],
  rules: [],
  gateway: ["--port", "--upstream", "--provider"],
  // `help` and `version` are COMMANDS (the first positional), not flags: they read no option at
  // all, so `cacheproof help --json` and `cacheproof version --calls 5` are refused by name rather
  // than printing the bare document. An empty row is what makes the refusal loop reach them; the
  // FLAG form (`--help`, `--version`) is handled before the loop and stays conventional.
  help: [],
  version: [],
};

/** The commands that read a flag — the "only valid on …" half of a refusal. */
function ownersOf(flag: string): string[] {
  return Object.keys(COMMAND_FLAGS).filter((command) => (COMMAND_FLAGS[command] as readonly string[]).includes(flag));
}

// Why the flag is out of place, for the refusals where "not this command" is not the whole story.
const FLAG_REFUSAL_REASON: Record<string, string> = {
  "--max-miss-multiple": "the gate applies to check's miss multiple",
  "--baseline": "a baseline records check findings",
  "--write-baseline": "a baseline records check findings",
  "--fail-on-new-miss": "a baseline records check findings",
  "--tokens-prefix": "token counts are a price input",
  "--tokens-total": "token counts are a price input",
  "--port": "only the gateway listens",
  "--upstream": "only the gateway forwards",
  "--price": "it prices a provider usage payload",
  "--json": "this command prints prose, not a document",
  "--calls": "it extrapolates a price, so the command must price",
};

/**
 * The parser's accepted set, exported so `test/run.js` can prove it is the same set `--help`
 * advertises. A flag can be in exactly one of the two and still look documented: parser-only
 * (`--port` was, before this table — accepted on every command and read by one) or help-only
 * (advertised, then refused as unknown).
 */
export const ACCEPTED_FLAGS: readonly string[] = Object.freeze([...KNOWN_FLAGS].sort());

/**
 * The commands the table above declares, exported so `test/run.js` can prove its sweep visits every
 * one of them. The sweep's rows are hand-written, and the only thing that graded them was a floor on
 * the total cell count — a new command with a silently dropped flag would be swept zero times and
 * every green line would still print. The command set has to come from here, not from the test file
 * that is being graded.
 */
export const COMMANDS: readonly string[] = Object.freeze(Object.keys(COMMAND_FLAGS));

function parseArgs(argv: string[]): Parsed {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  let command = "";
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (token.startsWith("--")) {
      const [name, inline] = token.split("=", 2) as [string, string | undefined];
      if (!KNOWN_FLAGS.has(name)) {
        throw new IngestError(`unknown option "${name}"`);
      }
      if (inline !== undefined) {
        flags.set(name, inline);
      } else if (VALUE_FLAGS.has(name)) {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new IngestError(`flag ${name} needs a value`);
        }
        flags.set(name, next);
        i += 1;
      } else {
        flags.set(name, true);
      }
      continue;
    }
    // The same hole in single-dash clothing: `-j` (a typo for --json) used to fall through as a
    // positional and be discarded. A lone "-" stays a legal filename (stdin-style), anything longer
    // that begins with a dash is an option, and an option that is not on the list is a refusal.
    if (token.length > 1 && token.startsWith("-")) {
      throw new IngestError(`unknown option "${token}"`);
    }
    if (!command) {
      command = token;
    } else {
      positionals.push(token);
    }
  }
  return { command: command || "check", positionals, flags };
}

function readPayloads(file: string): Json[] {
  const target = path.resolve(file);
  let raw: string;
  try {
    raw = fs.readFileSync(target, "utf8");
  } catch {
    throw new IngestError(`cannot read ${file}`);
  }
  try {
    return [JSON.parse(raw.replace(/^\uFEFF/, "")) as Json];
  } catch {
    // JSONL: one JSON value per non-empty line.
  }
  const values: Json[] = [];
  const lines = raw.split(/\r?\n/);
  lines.forEach((line, index) => {
    const trimmed = line.replace(/^\uFEFF/, "").trim();
    if (!trimmed) return;
    try {
      values.push(JSON.parse(trimmed) as Json);
    } catch {
      const bomHint = index === 0 && raw.startsWith("\uFEFF") ? " (file starts with a UTF-8 BOM)" : "";
      throw new IngestError(`${file}:${index + 1}: neither a JSON document nor a JSONL line${bomHint}`);
    }
  });
  if (values.length === 0) throw new IngestError(`${file}: empty`);
  return values;
}

function contextAround(text: string, offset: number, radius = 44): string {
  // `offset` is a UTF-8 byte index; slice by bytes so a multi-byte character is
  // never cut in half and the window still lines up with the offset printed.
  return byteSlice(text, Math.max(0, offset - radius), offset + radius).replace(/\n/g, "\\n");
}

function sharedCachedBlocks(a: Ingested, b: Ingested): number {
  let total = 0;
  const limit = Math.min(a.cachedBlockTexts.length, b.cachedBlockTexts.length);
  for (let index = 0; index < limit; index += 1) {
    const left = a.cachedBlockTexts[index];
    if (left === b.cachedBlockTexts[index] && left !== undefined) {
      total += Buffer.byteLength(left, "utf8");
    } else {
      break;
    }
  }
  return total;
}

/**
 * Byte start of the newest turn in A — the first byte the user is *expected* to
 * change on the next call. Everything above it is prefix they meant to keep.
 */
function newestTurnStart(a: Ingested): number | null {
  const record = a.prompt;
  if (!Array.isArray(record.messages) || record.messages.length === 0) return null;
  const lastPath = `messages[${record.messages.length - 1}]`;
  let start: number | null = null;
  for (const span of a.canonical.spans) {
    if (span.path === lastPath || span.path.startsWith(`${lastPath}.`)) {
      if (start === null || span.start < start) start = span.start;
    }
  }
  return start;
}

/** True when the divergence lands above the newest turn: a stable prefix rotted. */
function rottedAboveNewestTurn(a: Ingested, offset: number | null): boolean {
  if (offset === null) return false;
  const start = newestTurnStart(a);
  if (start === null) return false;
  return offset < start;
}

/** Span paths the divergence cuts through — a string or object that is only partly shared. */
function straddlingPaths(a: Ingested, offset: number | null): string[] {
  if (offset === null) return [];
  return a.canonical.spans
    .filter((span) => span.start < offset && offset < span.end)
    .map((span) => span.path);
}

interface CompareOptions {
  provider: Provider;
  model?: string;
  ratesFile?: string;
  maxMissMultiple: number;
  calls: number;
  json: boolean;
}

function comparePair(fileA: string, payloadA: Json, fileB: string, payloadB: Json, options: CompareOptions): { ctx: ReportContext; exitCode: number } {
  const table = loadRates(options.ratesFile);
  const resolved = resolveRate(table, options.provider, options.model);
  const cacheMode = resolved.provider.cache_mode;

  const a = ingest(payloadA, options.provider, fileA);
  const b = ingest(payloadB, options.provider, fileB);

  const offset = firstDivergence(a.canonical.bytes, b.canonical.bytes);
  // Structural diff over the SAME region as the bytes: response-side siblings
  // (`usage`, `id`, `created`) are not prompt changes and must not appear here.
  const changes = diffJson(a.prompt, b.prompt);

  // For an implicit-prefix provider there is no breakpoint to violate: the cached
  // region *is* the shared byte prefix, so it is derived from spans, not from paths.
  let regionA = a;
  let sharedBytes = b.cachedBytes;
  let regionTruncated = false;
  const notes: string[] = ["token counts are estimated as canonical bytes / 4; cacheproof ships no tokeniser"];
  if (options.model && options.model !== resolved.model) {
    notes.push(
      `model "${options.model}" priced with the "${resolved.model}" row` +
        (resolved.rate.model_version ? ` (vendor version ${resolved.rate.model_version})` : ""),
    );
  }

  if (cacheMode === "implicit") {
    const shared = offset ?? b.canonical.bytes.length;
    const straddling = straddlingPaths(a, offset);

    // An implicit provider declares no breakpoint, so "is this cached?" has to be
    // decided from bytes: a divergence above the newest turn means the stable
    // prefix rotted; a divergence inside the newest turn is new content, which
    // costs a miss by design and is not a defect. That distinction is what
    // separates a healthy append from a silent cache kill (F4, F5).
    //
    // Additions are never a breach: a path that did not exist in A cannot have been
    // cached, so an append-only turn is clean by construction — no byte-prefix
    // arithmetic, which sort_keys() breaks anyway (`messages` sorts before
    // `system`, so appending truncates the document prefix at byte 105 while the
    // cached block is 100% intact).
    const additionsOnly = changes.length > 0 && changes.every((change) => change.kind === "array-item-added");
    regionTruncated = !additionsOnly && rottedAboveNewestTurn(a, offset);

    // Only a rotted prefix claims paths: the spans the divergence cuts through.
    // Claiming "every span that ends before the offset" instead let the `messages`
    // container stand in for the whole array, so an appended turn read as a change
    // inside the cached region.
    const claimed = regionTruncated ? straddling : [];
    regionA = { ...a, cachedPaths: claimed, cachedBytes: shared };
    sharedBytes = shared;
    const floor = resolved.provider.implicit_prefix_min_tokens ?? 0;
    if (floor > 0 && estimateTokens(shared) < floor) {
      notes.push(
        `shared prefix ~${estimateTokens(shared)} tok is below ${options.provider}'s ${floor}-token minimum: ` +
          `no cache hit was possible even with an intact prefix`,
      );
    }
  } else {
    sharedBytes = isInCachedRegion(changes[0]?.path ?? "", regionA.cachedPaths)
      ? sharedCachedBlocks(a, b)
      : b.cachedBytes;
    if (offset === null) sharedBytes = b.cachedBytes;
  }

  const classification = classify(regionA, b, changes, { regionTruncated });

  // A change wholly inside the final message under an implicit prefix is not a
  // broken cache: every shared byte above it still hits. It is not "clean" in a
  // reader's sense either — the request changed — so it gets its own named
  // verdict instead of CLEAN sitting under a shared figure smaller than the
  // prompt (F2). Appends stay CLEAN: a growing chat is the healthy shape and
  // must not warn (F4/F5), so only non-addition changes qualify.
  //
  // `some`, not `every`: editing the final message and then continuing the
  // conversation (one appended turn) is the same in-place edit with new content
  // after it — the append does not undo what the reader needs to see. The
  // `!classification.inCachedRegion` guard above already keeps a change in the
  // cached region BROKEN, so a mixed pair cannot swallow real prefix rot.
  const lastMessagePath =
    Array.isArray(a.prompt.messages) && a.prompt.messages.length > 0
      ? `messages[${a.prompt.messages.length - 1}]`
      : null;
  const inFinalMessage = (change: Change): boolean =>
    lastMessagePath !== null &&
    (change.path === lastMessagePath ||
      change.path.startsWith(`${lastMessagePath}.`) ||
      change.path.startsWith(`${lastMessagePath}[`));
  const changedAfterCachedRegionOffset =
    cacheMode === "implicit" &&
    !classification.inCachedRegion &&
    offset !== null &&
    changes.length > 0 &&
    changes.some(inFinalMessage)
      ? offset
      : null;

  const prefixBytes = cacheMode === "implicit" ? sharedBytes : b.cachedBytes;
  const priceInput: PriceInput = {
    prefixTokens: estimateTokens(prefixBytes),
    totalTokens: estimateTokens(b.canonical.bytes.length),
  };
  // The write leg being priced is B's: a miss rewrites THIS request, so the TTL B
  // declares is the one that bills. A TTL declared only in A is not read — that
  // request is not the one being written.
  const declaredTtl = b.cacheTtl
    ? { ttl: b.cacheTtl, path: b.cacheTtlPath ?? "request B" }
    : undefined;
  // The rate BASIS is B's for the same reason: B is the call this run prices, and a
  // vendor that publishes time-of-day rates bills by the call's own timestamp. It is
  // decided ONCE here and handed to every leg below — prefill, write, and the bill's
  // output leg — because a figure that mixed columns inside one report could not be
  // read or checked against `usage --price`.
  const { basis, reason: basisReason } = selectRateBasis(b.created, resolved.rate);
  const price = computePrice(
    priceInput,
    resolved.rate,
    cacheMode,
    declaredTtl,
    `rate row ${options.provider}/${resolved.model}`,
    basis,
  );

  const broken = classification.inCachedRegion;
  // A provider-reported miss cannot be priced from bytes (the pricer reads no
  // usage yet), so --max-miss-multiple cannot excuse it: the provider's own
  // number is the evidence, and the run fails on it.
  const providerReportedMiss = classification.rule === "provider-reported-miss";
  const overGate = broken && (providerReportedMiss || price.multiple > options.maxMissMultiple);
  const exitCode = overGate ? 1 : 0;

  if (broken && !overGate) {
    notes.push(
      `the cached prefix broke but the miss multiple (${price.multiple.toFixed(2)}x) is within ` +
        `--max-miss-multiple ${options.maxMissMultiple.toFixed(2)}: allowed by the gate, still worth fixing`,
    );
  }
  if (providerReportedMiss) {
    notes.push(
      "the provider reported this miss, so the run fails regardless of --max-miss-multiple; " +
        "the cost of a provider-reported miss is not priced from usage yet",
    );
  }
  if (cacheMode === "explicit" && price.prefixTokens === 0) {
    notes.push("cached prefix is empty — nothing was cacheable in this request");
  }

  // A whole-call bill needs three pieces of evidence, and a missing one is said
  // out loud rather than filled in: BOTH captures' own completion counts, and a
  // rate the row actually carries. `computePrice` priced the prefill legs on the
  // run's ONE basis, so the output leg is picked on that same basis — a bill that
  // mixed columns inside one figure would be worse than either column.
  let bill: BillScope | null = null;
  let billWithheld: string | null = null;
  if (options.calls > 1) {
    const rateLabel = `rate row ${options.provider}/${resolved.model}`;
    const outputPeak = resolved.rate.output_per_mtok;
    const outputPick =
      typeof outputPeak === "number" && Number.isFinite(outputPeak)
        ? rateOnBasis(resolved.rate, "output_per_mtok", basis, rateLabel)
        : null;
    if (providerReportedMiss) {
      billWithheld =
        "the provider reported the miss, so the prefill legs here are not priced from these bytes — " +
        "a bill would be half measured and half assumed";
    } else if (!a.completion && !b.completion) {
      billWithheld =
        "neither capture carries a usage completion count (usage.completion_tokens), and output tokens " +
        "are not estimated from bytes";
    } else if (!a.completion || !b.completion) {
      billWithheld =
        `only capture ${a.completion ? "A" : "B"} reports a usage completion count, so billing one ` +
        "capture's output as both would be an assumption";
    } else if (outputPick === null) {
      billWithheld =
        `${rateLabel} declares no output_per_mtok, so the ${b.completion.tokens} reported completion ` +
        "tok/call have no rate to bill at";
    } else {
      // B is the request this run prices, so its completion is the one extrapolated;
      // when A disagrees that is a finding, not a number to average.
      bill = billScope(
        options.calls,
        price.hitCost,
        price.missCost,
        b.completion.tokens,
        b.completion.path,
        outputPick.per_mtok,
        outputPick.field,
        basis,
      );
      if (a.completion.tokens !== b.completion.tokens) {
        notes.push(
          `response A reported ${a.completion.tokens} completion tok and B ${b.completion.tokens}; ` +
            "the bill prices B's, because B is the request whose bytes and prefix this run prices",
        );
      }
    }
  }

  const ctx: ReportContext = {
    version: VERSION,
    provider: options.provider,
    model: resolved.model,
    rates: table,
    aBytes: a.canonical.bytes.length,
    bBytes: b.canonical.bytes.length,
    cachedBytesA: a.cachedBytes,
    cachedBytesB: b.cachedBytes,
    sharedBytes,
    regionBasis: cacheMode === "implicit" ? "shared_prefix" : "cached_blocks",
    breakpointPath: cacheMode === "explicit" ? a.breakpointPath : undefined,
    offset,
    contextA: offset === null ? "" : contextAround(a.canonical.text, offset),
    contextB: offset === null ? "" : contextAround(b.canonical.text, offset),
    classification,
    changes,
    changedAfterCachedRegionOffset,
    price,
    basis,
    basisReason,
    basisFromCreated: b.created,
    basisPrinted: b.created !== null || hasOffpeakRates(resolved.rate),
    maxMissMultiple: options.maxMissMultiple,
    calls: options.calls,
    bill,
    billWithheld,
    notes,
    clean: !broken,
    exitCode,
  };

  return { ctx, exitCode };
}

function explainRules(): string {
  // Interpolate the constant: a standalone version literal in this banner drifted once already (F1).
  const lines = [`cacheproof ${VERSION} — rule ids`, ""];
  // RULE_IDS is the single source of truth: the help line and this listing are
  // both derived from its length, so a seventh rule cannot leave stale prose (F3).
  for (const id of RULE_IDS) {
    lines.push(`  ${id}`);
    lines.push(`      ${RULE_DESCRIPTIONS[id]}`);
  }
  lines.push("");
  lines.push("Exit codes: 0 clean · 1 broken prefix over the gate · 2 cannot decide");
  return `${lines.join("\n")}\n`;
}

const HELP = `cacheproof ${VERSION} — find the byte that killed your prompt cache, and what it cost.

Usage
  cacheproof check <a.json> <b.json> [options]   compare two captured requests and gate
  cacheproof check <run.jsonl> [options]         compare consecutive requests in a run
  cacheproof diff  <a.json> <b.json> [options]   offset + structural changes, no gate
  cacheproof price --tokens-prefix N --tokens-total M --provider P --model M [options]
  cacheproof usage <response.json> [more.json ...] [--price --provider P] [--model M] [--rates F] [--json]
  cacheproof rules                               list all ${RULE_IDS.length} rule ids
  cacheproof gateway [--port N] [--upstream URL] [--provider P]
                                                 run the local caching proxy in front of a vendor API

Options
  --provider anthropic|openai|deepseek   default anthropic (required for usage --price)
  --model <name>                         default: the provider's default in rates.json
                                         (on usage --price it overrides the payload's reported model)
  --rates <file>                         replace the rate table (data, not code)
  --max-miss-multiple <n>                default 1.0; exit 1 when the miss multiple exceeds it
  --calls <n>                            also show the extrapolated PREFILL cost
                                         (on usage --price: the priced bill at n calls,
                                         all five token classes, one capture's shape)
  --price                                price provider usage rows using rates.json (requires --provider)
  --json                                 machine-readable output
  --write-baseline <file>                record this run's findings as the known set
  --baseline <file>                      compare this run against a recorded baseline
  --fail-on-new-miss                     with --baseline: exit 1 only for a finding the
                                         baseline has never seen, never for a known one
  --port <n>                             gateway only: local port to listen on (default 8320)
  --upstream <url>                       gateway only: base URL to forward to
  --help, --version                      print this text / the version

Every option above is read by the commands named beside it and nowhere else: a flag a command
does not read is refused by name (exit 2), never accepted and then ignored — "check --tokens-prefix
640" and "price --baseline b.json" exit 2 saying so, because identical output would read as an
answer to the question the flag asked.

On price, the miss/hit multiple is withheld unless both --provider and --model are given
(the provider default is a convention, not a measurement). An unknown option is refused (exit 2)
and named on stderr, never ignored: a misspelled key must not silently change the output, the
price or the gate.

Exit codes
  0 clean   1 broken cached prefix over the gate   2 cannot decide (bad input / incomparable)

  With --baseline and --fail-on-new-miss the gate changes shape: a finding already recorded in the
  baseline exits 0 even when it exceeds --max-miss-multiple, and only a finding the baseline has never
  seen exits 1. Exit 2 is unchanged. Without --fail-on-new-miss the baseline is informational and cannot
  loosen the gate.

Nothing leaves your machine: no network, no keys, no telemetry.`;

function main(argv: string[]): number {
  let parsed: Parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`cacheproof: ${(error as Error).message}\n`);
    return 2;
  }

  // The FLAG form (`cacheproof --help`, `cacheproof check … --version`) is conventional: it prints
  // the document and reads nothing else, so it is answered before the table. The COMMAND spellings
  // `help` and `version` are commands like any other and are graded below — a row placed under this
  // return could never fire, which is why the refusal loop sits ABOVE them.
  if (parsed.flags.has("--help")) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (parsed.flags.has("--version")) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  // The table is the CLI's command set, not a description of one: a dispatch branch with no row
  // reads no flags, so every flag handed to it would be accepted and dropped — and such a command
  // is invisible to a sweep whose command axis is `COMMAND_FLAGS`' keys. So an unknown command is
  // refused here, above every dispatch branch, before any flag can be dropped. `help` and `version`
  // are in the table and are graded below.
  if (!Object.hasOwn(COMMAND_FLAGS, parsed.command)) {
    process.stderr.write(`cacheproof: unknown command "${parsed.command}" (see --help)\n`);
    return 2;
  }

  // Refuse, by name, any flag this command does not read — before the command prints anything.
  // A rejection is loud and a silent no-op looks like arithmetic, so the flag the caller typed is
  // the flag the message names, together with the commands that do read it. The guard above makes
  // a row certain, so this loop has no unguarded path.
  const allowedFlags: readonly string[] = COMMAND_FLAGS[parsed.command]!;
  for (const flag of parsed.flags.keys()) {
    if (allowedFlags.includes(flag)) continue;
    const owners = ownersOf(flag);
    const where = owners.length > 0 ? `only valid on ${owners.join(", ")}` : "not valid on any command";
    const why = FLAG_REFUSAL_REASON[flag];
    process.stderr.write(
      `cacheproof: ${flag} is ${where}, not ${parsed.command}${why ? ` — ${why}` : ""}\n`,
    );
    return 2;
  }

  // Reached only with no flags to refuse: the two command spellings print the same documents the
  // flags do. They live BELOW the loop on purpose — `help --json` must be refused, not printed.
  if (parsed.command === "help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (parsed.command === "version") {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  if (parsed.command === "rules") {
    process.stdout.write(explainRules());
    return 0;
  }

  if (parsed.command === "gateway") {
    const portFlag = parsed.flags.get("--port");
    const port = typeof portFlag === "string" ? parseInt(portFlag, 10) : 8320;
    if (isNaN(port) || port <= 0 || port > 65535) {
      process.stderr.write("cacheproof: --port must be a valid port number (1-65535)\n");
      return 2;
    }
    const upstreamFlag = parsed.flags.get("--upstream");
    const upstreamUrl = typeof upstreamFlag === "string" ? upstreamFlag : "https://api.openai.com";
    const providerFlag = parsed.flags.get("--provider");
    const targetProvider = typeof providerFlag === "string" ? providerFlag : "openai";

    const server = createGatewayServer({
      port,
      upstreamUrl,
      targetProvider,
    });

    server.listen(port, "127.0.0.1", () => {
      process.stdout.write(
        `[cacheproof-gateway] v${VERSION} listening on http://127.0.0.1:${port} -> ${upstreamUrl} (${targetProvider})\n`
      );
    });

    return 0;
  }

  const providerFlag = parsed.flags.get("--provider");
  const provider = (typeof providerFlag === "string" ? providerFlag : "anthropic") as Provider;
  if (!PROVIDERS.includes(provider)) {
    process.stderr.write(`cacheproof: unknown provider "${String(providerFlag)}" (${PROVIDERS.join(", ")})\n`);
    return 2;
  }
  const json = parsed.flags.has("--json");
  const modelFlag = parsed.flags.get("--model");
  const ratesFlag = parsed.flags.get("--rates");
  const gateFlag = parsed.flags.get("--max-miss-multiple");
  const callsFlag = parsed.flags.get("--calls");

  const maxMissMultiple = typeof gateFlag === "string" ? Number(gateFlag) : 1.0;
  if (!Number.isFinite(maxMissMultiple) || maxMissMultiple < 1) {
    process.stderr.write("cacheproof: --max-miss-multiple must be a number >= 1\n");
    return 2;
  }
  const calls = typeof callsFlag === "string" ? Number(callsFlag) : 1;
  if (!Number.isFinite(calls) || calls < 1) {
    process.stderr.write("cacheproof: --calls must be a number >= 1\n");
    return 2;
  }

  const options: CompareOptions = {
    provider,
    model: typeof modelFlag === "string" ? modelFlag : undefined,
    ratesFile: typeof ratesFlag === "string" ? ratesFlag : undefined,
    maxMissMultiple,
    calls,
    json,
  };

  try {
    if (parsed.command === "price") {
      const table = loadRates(options.ratesFile);
      const resolved = resolveRate(table, provider, options.model);
      const prefixFlag = parsed.flags.get("--tokens-prefix");
      const totalFlag = parsed.flags.get("--tokens-total");
      const prefixTokens = Number(prefixFlag);
      const totalTokens = Number(totalFlag);
      if (!Number.isFinite(prefixTokens) || !Number.isFinite(totalTokens)) {
        process.stderr.write("cacheproof: price needs --tokens-prefix and --tokens-total\n");
        return 2;
      }
      if (totalTokens < prefixTokens) {
        process.stderr.write("cacheproof: --tokens-total must be >= --tokens-prefix\n");
        return 2;
      }
      const price = computePrice(
        { prefixTokens, totalTokens },
        resolved.rate,
        resolved.provider.cache_mode,
        undefined,
        `rate row ${provider}/${resolved.model}`,
        // No capture, so no `created`: a calculation is always peak, and the report
        // says so rather than letting a reader assume a time-of-day discount.
        "peak",
      );
      const bothNamed = typeof providerFlag === "string" && typeof modelFlag === "string";
      const reproduceParts = [
        "cacheproof",
        "price",
        "--provider",
        provider,
        "--model",
        options.model ?? resolved.model,
        "--tokens-prefix",
        String(price.prefixTokens),
        "--tokens-total",
        String(price.totalTokens),
      ];
      if (options.ratesFile) reproduceParts.push("--rates", options.ratesFile);
      if (calls > 1) reproduceParts.push("--calls", String(calls));
      const invocation = reproduceParts.join(" ");
      const withheldReason = bothNamed
        ? null
        : `withheld — name --provider and --model; the default (${provider}/${resolved.model}) is a different claim`;

      if (json) {
        process.stdout.write(`${JSON.stringify(
            {
              tool: "cacheproof",
              version: VERSION,
              provider,
              model: resolved.model,
              model_requested: options.model ?? null,
              model_version: resolved.rate.model_version ?? null,
              ...price,
              multiple: bothNamed ? price.multiple : null,
              ...(withheldReason ? { multiple_withheld: withheldReason } : {}),
              // A calculation declares its write assumption too: --tokens-* names
              // no cache_control, so the TTL here is always the 5m default and the
              // document says so rather than leaving it to be inferred from the bill.
              write: price.write,
              // No capture, so no `created`: this command prices the peak column and
              // says so, rather than leaving a reader to infer a basis from the row.
              basis: { basis: "peak" as RateBasis, reason: "no captured request — --tokens-* carries no created timestamp" },
              invocation,
              calls,
              // Same scoped block `check` emits, from the same builder: this
              // document is a calculation rather than a comparison, but a figure
              // that names its boundary must be named identically in both.
              prefill: prefillScope(calls, price.hitCost, price.missCost),
            },
            null,
            2,
          )}\n`);
      } else {
        // This command reads no capture, so it can never see a `cache_control.ttl`.
        // Saying that out loud is the point: the 5m rate is an assumption, and an
        // assumption printed is one a reader can overrule by running `check`.
        const writeLine = writeBasisLine(
          price.write,
          "no captured request, so no cache_control.ttl to read — the 5m default is assumed",
        );
        process.stdout.write(
          `cacheproof ${VERSION} — ${table.display ?? `pricing as of ${table.as_of}`}\n` +
            `${provider} / ${resolved.model}` +
            (options.model && options.model !== resolved.model
              ? `  (resolved from "${options.model}")`
              : "") +
            `\n\n` +
            `prefix ${price.prefixTokens} tok · tail ${price.tailTokens} tok · total ${price.totalTokens} tok\n` +
            `miss ${price.missCost.toFixed(8)} USD · hit ${price.hitCost.toFixed(8)} USD` +
            (bothNamed ? ` · ${price.multiple.toFixed(4)}x\n` : `\nmultiple  ${withheldReason}\n`) +
            (writeLine ? `${writeLine}\n` : "") +
            // Same line `check` prints, from the same vocabulary: the basis was peak
            // because this command read no capture, and that is a statement a reader
            // can act on (run `check` on the captured pair to see the real window).
            `basis  peak (no captured request — --tokens-* carries no created timestamp)\n` +
            // --calls is documented on this command, so it must actually print
            // something: a flag that is advertised and then silent is the same
            // defect as a gate that fails to gate.
            (calls > 1 ? `${prefillLine(calls, price.hitCost, price.missCost)}\n${OMIT_LINE}\n` : "") +
            `reproduce  ${invocation}\n`,
        );
      }
      return 0;
    }

    if (parsed.command === "usage") {
      if (parsed.positionals.length === 0) {
        process.stderr.write("cacheproof: usage needs at least one response JSON file\n");
        return 2;
      }
      // `--provider`, `--model` and `--rates` key the rate table, so on an unpriced report they are
      // the same defect as `--calls` without `--price`: accepted, then read by nothing.
      if (!parsed.flags.has("--price")) {
        for (const flag of ["--provider", "--model", "--rates"]) {
          if (parsed.flags.has(flag)) {
            process.stderr.write(
              `cacheproof: ${flag} needs --price on usage — an unpriced report is read from the payload, not keyed to a rate table\n`,
            );
            return 2;
          }
        }
      }
      if (typeof callsFlag === "string" && !parsed.flags.has("--price")) {
        process.stderr.write(
          "cacheproof: --calls needs --price on usage — an unpriced usage report has no cost to extrapolate\n",
        );
        return 2;
      }
      if (parsed.flags.has("--price")) {
        if (typeof providerFlag !== "string") {
          process.stderr.write(
            "cacheproof: usage --price needs --provider (the rate table is keyed by provider; it cannot be inferred from a usage shape)\n",
          );
          return 2;
        }
        const table = loadRates(options.ratesFile);
        // One captured call, one bill: multiplying each of N different captures by the same
        // call count would be a figure about a shape no single payload has, so refuse it.
        if (calls > 1 && parsed.positionals.length > 1) {
          process.stderr.write(
            "cacheproof: --calls extrapolates one captured call; pass a single file\n",
          );
          return 2;
        }
        const priced = priceUsageFiles(parsed.positionals, {
          provider,
          model: options.model,
          ratesFile: options.ratesFile,
          table,
          calls,
        });
        const mismatches = priced.filter((p) => p.report.reconciliation.status === "mismatch");
        if (json) {
          const toJsonItem = (p: (typeof priced)[number]) => ({
            ...p.report,
            pricing: p.pricing,
          });
          const doc =
            priced.length === 1
              ? { tool: "cacheproof", version: VERSION, ...toJsonItem(priced[0]!) }
              : { tool: "cacheproof", version: VERSION, files: priced.map(toJsonItem) };
          process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
        } else {
          const header = `cacheproof ${VERSION} — provider usage, priced`;
          const showAttribution = priced.length >= 2;
          const body = priced.map((p) => renderPricedUsageHuman(p, showAttribution)).join("\n\n");
          process.stdout.write(`${header}\n\n${body}\n`);
        }
        if (mismatches.length > 0) {
          for (const m of mismatches) {
            process.stderr.write(
              `cacheproof: MISMATCH in ${m.report.file}: ${m.report.reconciliation.detail}\n`,
            );
          }
          return 1;
        }
        return 0;
      }
      // Validate all files before printing anything so a bad second file never leaves partial stdout.
      const reports = parsed.positionals.map((file) => inspectUsageFile(file));
      const mismatches = reports.filter((r) => r.reconciliation.status === "mismatch");
      if (json) {
        const doc =
          reports.length === 1
            ? { tool: "cacheproof", version: VERSION, ...reports[0] }
            : { tool: "cacheproof", version: VERSION, files: reports };
        process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
      } else {
        const header = `cacheproof ${VERSION} — provider usage (no pricing)`;
        const body = reports.map((r) => renderUsageHuman(r)).join("\n\n");
        process.stdout.write(`${header}\n\n${body}\n`);
      }
      if (mismatches.length > 0) {
        for (const m of mismatches) {
          process.stderr.write(
            `cacheproof: MISMATCH in ${m.file}: ${m.reconciliation.detail}\n`,
          );
        }
        return 1;
      }
      return 0;
    }

    // No command check here any more: `main` refuses a command the table does not name before any
    // dispatch branch can run, so reaching this point means `check` or `diff`.
    // Baselines belong to `check`: `diff` has no gate to affect, and the flag-table refusal above
    // already names --baseline/--write-baseline/--fail-on-new-miss on every other command.
    const baselineFlag = parsed.flags.get("--baseline");
    const writeBaselineFlag = parsed.flags.get("--write-baseline");
    const failOnNewMiss = parsed.flags.has("--fail-on-new-miss");
    const baselineFile = typeof baselineFlag === "string" ? baselineFlag : undefined;
    const writeBaselineFile = typeof writeBaselineFlag === "string" ? writeBaselineFlag : undefined;

    if (baselineFile !== undefined && writeBaselineFile !== undefined) {
      process.stderr.write(
        "cacheproof: --baseline and --write-baseline do not combine; write one run, then gate against it\n",
      );
      return 2;
    }
    if (failOnNewMiss && baselineFile === undefined) {
      process.stderr.write(
        "cacheproof: --fail-on-new-miss needs --baseline <file> — there is nothing to compare a run against\n",
      );
      return 2;
    }
    if (writeBaselineFile !== undefined && failOnNewMiss) {
      process.stderr.write(
        "cacheproof: --write-baseline records findings, it does not gate; drop --fail-on-new-miss\n",
      );
      return 2;
    }

    let baseline: BaselineFile | undefined;
    if (baselineFile !== undefined) baseline = loadBaseline(baselineFile);

    const [first, second] = parsed.positionals;
    if (!first) {
      process.stderr.write(`cacheproof: ${parsed.command} needs at least one file\n`);
      return 2;
    }

    const pairs: Array<[string, Json, string, Json]> = [];
    if (second) {
      const left = readPayloads(first);
      const right = readPayloads(second);
      if (left.length !== 1 || right.length !== 1) {
        process.stderr.write("cacheproof: when two files are given, each must hold exactly one JSON request\n");
        return 2;
      }
      pairs.push([first, left[0] as Json, second, right[0] as Json]);
    } else {
      const run = readPayloads(first);
      if (run.length < 2) {
        process.stderr.write(`cacheproof: ${first} holds a single request; pass the next request as a second file\n`);
        return 2;
      }
      for (let index = 0; index < run.length - 1; index += 1) {
        pairs.push([
          `${first}#${index + 1}`,
          run[index] as Json,
          `${first}#${index + 2}`,
          run[index + 1] as Json,
        ]);
      }
    }

    let worstExit = 0;
    const rendered: string[] = [];
    const recorded: BaselineEntry[] = [];
    for (const [fileA, payloadA, fileB, payloadB] of pairs) {
      const { ctx, exitCode } = comparePair(fileA, payloadA, fileB, payloadB, options);
      let pairExit = exitCode;

      const entry = buildEntry(ctx.classification);
      if (writeBaselineFile !== undefined) {
        if (entry) recorded.push(entry);
      } else if (baseline !== undefined) {
        const status = compareEntry(entry, baseline);
        ctx.baseline = { file: baselineFile as string, status, key: entry ? entry.key : null };
        if (entry && status === "known" && shapeDrifted(entry, baseline)) {
          ctx.notes.push(
            `baseline: the recorded value shape differs from this run (${entry.shapes.join(",")}); ` +
              `same rule at the same path, so it is still known — not a new miss`,
          );
        }
        // A known finding cannot fail the run: that is the whole point of a
        // baseline. Only a finding the baseline has never seen exits 1.
        if (failOnNewMiss) pairExit = status === "new" ? 1 : 0;
      }

      worstExit = Math.max(worstExit, pairExit);
      if (parsed.command === "diff") {
        if (json) {
          rendered.push(
            JSON.stringify(
              {
                tool: "cacheproof",
                version: VERSION,
                a: fileA,
                b: fileB,
                offset: ctx.offset,
                clean: ctx.clean,
                changes: ctx.changes.map((change: Change) => ({
                  path: change.path,
                  kind: change.kind,
                  index: change.index ?? null,
                })),
              },
              null,
              2,
            ),
          );
        } else {
          const lines = [
            `${fileA} vs ${fileB}`,
            `first divergence: ${ctx.offset === null ? "none" : `byte ${ctx.offset}`}`,
            ...ctx.changes.map((change: Change) => `  ${change.kind.padEnd(18)} ${change.path}`),
          ];
          rendered.push(lines.join("\n"));
        }
      } else {
        rendered.push(json ? renderJson(ctx).trimEnd() : renderHuman(ctx).trimEnd());
      }
    }

    process.stdout.write(`${rendered.join(parsed.command === "check" && !json ? "\n\n" : "\n")}\n`);

    if (writeBaselineFile !== undefined) {
      const written = writeBaseline(writeBaselineFile, recorded);
      const count = Object.keys(written.findings).length;
      process.stderr.write(
        `cacheproof: wrote ${count} finding${count === 1 ? "" : "s"} to ${writeBaselineFile} — ` +
          `gate a later run with --baseline ${writeBaselineFile} --fail-on-new-miss\n`,
      );
      return 0;
    }

    return parsed.command === "diff" ? 0 : worstExit;
  } catch (error) {
    if (
      error instanceof IngestError ||
      error instanceof RateError ||
      error instanceof BaselineError ||
      error instanceof UsageError
    ) {
      process.stderr.write(`cacheproof: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

/**
 * A reader that closes the pipe early (`| head -1`, `| true`, `grep -q`, or a CI
 * step whose consumer dies) makes the next write raise EPIPE. That is the
 * consumer's choice, not a failure of this run: exit 0 with nothing on stderr
 * instead of a stack trace. Anything that is NOT EPIPE is rethrown, never
 * swallowed — a real stream fault must still be visible (F2).
 */
function guardStreams(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (error: NodeJS.ErrnoException) => {
      if (error && error.code === "EPIPE") {
        process.exit(0);
      }
      throw error;
    });
  }
}

if (require.main === module) {
  guardStreams();
  process.exitCode = main(process.argv.slice(2));
}

export { main };

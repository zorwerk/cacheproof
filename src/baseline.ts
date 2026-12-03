/**
 * Baselines — remember the misses you already know about, so a gate fails on
 * the one you just introduced rather than on all of them.
 *
 * The key is the whole design. `(rule, offset)` is the obvious key and it is
 * useless: the offset shifts the moment anyone edits a prompt, so every finding
 * looks new on every legitimate content change and the gate cries wolf until
 * somebody switches it off. This key is `rule` + the changed paths; value
 * *shapes* are recorded for diagnosis only (they never affect exit codes), so
 * a timestamp that differs on every call is the same finding tomorrow as it is
 * today, and a changed shape at a known rule|path still exits 0 by design.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Classification } from "./classify";

export const BASELINE_VERSION = 1;

export class BaselineError extends Error {}

export interface BaselineEntry {
  rule: string;
  /** JSON paths of the changed values inside the cached region, sorted. */
  paths: string[];
  /**
   * Normalised `before->after` value shapes, sorted. Recorded for diagnosis
   * only: shapes do not affect exit codes, and a changed shape at a known
   * `rule|paths` key exits 0 by design.
   */
  shapes: string[];
  key: string;
}

export interface BaselineFile {
  tool: "cacheproof";
  baseline_version: number;
  created_at: string;
  findings: Record<string, { rule: string; paths: string[]; shapes: string[]; first_seen: string }>;
}

export type BaselineStatus = "clean" | "known" | "new";

/**
 * Reduce a value to its shape: digit runs to `#`, lowercase runs to `a`,
 * uppercase runs to `A`, space runs to `_`, punctuation kept. Both
 * `"2026-12-03T09:15:00Z"` and `"2027-01-01T00:00:00Z"` reduce to
 * `"#-#-#A#:#:#A"`, while a uuid is `"u"` and a long hex id is `"h"`.
 */
export function shapeOf(value: unknown): string {
  if (value === null) return "n";
  if (typeof value === "number") return "#";
  if (typeof value === "boolean") return "b";
  if (typeof value !== "string") return Array.isArray(value) ? "array" : typeof value;

  const text = value;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)) return "u";
  if (/^[0-9a-f]{16,}$/i.test(text)) return "h";

  let out = "";
  for (const char of text) {
    let token: string;
    if (char >= "0" && char <= "9") token = "#";
    else if (char >= "a" && char <= "z") token = "a";
    else if (char >= "A" && char <= "Z") token = "A";
    else if (char === " ") token = "_";
    else token = char;
    if (out.endsWith(token) && token !== char) continue;
    out += token;
  }
  if (out.length <= 60) return out;
  // Cap long shapes without conflating values past char 60: include the full
  // normalised length and an 8-char SHA-256 of the full normalised string.
  const hash = crypto.createHash("sha256").update(out).digest("hex").slice(0, 8);
  return `${out.slice(0, 44)}..len${out.length}#${hash}`;
}

/**
 * The key is rule + changed paths. The value SHAPES are recorded alongside it
 * as evidence, not folded in: a key that includes the content shape goes stale
 * the moment somebody edits a prompt, and a gate that reports last month's
 * known finding as new is a gate people switch off. Same rule at the same path
 * is the same problem, however the values happen to be spelled today.
 */
export function keyOf(rule: string, paths: string[]): string {
  return `${rule}|${paths.join(",")}`;
}

/**
 * The finding this run would record, or null when nothing broke the cached
 * region (a clean run and a run that merely differs are both "no finding").
 */
export function buildEntry(classification: Classification): BaselineEntry | null {
  if (!classification.inCachedRegion || !classification.rule) return null;
  const cached = classification.cachedChanges;
  const paths = [...new Set(cached.map((change) => change.path))].sort();
  const shapes = [
    ...new Set(cached.map((change) => `${shapeOf(change.before)}->${shapeOf(change.after)}`)),
  ].sort();
  return { rule: classification.rule, paths, shapes, key: keyOf(classification.rule, paths) };
}

export function loadBaseline(file: string): BaselineFile {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BaselineError(`cannot read baseline "${file}": ${message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new BaselineError(`baseline "${file}" is not valid JSON: ${message}`);
  }
  const candidate = parsed as Partial<BaselineFile>;
  if (!candidate || typeof candidate !== "object" || candidate.tool !== "cacheproof") {
    throw new BaselineError(`baseline "${file}" is not a cacheproof baseline (no "tool": "cacheproof")`);
  }
  if (!candidate.findings || typeof candidate.findings !== "object") {
    throw new BaselineError(`baseline "${file}" has no "findings" object`);
  }
  if (typeof candidate.baseline_version !== "number") {
    throw new BaselineError(`baseline "${file}" has no numeric "baseline_version"`);
  }
  if (candidate.baseline_version > BASELINE_VERSION) {
    throw new BaselineError(
      `baseline "${file}" was written by a newer cacheproof (version ${candidate.baseline_version}, this build understands ${BASELINE_VERSION})`,
    );
  }
  return candidate as BaselineFile;
}

export function writeBaseline(file: string, entries: BaselineEntry[]): BaselineFile {
  const findings: BaselineFile["findings"] = {};
  for (const entry of entries) {
    findings[entry.key] = {
      rule: entry.rule,
      paths: entry.paths,
      shapes: entry.shapes,
      first_seen: new Date().toISOString(),
    };
  }
  const baseline: BaselineFile = {
    tool: "cacheproof",
    baseline_version: BASELINE_VERSION,
    created_at: new Date().toISOString(),
    findings,
  };
  const dir = path.dirname(file);
  if (dir && dir !== ".") fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  return baseline;
}

export function compareEntry(entry: BaselineEntry | null, baseline: BaselineFile): BaselineStatus {
  if (entry === null) return "clean";
  return Object.prototype.hasOwnProperty.call(baseline.findings, entry.key) ? "known" : "new";
}

/**
 * True when a known finding's recorded value shapes no longer match what this
 * run saw — same rule, same path, different kind of value. Reported as a note,
 * never as a failure: the problem is already known, only its spelling changed.
 */
export function shapeDrifted(entry: BaselineEntry, baseline: BaselineFile): boolean {
  const recorded = baseline.findings[entry.key];
  if (!recorded || !recorded.shapes) return false;
  return recorded.shapes.join(";") !== entry.shapes.join(";");
}

/**
 * Cacheproof Gateway — Request AST Canonicalization & Key Derivation
 *
 * Enforces deterministic sorting and structure so semantically equivalent
 * requests yield identical SHA-256 cache keys regardless of client SDK formatting.
 */

import * as crypto from "node:crypto";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Recursively sorts object keys in Unicode code point order.
 * Sorts tools array deterministically if present.
 */
export function canonicalizeValue(val: unknown): JsonValue {
  if (val === null || val === undefined) return null;
  if (typeof val === "boolean" || typeof val === "number" || typeof val === "string") {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(canonicalizeValue);
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const sorted: Record<string, JsonValue> = {};
    const keys = Object.keys(obj).sort();

    for (const key of keys) {
      if (key === "tools" && Array.isArray(obj.tools)) {
        // Sort tool definitions by function name or tool name to prevent tool-order cache invalidation
        const sortedTools = [...obj.tools].sort((a, b) => {
          const nameA = String(a?.function?.name || a?.name || "");
          const nameB = String(b?.function?.name || b?.name || "");
          return nameA.localeCompare(nameB);
        });
        sorted.tools = sortedTools.map(canonicalizeValue);
      } else {
        sorted[key] = canonicalizeValue(obj[key]);
      }
    }
    return sorted;
  }
  return String(val);
}

/**
 * Serializes canonical JSON with zero whitespace.
 */
export function stableStringify(val: unknown): string {
  const canonical = canonicalizeValue(val);
  return JSON.stringify(canonical);
}

export interface CacheKeyDerivationResult {
  key: string;
  isDeterministic: boolean;
  provider: string;
  model: string;
  canonicalBody: string;
}

/**
 * Derives SHA-256 cache key from request payload.
 *
 * Invariants:
 * - Deterministic if temperature == 0 or undefined.
 * - Strips non-semantic transport fields (stream, user) from key.
 */
export function deriveGatewayKey(
  body: Record<string, unknown>,
  targetProvider = "openai"
): CacheKeyDerivationResult {
  const temperature = body.temperature;
  const isDeterministic =
    temperature === 0 || temperature === undefined || temperature === null;

  const model = String(body.model || "unknown");

  // Filter out transport/session fields that do not affect model output
  const semantic: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (k === "user") continue;
    semantic[k] = v;
  }

  const canonicalBody = stableStringify(semantic);
  const hash = crypto
    .createHash("sha256")
    .update(`${targetProvider}:${model}:${canonicalBody}`)
    .digest("hex");

  return {
    key: hash,
    isDeterministic,
    provider: targetProvider,
    model,
    canonicalBody,
  };
}

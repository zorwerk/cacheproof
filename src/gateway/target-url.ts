/**
 * Upstream target resolution.
 *
 * `new URL(req.url, upstreamBase)` resolves a leading-slash path against the
 * ORIGIN, so a base carrying a path lost it: `--upstream https://opencode.ai/zen/go/v1`
 * plus `POST /chat/completions` asked for `https://opencode.ai/chat/completions`
 * and the vendor edge answered 405. Every adopter shape breaks the same way —
 * the OpenAI SDK's `base_url = https://api.openai.com/v1` posts `/chat/completions`,
 * Azure's `/openai/deployments/<id>` posts `/chat/completions?api-version=...`.
 *
 * The join below keeps the base path unless the caller already included it, so
 * both spellings work: a client that sends a path relative to the base, and a
 * client that repeats the base in the path.
 */

import { URL } from "node:url";

function trimTrailingSlash(path: string): string {
  let out = path;
  while (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out === "/" ? "" : out;
}

/**
 * Join an upstream base URL with the request URL received by the gateway.
 *
 * `base` may carry no path (`https://host`), a path with or without a trailing
 * slash (`/v1`, `/v1/`), or a deep path (`/openai/deployments/gpt-5/`).
 * `reqUrl` may be absolute (`/v1/chat/completions`), relative to the base
 * (`/chat/completions`), or repeat the base path. The query string is preserved.
 */
export function resolveUpstreamUrl(base: URL, reqUrl: string | undefined): URL {
  const raw = reqUrl && reqUrl.length > 0 ? reqUrl : "/";
  const qIndex = raw.indexOf("?");
  const rawPath = qIndex === -1 ? raw : raw.slice(0, qIndex);
  const query = qIndex === -1 ? "" : raw.slice(qIndex);

  const basePath = trimTrailingSlash(base.pathname);
  const reqPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;

  let joined: string;
  if (basePath === "") {
    joined = reqPath;
  } else if (reqPath === basePath || reqPath.startsWith(`${basePath}/`)) {
    // The caller already spelled the base into the path — do not double it.
    joined = reqPath;
  } else {
    joined = `${basePath}${reqPath}`;
  }

  return new URL(`${joined}${query}`, base.origin);
}

#!/usr/bin/env bash
# The body of the cacheproof GitHub Action, kept in a script so it can be run
# and tested locally. YAML that has never executed is a comment with indentation:
# everything here is exercised by `npm test` through the same entry point the
# action uses.
#
# Inputs arrive as environment variables (action.yml maps them), so this script
# has no dependency on the Actions runtime and nothing here can accidentally
# read a secret.
#
#   CP_BEFORE, CP_AFTER      captured requests to compare (after may be empty for a run file)
#   CP_BASELINE              baseline file path
#   CP_UPDATE_BASELINE       "true" to record this run as the baseline instead of gating
#   CP_PROVIDER, CP_MODEL, CP_MAX_MISS_MULTIPLE, CP_CALLS
#   CP_OUTPUT                where the JSON report is written
#   CP_COMMAND               the cacheproof command to invoke (default: npx --yes cacheproof@latest)
#
# Exit codes are cacheproof's own, passed through unchanged:
#   0 clean / known   1 new finding   2 cannot decide
set -uo pipefail

: "${CP_BEFORE:?CP_BEFORE is required}"
: "${CP_BASELINE:=.cacheproof-baseline.json}"
: "${CP_UPDATE_BASELINE:=false}"
: "${CP_PROVIDER:=anthropic}"
: "${CP_MAX_MISS_MULTIPLE:=1.0}"
: "${CP_CALLS:=1}"
: "${CP_OUTPUT:=cacheproof-report.json}"
: "${CP_COMMAND:=npx --yes cacheproof@latest}"

args=(check "$CP_BEFORE")
if [ -n "${CP_AFTER:-}" ]; then
  args+=("$CP_AFTER")
fi
args+=(--provider "$CP_PROVIDER" --max-miss-multiple "$CP_MAX_MISS_MULTIPLE" --calls "$CP_CALLS")
if [ -n "${CP_MODEL:-}" ]; then
  args+=(--model "$CP_MODEL")
fi

if [ "$CP_UPDATE_BASELINE" = "true" ]; then
  # Recording, not gating: no --fail-on-new-miss, because there is nothing yet
  # to be new against.
  args+=(--write-baseline "$CP_BASELINE")
else
  if [ ! -f "$CP_BASELINE" ]; then
    echo "cacheproof: no baseline at $CP_BASELINE." >&2
    echo "cacheproof: run this action once with update-baseline: true to record one, then gate against it." >&2
    echo "::error::cacheproof has no baseline to compare against ($CP_BASELINE)"
    exit 2
  fi
  args+=(--baseline "$CP_BASELINE" --fail-on-new-miss)
fi

# Split a shell-quoted command string into NUL-delimited tokens without eval,
# so quoted paths containing spaces (e.g. `node "/path with spaces/cli.js"`)
# stay intact while multi-word commands (`npx --yes cacheproof@latest`) split.
parse_shell_words() {
  node -e '
    const s = process.argv[1] || "";
    const tokens = [];
    let cur = "", inSingle = false, inDouble = false, hasToken = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (inSingle) {
        if (c === "\x27") inSingle = false;
        else cur += c;
      } else if (inDouble) {
        if (c === "\"") inDouble = false;
        else if (c === "\\" && i + 1 < s.length) cur += s[++i];
        else cur += c;
      } else if (c === "\x27") {
        inSingle = true; hasToken = true;
      } else if (c === "\"") {
        inDouble = true; hasToken = true;
      } else if (c === "\\" && i + 1 < s.length) {
        cur += s[++i]; hasToken = true;
      } else if (/\s/.test(c)) {
        if (hasToken) { tokens.push(cur); cur = ""; hasToken = false; }
      } else {
        cur += c; hasToken = true;
      }
    }
    if (inSingle || inDouble) process.exit(2);
    if (hasToken) tokens.push(cur);
    for (const t of tokens) process.stdout.write(t + "\0");
  ' "$1"
}

# The report is always written, including on a failing run: a gate that fails
# without leaving evidence is the thing this tool exists to prevent.
# Resolve CP_COMMAND deliberately: an existing executable file (may contain
# spaces) runs as a single word; otherwise parse shell-quoted words (and optional
# CP_COMMAND_ARGS) so `node "/path with spaces/cli.js"` and `npx --yes ...`
# both work without unsafe word-splitting.
CP_CMD=()
if [ -f "$CP_COMMAND" ] && [ -x "$CP_COMMAND" ]; then
  CP_CMD=( "$CP_COMMAND" )
else
  while IFS= read -r -d '' token; do
    CP_CMD+=("$token")
  done < <(parse_shell_words "$CP_COMMAND")
fi
if [ -n "${CP_COMMAND_ARGS:-}" ]; then
  if [ -e "$CP_COMMAND_ARGS" ]; then
    CP_CMD+=("$CP_COMMAND_ARGS")
  else
    while IFS= read -r -d '' token; do
      CP_CMD+=("$token")
    done < <(parse_shell_words "$CP_COMMAND_ARGS")
  fi
fi

# Verify the resolved command exists and is executable before running anything;
# under `set -uo pipefail` (no -e), a 127 would otherwise leave no report/error.
if [ "${#CP_CMD[@]}" -eq 0 ] || ! command -v "${CP_CMD[0]}" >/dev/null 2>&1; then
  echo "cacheproof: command could not be executed (127): ${CP_COMMAND}${CP_COMMAND_ARGS:+ $CP_COMMAND_ARGS}" >&2
  echo "::error::cacheproof command could not be executed (127): ${CP_COMMAND}${CP_COMMAND_ARGS:+ $CP_COMMAND_ARGS}"
  exit 2
fi

# Capability guard. A gate that cannot gate must not look installed: an older
# cacheproof ignores nothing silently, it exits 2 on an unknown option, and a
# caller reading only "step failed" cannot tell that from a real regression.
# Guard the PROPERTY we need, not a version number we cannot know today.
help_out=$("${CP_CMD[@]}" --help 2>/dev/null)
help_rc=$?
if [ "$help_rc" -eq 126 ] || [ "$help_rc" -eq 127 ]; then
  echo "cacheproof: command could not be executed (exit $help_rc): ${CP_CMD[*]}" >&2
  echo "::error::cacheproof command could not be executed (exit $help_rc): ${CP_CMD[*]}"
  exit 2
fi
if [ "$help_rc" -ne 0 ]; then
  # A command that runs but cannot even print --help is broken, not old. Calling
  # that "too old to gate" would be the same defect as the one this guard exists
  # for: a failure reported as a different, more comfortable failure.
  echo "cacheproof: the command ran but --help exited $help_rc: ${CP_CMD[*]}" >&2
  echo "::error::cacheproof --help failed (exit $help_rc) — the installation is broken, not outdated"
  exit 2
fi
if [ -z "$help_out" ]; then
  # A read that produced nothing is a broken install, not an old one: calling it
  # "too old to gate" would be the failure-wearing-a-friendlier-diagnosis defect
  # this guard exists to prevent. Say what actually happened, and how much text
  # --help did produce, so a truncated read is also visible as a read problem.
  echo "cacheproof: the command ran but --help printed nothing (exit $help_rc): ${CP_CMD[*]}" >&2
  echo "::error::cacheproof --help printed no text — the installation is broken, not outdated"
  exit 2
fi
# The capability check is the shell's own matcher on purpose. `printf … | grep -q`
# looked equivalent and was not: grep -q exits at the first match and closes the
# pipe, so under `set -o pipefail` the writer's EPIPE (status 141) becomes the
# pipeline's status and inverts this test — a build whose --help DOES list
# --baseline was reported as "too old to gate" in 7 of 5000 sampled runs under
# load. No pipeline, no external binary, nothing to race.
case "$help_out" in
  *--baseline*) ;;
  *)
    echo "cacheproof: this cacheproof build does not support --baseline / --fail-on-new-miss." >&2
    echo "cacheproof: refusing to run rather than failing in a way that reads like a real result." >&2
    echo "cacheproof: --help produced ${#help_out} bytes and none of them named --baseline." >&2
    "${CP_CMD[@]}" --version >&2 2>/dev/null || true
    echo "::error::cacheproof is installed but too old to gate (no --baseline). Pin a version that has it."
    exit 2
    ;;
esac

"${CP_CMD[@]}" "${args[@]}" --json > "$CP_OUTPUT"
code=$?
if [ "$code" -eq 126 ] || [ "$code" -eq 127 ]; then
  echo "cacheproof: command could not be executed (exit $code): ${CP_CMD[*]}" >&2
  echo "::error::cacheproof command could not be executed (exit $code): ${CP_CMD[*]}"
  exit 2
fi

status="unknown"
if [ "$code" -eq 0 ]; then status="pass"; elif [ "$code" -eq 1 ]; then status="new-miss"; elif [ "$code" -eq 2 ]; then status="error"; fi

# Only consult the JSON report when the CLI returned a real result (0 or 1).
# On exit 2 (cannot decide), the report may be absent, empty, or stale, which
# would overwrite status="error" with "unknown" and silence the annotation.
if [ "$code" -eq 0 ] || [ "$code" -eq 1 ]; then
  if [ -f "$CP_OUTPUT" ]; then
    # Read the status out of the report rather than inferring it from the exit code
    # alone: `clean` and `known` both exit 0 and they mean different things.
    reported=$(node -e '
      const fs = require("fs");
      try {
        const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const b = doc && doc.baseline;
        process.stdout.write(b ? String(b.status) : (doc && doc.clean ? "clean" : "unknown"));
      } catch { process.stdout.write("unknown"); }
    ' "$CP_OUTPUT" 2>/dev/null)
    if [ -n "$reported" ]; then status="$reported"; fi
  fi
fi

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  { echo "status=$status"; echo "exit-code=$code"; echo "report=$CP_OUTPUT"; } >> "$GITHUB_OUTPUT"
fi

case "$status" in
  new)      echo "::error::cacheproof: this change introduces a prompt-cache miss the baseline has never seen (report: $CP_OUTPUT)" ;;
  error)    echo "::error::cacheproof could not decide — see the output above (report: $CP_OUTPUT)" ;;
  known)    echo "cacheproof: the miss is known and recorded in $CP_BASELINE — not a new regression" ;;
  clean)    echo "cacheproof: no prompt-cache miss introduced" ;;
  unknown)  echo "::error::cacheproof exited $code with an unrecognized status (report: $CP_OUTPUT)" ;;
esac

exit "$code"

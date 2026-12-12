import {
  callBridge,
  friendlyError,
  mapArgs,
  projectName,
  type WindowEntry,
} from "./bridge";
import { canonicalProjectDir, PathError } from "./pathGuard";
import { truncateResult } from "./truncate";

/**
 * §10 item 8 (chat N) — labeled fan-out with per-project SUMMARIES.
 *
 * Problem: a path-less glob/grep/ls call facing 2+ effective projects
 * searched only the FIRST open project (the pre-item-8 default) and merely
 * ANNOUNCED the others in a trailing note. A small local model routinely
 * ignores the note and answers from partial data — it never learns the other
 * projects went unsearched (the silent-incomplete-answer failure mode).
 *
 * Fix: search EVERY effective project, then return a compact per-project
 * SUMMARY (a map) instead of N full result sets. The model reads the map and
 * drills into the project(s) that matter with a scoped follow-up call.
 *
 * User-approved design (chat N):
 * - glob/grep: per-project line = match count + matching file names (capped).
 * - ls: per-project block = the project's directory entries (capped).
 * - EFFECTIVE boundary only (open ∩ allowed − excluded): fan-out iterates the
 *   FILTERED window list, so a filtered-out project is never searched
 *   (the invisible policy — items 9/10). Callers pass the already-filtered
 *   inventory; filtered-empty was refused upstream before fan-out is reached.
 * - ONE call per UNIQUE project (dedupe by canonicalProjectDir — item 11): a
 *   project open in several windows is searched once.
 * - Each per-project call is addressed to that project's window through the
 *   EXISTING routing (explicitPath = fallbackPath = the project's canonical
 *   dir), reusing mapArgs/callBridge unchanged — bridge.ts is NOT touched.
 * - One project's failure does not sink the fan-out: it is reported inline
 *   ("search failed: …") and the remaining projects still summarize.
 *
 * Trigger (decided in toolsProvider.run()): spec.fanOut && the model supplied
 * no path && projectDirs.length >= 2. Single-project calls and explicit-path
 * calls keep the single-call path byte-for-byte (no behavior change there).
 *
 * Cost note: fan-out issues one Xcode tool call per project (plus the
 * always-fresh window listings those calls entail) — the accepted price of
 * not silently missing projects. Results are summarized, so the returned
 * text stays small; the per-project caps bound each segment.
 */

/** Max file names shown per project in a glob/grep summary line. */
const FILE_LIST_CAP = 10;
/** Max directory entries shown per project in an ls fan-out block. */
const LS_ENTRY_CAP = 40;
/** Max characters of a failed/unparseable per-project result shown inline. */
const FRAGMENT_ERROR_CAP = 200;

/** The subset of toolsProvider.RunSpec that fan-out needs (structural). */
interface FanOutSpec {
  upstream: string;
  /** model-facing path argument name (grep/ls); absent for glob (no path arg) */
  pathArgs?: string[];
}

/** Count + file-list line for a glob/grep summary segment. */
function formatSummaryLine(name: string, count: number, files: string[], truncated: boolean): string {
  const countStr = truncated ? `${count}+` : `${count}`;
  const shown = files.slice(0, FILE_LIST_CAP);
  const more = files.length - shown.length;
  if (shown.length === 0) {
    return `* ${name} — ${countStr} matches`;
  }
  let line = `* ${name} — ${countStr} matches: ${shown.join(", ")}`;
  if (more > 0) line += ` (+${more} more)`;
  return line;
}

/** Entry block for an ls summary segment. */
function formatLsBlock(name: string, items: string[]): string {
  const shown = items.slice(0, LS_ENTRY_CAP);
  const more = items.length - shown.length;
  let block = `* ${name} — ${items.length} ${items.length === 1 ? "entry" : "entries"}:`;
  for (const it of shown) block += `\n  ${it}`;
  if (more > 0) block += `\n  … +${more} more`;
  return block;
}

/** Parse one project's raw Xcode result and render its summary segment. */
function summarizeResult(upstream: string, name: string, raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return `* ${name} — returned unparseable output: ${truncateResult(raw, FRAGMENT_ERROR_CAP)}`;
  }
  const rec = parsed as Record<string, unknown>;
  const asStringArray = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

  if (upstream === "XcodeGlob") {
    const matches = asStringArray(rec.matches);
    const count = typeof rec.totalFound === "number" ? rec.totalFound : matches.length;
    return formatSummaryLine(name, count, matches, rec.truncated === true);
  }
  if (upstream === "XcodeGrep") {
    const results = asStringArray(rec.results);
    const count = typeof rec.matchCount === "number" ? rec.matchCount : results.length;
    const files = [...new Set(results)];
    return formatSummaryLine(name, count, files, rec.truncated === true);
  }
  if (upstream === "XcodeLS") {
    return formatLsBlock(name, asStringArray(rec.items));
  }
  // Not a summarized tool (shouldn't happen — fan-out is only wired for
  // glob/grep/ls): degrade to a short raw echo rather than guessing.
  return `* ${name} — ${truncateResult(raw, FRAGMENT_ERROR_CAP)}`;
}

/** The path-less announcement for a fan-out result. */
function fanOutNote(upstream: string, count: number, exampleName: string): string {
  if (upstream === "XcodeLS") {
    return (
      `[note: path-less call — listed all ${count} open projects; entries below. ` +
      `Specify a path (e.g. '${exampleName}') to list one project in full.]`
    );
  }
  return (
    `[note: path-less call — searched all ${count} open projects; per-project summary below. ` +
    `Specify a path (e.g. '${exampleName}') to search one project in full.]`
  );
}

/**
 * Run a path-less glob/grep/ls call across every effective project and return
 * the per-project summary. `windows` MUST be the already-filtered effective
 * inventory (the caller applies the session project filters first). Throws
 * only on a global failure (e.g. the bridge dying); a single project's error
 * is captured inline instead.
 */
export async function runFanOut(
  spec: FanOutSpec,
  args: Record<string, unknown>,
  windows: WindowEntry[],
  maxResultChars: number,
  ctx: { status?: (s: string) => void },
): Promise<string> {
  const t0 = Date.now();
  try {
    // One entry per UNIQUE project (dedupe by canonical dir — item 11),
    // insertion order = inventory order. Only effective windows reach here.
    const projects = new Map<string, WindowEntry>();
    for (const w of windows) {
      const dir = canonicalProjectDir(w.workspacePath);
      if (!projects.has(dir)) projects.set(dir, w);
    }
    const entries = [...projects.entries()];
    const hasPathArg = (spec.pathArgs?.length ?? 0) > 0;

    const fragments: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const [dir, win] = entries[i];
      const name = projectName(win);
      ctx.status?.(`Fan-out ${i + 1}/${entries.length}: asking Xcode for ${spec.upstream} (${name})…`);
      // Address this project's window deterministically: the canonical project
      // dir is both the strict-match path and the lenient fallback hint, so
      // mapArgs/callBridge route to THIS project's window (bridge.ts untouched).
      const routing = { explicitPath: dir, fallbackPath: dir };
      try {
        const perArgs = hasPathArg ? { ...args, [spec.pathArgs![0]]: dir } : { ...args };
        const mapped = await mapArgs(spec.upstream, perArgs, routing);
        const raw = await callBridge(spec.upstream, mapped, routing);
        fragments.push(summarizeResult(spec.upstream, name, raw));
      } catch (e) {
        const msg = e instanceof PathError ? e.message : friendlyError(e);
        fragments.push(`* ${name} — search failed: ${truncateResult(msg, FRAGMENT_ERROR_CAP)}`);
      }
    }

    const note = fanOutNote(spec.upstream, entries.length, projectName(entries[0][1]));
    let out = `${note}\n${fragments.join("\n")}`;
    out = truncateResult(out, maxResultChars);
    ctx.status?.(`Done in ${Date.now() - t0} ms (${out.length} chars).`);
    return out;
  } catch (e) {
    ctx.status?.(`Failed after ${Date.now() - t0} ms.`);
    return `Error: ${e instanceof PathError ? e.message : friendlyError(e)}`;
  }
}
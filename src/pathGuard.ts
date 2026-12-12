import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve, sep } from "node:path";

/**
 * Filesystem scoping for path-bearing tool arguments.
 *
 * §10 PIVOT (chat J, task 6) — REPURPOSED: the reference set is no longer
 * configured roots (removed by task 7) but the Xcode projects currently
 * OPEN — each window's `.xcodeproj`/`.xcworkspace` CONTAINING directory
 * (see projectDirsFromWindows). The boundary is "open = accessible": a
 * visible, user-controllable set that cannot drift stale the way config can.
 *
 * Strategy (same guarantees as the zexigh/filesystem plugin, reimplemented
 * from scratch — do not copy its code, it is PolyForm-Noncommercial):
 *   1. absolute paths are canonicalised as-is; relative paths resolve
 *      against the open projects' directories (and, for Xcode's "project
 *      structure" paths, against each directory's PARENT — see
 *      resolveBases below)
 *   2. canonicalise with realpath (resolves symlinks; falls back to lexical
 *      resolution for paths that don't exist)
 *   3. prefix-check the canonical path against every canonical project dir
 *
 * Because the check runs on the realpath'd candidate, both '..' traversal and
 * symlink escapes are refused. The parent-directory fallback can only ever
 * SELECT a path that is already inside an open project — it never widens the
 * scope. The refusal behaviour and the error template are kept from the
 * roots era (they passed every live run, chats B–J); only the reference set
 * and the boundary noun in the message changed ("outside any open Xcode
 * project" replaced "outside the allowed project roots").
 *
 * §10 items 9+10 (chat L): the reference set passed in is the EFFECTIVE
 * boundary (open ∩ allowed − excluded — the session project filters applied
 * by src/toolsProvider.ts `applyProjectFilters`), and assertScopedPath gains
 * the optional `blockedDirs` parameter: open-but-filtered-out project dirs
 * whose paths are refused even when they also lie inside an effective dir
 * (the nested-project case — see the function docblock). With no filters
 * configured both mechanisms are inert and the guard is byte-identical.
 */

export class PathError extends Error {}

function canonical(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    // Path doesn't exist (yet) — lexical resolution only.
    return resolve(p);
  }
}

/**
 * The canonical CONTAINING directory of a window's workspace
 * (`.xcodeproj`/`.xcworkspace`) — the DEDUPE KEY shared by the guard's
 * reference set and the xcode_projects report.
 *
 * §10 item 11 (chat K) — duplicate-window policy: DEDUPE, not error. The
 * same project open in several Xcode windows is ONE accessible project:
 * Xcode legitimately allows duplicate windows, a read-only plugin cannot
 * close them, and refusing every call over that benign state would
 * contradict "open = accessible". Routing stays deterministic and
 * duplicate-safe: the first window in inventory order answers
 * (projectDirs[0] ↔ windows[0]; pickWindowFor's stable depth-sort keeps
 * inventory order on identical-depth ties), and both windows serve
 * identical project data — the choice of window is observable only in the
 * tab id, never in the results. Transparency instead of refusal:
 * xcode_projects groups duplicates into one bullet with a multiplicity
 * note; the path-less announcement counts unique projects.
 */
export function canonicalProjectDir(workspacePath: string): string {
  return canonical(dirname(workspacePath));
}

/**
 * §10 items 9/10 (chat L): normalize a config filter entry (the per-session
 * excluded/allowed project lists) to the DEDUPE KEY — the same key as
 * canonicalProjectDir, so an entry matches a window whether the user typed
 * the project's directory or its .xcodeproj/.xcworkspace path. Canonicalised
 * (symlinks/case) like every other boundary key. An entry that matches no
 * open project silently filters nothing — the xcode_projects report is the
 * verification (a still-listed project means the entry didn't match).
 */
export function canonicalProjectFilterEntry(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, "");
  const isWorkspace = /\.(xcodeproj|xcworkspace)$/i.test(trimmed);
  return canonical(isWorkspace ? dirname(trimmed) : trimmed);
}

/**
 * Task 6 (chat J): the guard's reference set, derived from the window
 * inventory — each window's CONTAINING directory (the directory holding the
 * `.xcodeproj`/`.xcworkspace`; for the common "project inside the project
 * folder" layout that IS the project dir, e.g.
 * `…/HollinsOrdersSwiftUI/Hollins Orders` for workspace
 * `…/HollinsOrdersSwiftUI/Hollins Orders/Hollins Orders.xcodeproj`).
 * Canonicalised (symlinks/case) and deduped; inventory order preserved —
 * projectDirs[0] corresponds to windows[0], which is what the path-less
 * default (defaultPathToRoot) and the lenient routing hint use.
 *
 * Item 11 (chat K): the dedupe is DELIBERATE POLICY (see
 * canonicalProjectDir) — the same project open twice yields ONE reference
 * set entry, so the guard's refusals name each open project's directory
 * exactly once, no matter how many windows it has.
 *
 * Items 9/10 (chat L): callers pass the EFFECTIVE boundary (session project
 * filters already applied upstream), so the reference set — and every
 * refusal that enumerates it — reflects only accessible projects.
 */
export function projectDirsFromWindows(windows: { workspacePath: string }[]): string[] {
  const out: string[] = [];
  for (const w of windows) {
    const dir = canonicalProjectDir(w.workspacePath);
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

function isInside(candidate: string, dir: string): boolean {
  return candidate === dir || candidate.startsWith(dir.endsWith(sep) ? dir : dir + sep);
}

function isInsideAnyProject(candidate: string, dirs: string[]): boolean {
  return dirs.some((dir) => isInside(candidate, dir));
}

function outsideProjectsError(input: string, dirs: string[]): PathError {
  return new PathError(
    `Path '${input}' resolves outside any open Xcode project (${dirs.join(", ")}). ` +
      `Requests are refused even if they escape via '..' traversal or symlinks.`,
  );
}

/**
 * Defensive: the boundary (the open projects) could not be derived at all.
 * run() pre-checks the inventory and raises its own (listed vs empty vs
 * filtered-empty) message before scoping; this is the last-resort net for
 * direct callers.
 */
function noProjectsError(): PathError {
  return new PathError(
    `No open Xcode projects could be listed, so paths cannot be scoped — the accessible ` +
      `boundary is the set of open Xcode projects (open = accessible). ` +
      `Open your project in Xcode and retry.`,
  );
}

/**
 * Resolution bases for a RELATIVE path, in priority order:
 *   1. the open projects' directories themselves — the classic "relative to
 *      the project dir" reading (e.g. "Network/APIClient.swift").
 *   2. the PARENT of each project dir — Xcode's "project structure" base.
 *      Xcode's file tools (XcodeLS/XcodeGlob/…) report paths relative to
 *      the directory CONTAINING the project folder, and Xcode explicitly
 *      tells the model to feed those paths back ("Xcode tools work with
 *      project structure paths", e.g. 'ProjectName/Sources/File.swift').
 *      Task 5 (chat J) makes this structural: every base a result path could
 *      have come from is in the set, so result→argument round-trips always
 *      resolve (observed live for both open layouts: glob result
 *      "Hollins Orders/Network/Authenticate/TokenStore.swift" and ls result
 *      "LightBox/LightBox/ContentView.swift"). Resolving such a path against
 *      the project dir alone doubled the leading segment and Xcode answered
 *      "File not found in project structure" (chat-D step 3 — the roots-era
 *      interim fix; this generalises it from configured roots to open
 *      windows).
 */
function resolveBases(dirs: string[]): string[] {
  const bases: string[] = [...dirs];
  for (const dir of dirs) {
    const parent = dirname(dir);
    if (parent !== dir && !bases.includes(parent)) bases.push(parent);
  }
  return bases;
}

/**
 * Returns the canonical absolute path if `input` resolves inside one of the
 * (canonical) open-project dirs; throws PathError otherwise.
 *
 * `blockedDirs` (optional; §10 items 9/10, chat L) lists canonical project
 * dirs that are OPEN but filtered out of the effective boundary (excluded,
 * or not allowed). A candidate inside a blocked dir is refused EVEN WHEN it
 * also lies inside an effective dir — the nested-project case: an excluded
 * `.xcodeproj` living inside an accessible project folder would otherwise
 * pass the prefix check against the effective dir and then the strict
 * routing gate would pick the DEEPER (excluded) workspace. Blocked
 * candidates are skipped entirely in the relative-resolution loop (never
 * returned, never used as the not-yet-existing fallback). With no filters
 * configured the caller passes [] and this parameter is inert — the guard
 * behaviour is byte-identical (the K7/K8 baselines hold).
 */
export function assertScopedPath(input: string, dirs: string[], blockedDirs: string[] = []): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new PathError("Empty path.");
  if (dirs.length === 0) throw noProjectsError();

  const isBlocked = (candidate: string): boolean =>
    blockedDirs.length > 0 && isInsideAnyProject(candidate, blockedDirs);

  if (isAbsolute(trimmed)) {
    const candidate = canonical(trimmed);
    if (isInsideAnyProject(candidate, dirs) && !isBlocked(candidate)) return candidate;
    throw outsideProjectsError(input, dirs);
  }

  // Relative input: try each base in priority order; the first candidate
  // that EXISTS on disk wins (that disambiguates "relative to the project
  // dir" from Xcode's "project structure" paths without guessing). If none
  // of the candidates exist, keep the historical behaviour: the first
  // candidate inside a project dir — so a not-yet-created path still
  // produces the familiar Xcode error instead of a scoping refusal. Every
  // candidate is prefix-checked against every canonical project dir (and
  // against the blocked dirs), so '..' traversal and symlink escapes stay
  // refused.
  let firstInside: string | null = null;
  for (const base of resolveBases(dirs)) {
    const candidate = canonical(resolve(base, trimmed));
    if (!isInsideAnyProject(candidate, dirs) || isBlocked(candidate)) continue;
    if (existsSync(candidate)) return candidate;
    if (firstInside === null) firstInside = candidate;
  }
  if (firstInside !== null) return firstInside;

  throw outsideProjectsError(input, dirs);
}

/** Inverse helper: canonical absolute path -> path relative to its project dir. */
export function toProjectRelative(absCanonical: string, dirs: string[]): string | null {
  for (const dir of dirs) {
    if (absCanonical.startsWith(dir + sep)) return absCanonical.slice(dir.length + 1);
    if (absCanonical === dir) return "";
  }
  return null;
}
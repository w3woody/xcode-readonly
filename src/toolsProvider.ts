import { text, tool, type ToolsProviderController } from "@lmstudio/sdk";
import { z } from "zod";
import { configSchematics } from "./config";
import {
  callBridge,
  friendlyError,
  listWindows,
  mapArgs,
  projectName,
  routeCall,
  type RouteOutcome,
  type TabRouting,
  type WindowEntry,
} from "./bridge";
import {
  assertScopedPath,
  canonicalProjectDir,
  canonicalProjectFilterEntry,
  PathError,
  projectDirsFromWindows,
  toProjectRelative,
} from "./pathGuard";
import { truncateResult } from "./truncate";
import { SEND_ABSOLUTE_PATHS } from "./toolMap";
import { runFanOut } from "./fanOut";

/**
 * Tools provider: builds the model-facing tool list.
 *
 * Enforcement by omission — tools for disabled features are never added to
 * the returned array, so the model cannot see or call them. Write/execute
 * tools (XcodeWrite, XcodeUpdate, XcodeMakeDir, XcodeRM, XcodeMV,
 * ExecuteSnippet, BuildProject, RunAllTests, RunSomeTests) are NEVER mapped
 * here at all: that guarantee is structural, not prompt-level.
 *
 * §10 PIVOT (chat J, tasks 5–7): the accessible boundary is the set of
 * Xcode projects currently OPEN — "open = accessible". Configured roots
 * (allowedProjectRoots) are GONE; path scoping, the path-less default, and
 * the guard's reference set all derive from the fresh window inventory, and
 * `xcode_projects` reports the boundary to the model. The labeling
 * invariant (every Xcode result states its source project) and the path-less
 * announcement (tasks 3+4, chat I) are unchanged.
 *
 * §10 item 11 (chat K) — duplicate-window policy: the same project open in
 * several Xcode windows is treated as ONE accessible project (DEDUPE, not
 * error). The xcode_projects report groups duplicates into one bullet with
 * a multiplicity note; the path-less announcement counts unique projects
 * (pure duplicates are unambiguous — no note); the guard's reference set
 * was already deduped (projectDirsFromWindows — now explicit policy, see
 * src/pathGuard.ts canonicalProjectDir).
 *
 * §10 items 9+10 (chat L) — per-session project filters: the EFFECTIVE
 * boundary = open ∩ allowed − excluded, keyed by canonicalProjectDir (the
 * guard's dedupe key). Item 9 (excludedProjects) is INVISIBLE by design:
 * an excluded project drops out of the boundary report, the guard's
 * reference set, the path-less default, routing, and the announcement — it
 * is never named in a refusal (that would leak it to the model; the
 * sensitive-project case is the point of the feature). Item 10
 * (allowedProjects) is an OPTIONAL power-user narrowing: empty (default) =
 * every open project accessible (the pivot behavior, byte-for-byte);
 * non-empty narrows within the open set. Both apply per chat on provider
 * rebuild (open item 7 — same lifecycle as the toggles). See
 * applyProjectFilters below and src/pathGuard.ts canonicalProjectFilterEntry.
 *
 * §10 items 9/10 (chat M FIX): the filtered-empty refusal and the
 * blockedDirs computation must test the RAW window inventory, not the
 * filtered one — chat M's live verification (M3b/M3c) found the original
 * integration unsatisfiable (the early refusal was dead code: path-bearing
 * calls fell through to the old noBoundaryError wording, and path-less
 * calls reached the bridge with no routing hint, leaking the raw window
 * inventory). run() now keeps `rawWindows` before filtering; xcode_projects
 * already used the correct pattern (rawCount before filtering).
 *
 * §10 item 8 (chat N) — labeled fan-out with per-project SUMMARIES: a
 * path-less glob/grep/ls call facing 2+ effective projects searches them ALL
 * and returns a compact per-project summary (a map the model drills into),
 * instead of silently searching only the first project. Single-project and
 * explicit-path calls are unchanged. See src/fanOut.ts.
 *
 * Config is read once at provider-build time (the pattern used by the
 * zexigh/filesystem plugin); toggles apply when the provider is rebuilt
 * (next chat / next generation, per LM Studio's plugin lifecycle).
 */

interface RunSpec {
  upstream: string;
  /** model-facing argument names holding filesystem paths (scoped + rewritten) */
  pathArgs?: string[];
  /**
   * When a path arg is omitted, default it to the FIRST OPEN project
   * (inventory order) instead of sending nothing. Needed because upstream
   * XcodeLS (live schema, Xcode 26.3) lists `path` as REQUIRED — without
   * this, an omitted path fails the required-arg check in mapArgs before
   * the call is made. (§10 pivot, chat J: this used to default to the first
   * configured root; roots are gone — inventory order is the deterministic
   * default, and the task-3 note announces what was searched.)
   */
  defaultPathToRoot?: boolean;
  /**
   * §10 item 8 (chat N): a PATH-LESS call on this tool facing 2+ effective
   * projects fans out — search every project and return a per-project summary
   * (src/fanOut.ts). Set on glob/grep/ls. Ignored when the model supplied a
   * path (single scoped call) or only one project is open (single call).
   */
  fanOut?: boolean;
  /** apply the per-line cap (xcode_read only) */
  lineCapped?: boolean;
  /**
   * Punch-list tasks 3+4 (chat I): prepend the [source: …] annotation to the
   * result (and, for path-less calls on tools that accept a path, the task-3
   * also-open note — see annotateRoute). Deliberately OFF for
   * documentation_search (runs locally — no window) and xcode_list_windows
   * (its raw output must stay byte-comparable with the pinned
   * XcodeListWindows captures, §6 item 4). xcode_projects (chat J) is a
   * plugin-level report about ALL windows — also deliberately unlabeled.
   */
  labelSource?: boolean;
}

function numOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * §10 pivot (chat J, task 6): the accessible boundary (the open Xcode
 * projects) is unavailable — nothing is open, or the listing failed — so a
 * path-bearing call cannot be scoped or defaulted. NEW wording (the roots-
 * era "no allowed project roots" refusal is gone with the roots config);
 * chat K pins the baseline if it is ever observed.
 */
function noBoundaryError(listed: boolean): PathError {
  return listed
    ? new PathError(
        "No Xcode projects are open, so this call cannot be scoped or addressed — the " +
          "accessible boundary is the set of open Xcode projects (open = accessible). " +
          "Open your project in Xcode and retry.",
      )
    : new PathError(
        "Open Xcode windows could not be listed, so this call cannot be scoped or addressed — the " +
          "accessible boundary is the set of open Xcode projects (open = accessible). " +
          "Check that Xcode is running and retry.",
      );
}

/**
 * §10 items 9/10 (chat L): projects ARE open, but this session's project
 * filters (excluded/allowed lists) removed them all — the honest variant of
 * noBoundaryError (its "No Xcode projects are open" wording would be
 * factually wrong here). Raised for EVERY call that needs the boundary —
 * including path-less tools (a path-less xcode_glob would otherwise let
 * Xcode answer from a filtered-out window, defeating the filter).
 */
function noAccessibleProjectsError(): PathError {
  return new PathError(
    "No accessible Xcode projects: every open project is filtered out by this session's " +
      "project filters (excluded/allowed lists in the plugin settings), so this call " +
      "cannot be scoped or addressed. Review the plugin settings and retry.",
  );
}

/**
 * Punch-list tasks 3+4 (chat I): the annotation lines prepended to a labeled
 * result (see RunSpec.labelSource).
 *
 * Task 4 (the §10 labeling invariant): "no call may silently hit a window the
 * caller didn't intend — every response states its source project." The source
 * line is a PROVEN claim when the plugin injected the resolved window's
 * tabIdentifier (the call was addressed to that tab); otherwise it is
 * explicitly marked UNVERIFIED (the call carried a path but no tab was
 * injected — e.g. the live schema doesn't declare tabIdentifier — so the
 * responding window is inferred from the path match, not proven). When no
 * window could be resolved at all, the label says UNKNOWN rather than guessing.
 *
 * Task 3 (path-less calls announced): when the model omitted a path the tool
 * accepts (defaultPathToRoot fired) AND more than one PROJECT is open (the
 * ambiguous case — with a single project there is nothing to announce;
 * §10 item 11, chat K: the same project open in several windows counts as
 * ONE project, so pure duplicates are unambiguous and get no note), a note
 * names what was searched and what else is open. §10 items 9/10 (chat L):
 * the inventory this function sees is the EFFECTIVE boundary (run() filters
 * it) — a filtered-out project is never announced (the invisible policy).
 * Implemented as deterministic addressing + announcement rather than literal
 * "frontmost" routing: XcodeListWindows exposes no frontmost indicator, and
 * frontmost routing is precisely the implicit default punch-list task 2
 * removed.
 *
 * §10 item 8 (chat N): this annotation path is for SINGLE-project results.
 * A path-less call that FANS OUT (2+ effective projects) is summarized by
 * src/fanOut.ts instead — its per-project lines are the source attribution,
 * so it carries this note only in the single-project case.
 */
function annotateRoute(
  route: RouteOutcome,
  opts: { pathlessDefaulted: boolean; injectedTab: string | null; defaultRootName: string },
): string[] {
  const lines: string[] = [];

  // ── Source label (task 4) ──
  const injectedEntry =
    opts.injectedTab !== null
      ? (route.windows.find((w) => w.tabIdentifier === opts.injectedTab) ?? null)
      : null;
  if (route.window && opts.injectedTab === route.window.tabIdentifier) {
    // Proven: the call carried this window's tabIdentifier.
    lines.push(`[source: ${projectName(route.window)} — ${route.window.workspacePath}]`);
  } else if (injectedEntry) {
    // The injected tab (resolved via mapArgs' own fresh listing) is present
    // in this listing — same window, proven.
    lines.push(`[source: ${projectName(injectedEntry)} — ${injectedEntry.workspacePath}]`);
  } else if (opts.injectedTab !== null) {
    // Injected, but the tab is absent from the current inventory (the window
    // set changed mid-call) — name what was addressed, flag the mismatch.
    lines.push(
      `[source: tab ${opts.injectedTab} — tabIdentifier injected, but the tab is not in the current window inventory]`,
    );
  } else if (route.window) {
    lines.push(
      `[source: ${projectName(route.window)} — ${route.window.workspacePath} — path-matched, no tab injected; responder NOT VERIFIED]`,
    );
  } else {
    lines.push(
      `[source: UNKNOWN — no open Xcode window matched this call; the response may come from ANY open window]`,
    );
  }

  // ── Path-less announcement (task 3) — only for tools whose path arg the
  // model omitted, and only when MORE THAN ONE PROJECT is open (the
  // ambiguous case). §10 item 11 (chat K): the count is unique projects
  // (canonical project dirs — the guard's dedupe key), not raw windows:
  // the same project open in two windows is ONE unambiguous search target,
  // so pure duplicates get no note (the single-window rationale — nothing
  // to announce — applies per project). Several DIFFERENT projects that
  // share a display name still reach the "several windows" variant below.
  // §10 items 9/10 (chat L): `route` here carries the EFFECTIVE boundary
  // (filtered in run()) — a filtered-out project is never announced (the
  // invisible policy). ──
  if (opts.pathlessDefaulted && route.listed) {
    const uniqueProjects = new Set(route.windows.map((w) => canonicalProjectDir(w.workspacePath)));
    if (uniqueProjects.size > 1) {
      const allNames = [...new Set(route.windows.map(projectName))];
      if (route.window) {
        const searched = projectName(route.window);
        const others = allNames.filter((n) => n !== searched);
        if (others.length > 0) {
          lines.push(
            `[note: path-less call — searched ${searched}. Also open in Xcode: ${others.join(", ")}. Specify a path to search those.]`,
          );
        } else {
          lines.push(
            `[note: path-less call — several windows are open; the source line above names the one searched.]`,
          );
        }
      } else {
        lines.push(
          `[note: path-less call — the default root (${opts.defaultRootName}) matched no open window. Open Xcode windows: ${allNames.join(", ")}. The response may come from any of them — specify a path.]`,
        );
      }
    }
  }

  return lines;
}

export async function toolsProvider(ctl: ToolsProviderController) {
  const config = ctl.getPluginConfig(configSchematics);

  const maxReadLines = numOr(config.get("maxReadLines"), 400);
  const maxResultChars = numOr(config.get("maxResultChars"), 12_000);

  const enableBuildLog = config.get("enableBuildLog") === true;
  const enableTestList = config.get("enableTestList") === true;
  const enableNavigatorIssues = config.get("enableNavigatorIssues") === true;
  const enableRenderPreview = config.get("enableRenderPreview") === true;
  const showWindowTool = config.get("showWindowTool") === true;

  // ── §10 items 9/10 (chat L): per-session project filters ──────────────
  // The EFFECTIVE boundary = open ∩ allowed − excluded, keyed by
  // canonicalProjectDir (the guard's dedupe key). Config entries may be a
  // project dir OR its .xcodeproj/.xcworkspace path (both normalize to the
  // same key — canonicalProjectFilterEntry). Empty/whitespace entries are
  // dropped. An entry that matches no open project silently filters
  // nothing — xcode_projects (which reports the EFFECTIVE boundary) is the
  // verification.
  const toDirs = (raw: unknown): string[] =>
    Array.isArray(raw)
      ? raw
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          .map(canonicalProjectFilterEntry)
      : [];
  const excludedDirs = new Set(toDirs(config.get("excludedProjects")));
  const allowedDirs = new Set(toDirs(config.get("allowedProjects")));
  const filtersActive = excludedDirs.size > 0 || allowedDirs.size > 0;

  /** Keep only the windows inside the effective boundary (order preserved). */
  function applyProjectFilters<T extends { workspacePath: string }>(windows: T[]): T[] {
    if (!filtersActive) return windows;
    return windows.filter((w) => {
      const dir = canonicalProjectDir(w.workspacePath);
      if (excludedDirs.has(dir)) return false;
      if (allowedDirs.size > 0 && !allowedDirs.has(dir)) return false;
      return true;
    });
  }

  /** Shared execution path: scope paths → map args → call bridge → truncate. */
  async function run(
    spec: RunSpec,
    args: Record<string, unknown>,
    ctx: { status?: (s: string) => void },
  ): Promise<string> {
    const t0 = Date.now();
    try {
      // §10 pivot (chat J, tasks 5–7): the boundary is the open Xcode
      // projects. Fetch the window inventory FRESH (chat-H discipline: no
      // cache) and derive the guard's reference set from it — only when the
      // call needs it (scoping, a defaulted path, or a labeled/addressed
      // call); documentation_search (local) and xcode_list_windows (the
      // listing itself) skip the fetch, keeping the bridge lazy for them.
      // mapArgs and routeCall fetch their own fresh inventories (verified
      // code, untouched) — one extra XcodeListWindows call per call that
      // needs the boundary, consistent with the always-fresh cost decision.
      // §10 items 9/10 (chat L): the inventory is then filtered to the
      // EFFECTIVE boundary (session project filters) before anything
      // downstream derives from it.
      const needsWindowInventory =
        (spec.pathArgs?.length ?? 0) > 0 ||
        spec.defaultPathToRoot === true ||
        spec.labelSource === true;
      let windows: WindowEntry[] = [];
      let listed = true;
      let projectDirs: string[] = [];
      let blockedDirs: string[] = [];
      if (needsWindowInventory) {
        try {
          windows = await listWindows();
        } catch {
          listed = false;
        }
        // §10 items 9/10 (chat M fix): keep the RAW inventory — the
        // filtered-empty refusal and the blockedDirs computation below both
        // need the PRE-filter windows. (Chat M's M3b/M3c verification found
        // the original code testing the POST-filter list: the early refusal
        // was unsatisfiable — dead code — and blockedDirs stayed empty.)
        const rawWindows = windows;
        windows = applyProjectFilters(windows);
        projectDirs = projectDirsFromWindows(windows);
        if (filtersActive) {
          // Nested-project blocklist (§10 items 9/10): the open-but-
          // filtered-out dirs — a path inside one is refused even when it
          // also lies inside an effective dir (see assertScopedPath).
          // Computed from the RAW inventory (dirs not in the effective set).
          const effectiveSet = new Set(projectDirs);
          for (const w of rawWindows) {
            const dir = canonicalProjectDir(w.workspacePath);
            if (!effectiveSet.has(dir) && !blockedDirs.includes(dir)) blockedDirs.push(dir);
          }
          if (rawWindows.length > 0 && windows.length === 0) {
            // Projects ARE open but the filters removed them all — refuse
            // EVERY call (even path-less ones: Xcode would otherwise answer
            // from a filtered-out window, defeating the filter).
            throw noAccessibleProjectsError();
          }
        }
      }

      // §10 item 8 (chat N): fan-out — a path-less glob/grep/ls call facing
      // 2+ effective projects searches them ALL and returns a per-project
      // summary (src/fanOut.ts). Fires only when the model supplied no path
      // (or the tool has no path arg, e.g. glob) and there is more than one
      // unique project to cover; single-project and explicit-path calls fall
      // through to the single-call path below, unchanged.
      const modelSuppliedPath = (spec.pathArgs ?? []).some((pa) => {
        const v = args[pa];
        return typeof v === "string" && v.trim().length > 0;
      });
      if (spec.fanOut === true && !modelSuppliedPath && projectDirs.length >= 2) {
        return await runFanOut(spec, args, windows, maxResultChars, ctx);
      }

      // Scope path-bearing arguments against the open projects (task 6).
      const safe: Record<string, unknown> = { ...args };
      for (const pa of spec.pathArgs ?? []) {
        const v = safe[pa];
        if (typeof v === "string" && v.trim().length > 0) {
          if (!listed || projectDirs.length === 0) throw noBoundaryError(listed);
          const abs = assertScopedPath(v, projectDirs, blockedDirs);
          safe[pa] = SEND_ABSOLUTE_PATHS ? abs : (toProjectRelative(abs, projectDirs) ?? abs);
        } else if (spec.defaultPathToRoot) {
          // Omitted path + upstream requires one → default to the first
          // open project (task 5/7: roots[0] is gone; inventory order is
          // the deterministic default — announced by the task-3 note,
          // never Xcode's implicit frontmost default). Still passes
          // through the scoping pipeline. §10 items 9/10 (chat L): the
          // first EFFECTIVE project (filtered-out projects are invisible).
          if (!listed || projectDirs.length === 0) throw noBoundaryError(listed);
          const abs = projectDirs[0];
          safe[pa] = SEND_ABSOLUTE_PATHS ? abs : (toProjectRelative(abs, projectDirs) ?? abs);
        }
      }

      // Tab-routing (punch-list task 2): an explicitly-supplied path is
      // matched STRICTLY against open windows' workspaces (the bridge refuses
      // the call when it lies inside no open project); a path-less call —
      // or one whose path was defaulted to the first open project — keeps
      // the lenient pick (single window → it; else fallback match); task 3
      // (chat I) annotates those calls with their addressed source window
      // (see annotateRoute) instead of relying on Xcode's implicit frontmost
      // default. Explicitness is judged on the ORIGINAL args (what the model
      // passed), not on `safe` (which defaultPathToRoot may have filled).
      // §10 pivot (chat J): the fallback is now the FIRST OPEN project's
      // directory (roots[0] is gone); it always matches windows[0], so the
      // lenient pick stays deterministic. §10 items 9/10 (chat L): the
      // fallback is the first EFFECTIVE project's directory — it always
      // matches an effective window, so routing never addresses a
      // filtered-out one (and an excluded-only inventory was refused
      // above).
      // Caveat: if SEND_ABSOLUTE_PATHS is ever flipped to false the scoped
      // path here is project-dir-relative and won't match absolute
      // workspacePaths — window picking then falls back to "single window"
      // or fails loudly.
      let explicitPath: string | undefined;
      for (const pa of spec.pathArgs ?? []) {
        const raw = args[pa];
        const scoped = safe[pa];
        if (
          typeof raw === "string" &&
          raw.trim().length > 0 &&
          typeof scoped === "string" &&
          scoped.length > 0
        ) {
          explicitPath = scoped;
          break;
        }
      }
      const routing: TabRouting = { explicitPath, fallbackPath: projectDirs[0] };

      ctx.status?.(`Asking Xcode for ${spec.upstream}…`);
      const upstreamArgs = await mapArgs(spec.upstream, safe, routing);
      const raw = await callBridge(spec.upstream, upstreamArgs, routing);
      let out = truncateResult(raw, maxResultChars, spec.lineCapped ? maxReadLines : undefined);
      ctx.status?.(`Done in ${Date.now() - t0} ms (${out.length} chars).`);
      // Punch-list tasks 3+4 (chat I): annotate the result with its source
      // window. Annotation is ADDITIVE and never gates anything — the
      // security-relevant routing decisions already happened in mapArgs /
      // callBridge on their own fresh inventories; routeCall resolves the
      // annotation's source claim from a separate fresh listing and can only
      // ever under-claim (UNKNOWN), never mis-claim. Xcode ERRORS are NOT
      // labeled (their verified wording is byte-compared across sessions).
      // §10 items 9/10 (chat L): the annotation's inventory is filtered to
      // the EFFECTIVE boundary — a filtered-out project is never announced
      // (the invisible policy). route.window itself is always effective by
      // construction (the routing hint is always an effective path); if a
      // defensive edge ever resolved a filtered-out tab, the label branches
      // degrade to the nameless "tab not in the current window inventory" /
      // UNKNOWN wordings — never a name leak.
      if (spec.labelSource) {
        const route = await routeCall(routing);
        const injectedTab =
          typeof upstreamArgs.tabIdentifier === "string" ? upstreamArgs.tabIdentifier : null;
        const effectiveRoute = filtersActive
          ? { ...route, windows: applyProjectFilters(route.windows) }
          : route;
        const lines = annotateRoute(effectiveRoute, {
          pathlessDefaulted: spec.defaultPathToRoot === true && explicitPath === undefined,
          injectedTab,
          defaultRootName:
            projectDirs.length > 0 ? projectDirs[0].replace(/^.*\//, "") : "(first open project)",
        });
        if (lines.length > 0) out = `${lines.join("\n")}\n${out}`;
      }
      return out;
    } catch (e) {
      ctx.status?.(`Failed after ${Date.now() - t0} ms.`);
      return `Error: ${e instanceof PathError ? e.message : friendlyError(e)}`;
    }
  }

  // ── Core read-only tools (always registered) ────────────────────────────

  const xcodeRead = tool({
    name: "xcode_read",
    description: text`
Read a text file from an open Xcode project.
Any project open in Xcode is accessible — xcode_projects lists them. A path may be absolute, or the project-structure path a result returned (e.g. 'ProjectName/Sources/File.swift') — pass those back verbatim.
Results are capped (${maxReadLines} lines / ${maxResultChars} chars). If you need to locate a file first, use xcode_glob, xcode_grep, or xcode_ls.
`,
    parameters: {
      path: z
        .string()
        .min(1)
        .describe("Path to the file — absolute, or a project-structure path exactly as tool results return it."),
    },
    implementation: (args, ctx) =>
      run({ upstream: "XcodeRead", pathArgs: ["path"], lineCapped: true, labelSource: true }, args, ctx),
  });

  const xcodeGlob = tool({
    name: "xcode_glob",
    description: text`
Find project files whose paths match a glob pattern, e.g. "**/*.swift" or "Sources/Network/*".
Returns matching paths only (no file contents). Searches all open projects; with several open, returns a per-project summary of matches.
`,
    parameters: {
      pattern: z.string().min(1).describe("Glob pattern, e.g. '**/*.swift'."),
    },
    implementation: (args, ctx) => run({ upstream: "XcodeGlob", fanOut: true, labelSource: true }, args, ctx),
  });

  const xcodeGrep = tool({
    name: "xcode_grep",
    description: text`
Search file contents in the open Xcode project for a regular expression.
Returns matching lines. Capped to keep context small.
Any project open in Xcode is accessible — xcode_projects lists them.
`,
    parameters: {
      pattern: z.string().min(1).describe("Regular expression to search for."),
      path: z
        .string()
        .optional()
        .describe("Optional path or directory to limit the search to. Omit to search ALL open projects (a per-project summary is returned when several are open)."),
    },
    implementation: (args, ctx) =>
      run({ upstream: "XcodeGrep", pathArgs: ["path"], defaultPathToRoot: true, fanOut: true, labelSource: true }, args, ctx),
  });

  const xcodeLs = tool({
    name: "xcode_ls",
    description: text`
List directory entries in the open Xcode project.
Omit path to list ALL open projects (a per-project listing is returned when several are open).
`,
    parameters: {
      path: z.string().optional().describe("Directory to list. Omit to list all open projects."),
    },
    implementation: (args, ctx) =>
      run({ upstream: "XcodeLS", pathArgs: ["path"], defaultPathToRoot: true, fanOut: true, labelSource: true }, args, ctx),
  });

  const documentationSearch = tool({
    name: "documentation_search",
    description: text`
Search Apple's developer documentation (iOS 15–26 and WWDC session content). Runs locally on this machine.
Prefer this tool over memory whenever citing an Apple API — deprecated and renamed APIs are common in training data; this is ground truth for the installed SDKs.
`,
    parameters: {
      query: z.string().min(1).describe("Search query, e.g. 'UIApplicationSceneManifest'."),
    },
    implementation: (args, ctx) => run({ upstream: "DocumentationSearch" }, args, ctx),
  });

  // ── Boundary report (task 7, chat J): the open projects ARE the accessible
  // boundary — give the model an explicit, ungated way to enumerate it. This
  // is the pivot's session visibility report: the provider has no session-start hook, and fetching at provider-build time would spawn the bridge for every chat/generation (breaking the lazy-connect design), so the report is an explicit call. Plugin-level, about ALL windows — deliberately NOT labeled (same exclusion class as documentation_search + xcode_list_windows). §10 item 11 (chat K): the report counts PROJECTS, not windows — the same project open in several windows is one bullet with a multiplicity note (dedupe policy, see canonicalProjectDir). §10 items 9/10 (chat L): the report shows the EFFECTIVE boundary (session project filters applied) — filtered-out projects are invisible, which doubles as the verification that a filter entry matched a real open project.
  const xcodeProjects = tool({
    name: "xcode_projects",
    description: text`
List the Xcode projects currently open — the accessible boundary (open = accessible: every open project can be read/searched by the other tools, and every result states which project it came from). Per-session project filters (excluded/allowed lists in the plugin settings), if configured, narrow this list.
Call this when you need to know what is accessible, or to pick which project to search.
`,
    parameters: {},
    implementation: async (_args, ctx) => {
      const t0 = Date.now();
      try {
        ctx.status?.("Asking Xcode for the open-window list…");
        let windows: WindowEntry[] = [];
        let listed = true;
        try {
          windows = await listWindows();
        } catch {
          listed = false;
        }
        // §10 items 9/10 (chat L): report the EFFECTIVE boundary — the
        // same filter the guard and routing use, so the report can never
        // disagree with what is actually accessible.
        const rawCount = windows.length;
        windows = applyProjectFilters(windows);
        let out: string;
        if (!listed) {
          out =
            "Could not enumerate open Xcode windows (XcodeListWindows failed) — check that Xcode is " +
            "running and that Xcode Settings → Intelligence → Model Context Protocol → " +
            "\"Allow external agents to use Xcode tools\" is enabled, then retry.";
        } else if (windows.length === 0) {
          out =
            rawCount > 0
              ? "No accessible Xcode projects: every open Xcode project is filtered out by this session's project filters (excluded/allowed lists in the plugin settings). Review the plugin settings and retry."
              : "No Xcode projects are open, so nothing is accessible right now. Open your project in " +
                "Xcode (Xcode Settings → Intelligence → Model Context Protocol → \"Allow external " +
                "agents to use Xcode tools\" must be enabled) and retry.";
        } else {
          // §10 item 11 (chat K): group by the canonical project dir (the
          // guard's dedupe key) so a duplicate shows as ONE bullet with a
          // multiplicity note instead of an identical repeated line. Map
          // insertion order = inventory order; the bullet shows the first
          // window's name + workspacePath. Single-project reports are
          // unchanged (no suffix).
          const groups = new Map<string, { name: string; workspacePath: string; count: number }>();
          for (const w of windows) {
            const key = canonicalProjectDir(w.workspacePath);
            const existing = groups.get(key);
            if (existing) existing.count += 1;
            else groups.set(key, { name: projectName(w), workspacePath: w.workspacePath, count: 1 });
          }
          const lines = [...groups.values()].map(
            (g) =>
              `* ${g.name} — ${g.workspacePath}` +
              (g.count > 1 ? ` (open in ${g.count} Xcode windows)` : ""),
          );
          out =
            `Open Xcode projects (open = accessible; every labeled result states its source):\n` +
            `${lines.join("\n")}\n` +
            `Tool results use project-structure paths (e.g. 'ProjectName/Sources/File.swift') — ` +
            `pass them back to xcode_read / xcode_grep / xcode_ls verbatim; the plugin resolves ` +
            `them against the open projects. Absolute paths work too.`;
        }
        out = truncateResult(out, maxResultChars);
        ctx.status?.(`Done in ${Date.now() - t0} ms (${out.length} chars).`);
        return out;
      } catch (e) {
        ctx.status?.(`Failed after ${Date.now() - t0} ms.`);
        return `Error: ${friendlyError(e)}`;
      }
    },
  });

  // ── Gated tools (registered only when their toggle is ON) ───────────────
  //
  // Chat-F fix (open item 3 — CONFIRMED live): arg-less tools MUST declare
  // `parameters: {}`. The SDK's tool() wrapper does z.object(parameters) and
  // runs safeParse on EVERY invocation — an OMITTED field becomes
  // z.object(undefined), whose shape is a function returning undefined, so
  // the first parse hits Object.keys(undefined) and throws
  // `TypeError: Cannot convert undefined or null to object` INSIDE the SDK
  // wrapper, before the implementation runs. The tool still registers and
  // appears in the tool list (schema conversion tolerates it), so the crash
  // only surfaces when the model actually calls it — chat F's
  // xcode_list_windows probe died exactly this way.

  const getBuildLog = tool({
    name: "get_build_log",
    description: text`
Return the most recent build log (read-only — this does NOT trigger a build).
`,
    parameters: {},
    implementation: (args, ctx) => run({ upstream: "GetBuildLog", labelSource: true }, args, ctx),
  });

  const getTestList = tool({
    name: "get_test_list",
    description: text`
List the project's tests (identifiers only — does NOT run tests).
`,
    parameters: {},
    implementation: (args, ctx) => run({ upstream: "GetTestList", labelSource: true }, args, ctx),
  });

  const listNavigatorIssues = tool({
    name: "list_navigator_issues",
    description: text`
List current Issue Navigator diagnostics (errors and warnings) for the project.
`,
    parameters: {},
    implementation: (args, ctx) => run({ upstream: "XcodeListNavigatorIssues", labelSource: true }, args, ctx),
  });

  const refreshFileIssues = tool({
    name: "refresh_file_issues",
    description: text`
Re-run diagnostics for one file and return its issues (read-only — does not modify the file).
`,
    parameters: {
      path: z.string().min(1).describe("Path to the file whose issues should be refreshed."),
    },
    implementation: (args, ctx) =>
      run({ upstream: "XcodeRefreshCodeIssuesInFile", pathArgs: ["path"], labelSource: true }, args, ctx),
  });

  const renderPreview = tool({
    name: "render_preview",
    description: text`
Render a SwiftUI view file to a PNG preview image.
NOTE: this EXECUTES the view's code to produce the image — it is disabled by default for that reason.
`,
    parameters: {
      path: z.string().min(1).describe("Path to the SwiftUI view file to preview."),
    },
    implementation: (args, ctx) =>
      run({ upstream: "RenderPreview", pathArgs: ["path"], labelSource: true }, args, ctx),
  });

  const xcodeListWindows = tool({
    name: "xcode_list_windows",
    description: text`
List open Xcode windows/tabs with their identifiers.
Normally unnecessary: tab identifiers are resolved and injected automatically. For debugging only.
`,
    parameters: {},
    implementation: (args, ctx) => run({ upstream: "XcodeListWindows" }, args, ctx),
  });

  // ── Assemble: core always; gated features only when toggled ON ──────────
  const tools = [xcodeRead, xcodeGlob, xcodeGrep, xcodeLs, documentationSearch, xcodeProjects];
  if (showWindowTool) tools.push(xcodeListWindows);
  if (enableBuildLog) tools.push(getBuildLog);
  if (enableTestList) tools.push(getTestList);
  if (enableNavigatorIssues) tools.push(listNavigatorIssues, refreshFileIssues);
  if (enableRenderPreview) tools.push(renderPreview);

  return tools;
}
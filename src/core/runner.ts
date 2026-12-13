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
} from "../bridge";
import {
  assertScopedPath,
  canonicalProjectDir,
  canonicalProjectFilterEntry,
  PathError,
  projectDirsFromWindows,
  structureNameFromWorkspace,
  toProjectRelative,
} from "../pathGuard";
import { truncateResult } from "../truncate";
import { SEND_ABSOLUTE_PATHS } from "../toolMap";
import { runFanOut } from "../fanOut";
import type { ResolvedConfig, RunSpec } from "./types";

/**
 * The client-agnostic execution engine, extracted verbatim from the LM
 * Studio toolsProvider.
 *
 * `createRunner(config)` closes over a `ResolvedConfig` and returns the two
 * execution entry points both frontends need:
 *   - `run(spec, args, ctx)`        — the standard scope→map→call→truncate
 *                                     pipeline for the 11 bridge-backed tools.
 *   - `runProjectsReport(ctx)`      — the xcode_projects boundary report.
 *
 * Everything security-relevant lives here unchanged: the fresh (never
 * cached) window inventory, the open ∩ allowed − excluded effective boundary,
 * the RAW-inventory checks (chat-M fix), strict explicit-path routing, the
 * bounded fan-out, truncation, and the source annotation. The only thing that
 * differs between frontends is where `ResolvedConfig` comes from and whether
 * a `status` sink is supplied — never the logic below.
 */

/** Normalize raw project-filter config entries to canonical dedupe keys. */
const toDirs = (raw: unknown): string[] =>
  Array.isArray(raw)
    ? raw
        .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
        .map(canonicalProjectFilterEntry)
    : [];

/**
 * The accessible boundary (the open Xcode projects) is unavailable — nothing
 * is open, or the listing failed — so a path-bearing call cannot be scoped or
 * defaulted. Wording pinned by TESTING.md §4.11.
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
 * Projects ARE open, but this session's project filters removed them all —
 * the honest variant of noBoundaryError. Raised for EVERY call that needs the
 * boundary, including path-less tools. Wording pinned by TESTING.md §4.10.
 */
function noAccessibleProjectsError(): PathError {
  return new PathError(
    "No accessible Xcode projects: every open project is filtered out by this session's " +
      "project filters (excluded/allowed lists in the plugin settings), so this call " +
      "cannot be scoped or addressed. Review the plugin settings and retry.",
  );
}

/**
 * The annotation lines prepended to a labeled result (see RunSpec.labelSource):
 * the [source: …] line (task 4) and, for single-project path-less calls, the
 * path-less announcement (task 3). Under-claims only (UNKNOWN), never
 * mis-claims. Wording pinned by TESTING.md §4.2/§4.3.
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
    lines.push(`[source: ${projectName(route.window)} — ${route.window.workspacePath}]`);
  } else if (injectedEntry) {
    lines.push(`[source: ${projectName(injectedEntry)} — ${injectedEntry.workspacePath}]`);
  } else if (opts.injectedTab !== null) {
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

  // ── Path-less announcement (task 3) ──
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

export interface Runner {
  run(spec: RunSpec, args: Record<string, unknown>, ctx: { status?: (s: string) => void }): Promise<string>;
  runProjectsReport(ctx: { status?: (s: string) => void }): Promise<string>;
}

/**
 * Build the execution engine for a resolved config. The returned `run` /
 * `runProjectsReport` close over the config-derived values (caps, project
 * filters) exactly as the original closures did inside toolsProvider.
 */
export function createRunner(config: ResolvedConfig): Runner {
  const maxReadLines = config.maxReadLines;
  const maxResultChars = config.maxResultChars;

  // ── Per-session project filters ────────────────────────────────────────
  // Effective boundary = open ∩ allowed − excluded, keyed by
  // canonicalProjectDir. Excluded projects are INVISIBLE by design.
  const excludedDirs = new Set(toDirs(config.excludedProjects));
  const allowedDirs = new Set(toDirs(config.allowedProjects));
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
      // The boundary is the open Xcode projects. Fetch the window inventory
      // FRESH (no cache) and derive the guard's reference set from it — only
      // when the call needs it. Then filter to the EFFECTIVE boundary.
      const needsWindowInventory =
        (spec.pathArgs?.length ?? 0) > 0 ||
        spec.defaultPathToRoot === true ||
        spec.labelSource === true;
      let windows: WindowEntry[] = [];
      let listed = true;
      let projectDirs: string[] = [];
      let blockedDirs: string[] = [];
      // Defect F1 fix (session 4): Xcode's project-structure names, PARALLEL
      // to projectDirs (same dedupe/first-occurrence order) — fed to
      // assertScopedPath so Xcode's structure-path results round-trip even
      // when the structure name differs from the containing dir's basename
      // (the testapp-ios-app layout). Empty when no inventory was fetched.
      let structureNames: (string | null)[] = [];
      if (needsWindowInventory) {
        try {
          windows = await listWindows();
        } catch {
          listed = false;
        }
        // chat-M fix: keep the RAW inventory — the filtered-empty refusal and
        // the blockedDirs computation both need the PRE-filter windows.
        const rawWindows = windows;
        windows = applyProjectFilters(windows);
        projectDirs = projectDirsFromWindows(windows);
        // First window per dedupe key supplies the structure name (the same
        // first-occurrence order projectDirsFromWindows used).
        structureNames = projectDirs.map(() => null);
        for (const w of windows) {
          const idx = projectDirs.indexOf(canonicalProjectDir(w.workspacePath));
          if (idx >= 0 && structureNames[idx] === null) {
            structureNames[idx] = structureNameFromWorkspace(w.workspacePath);
          }
        }
        if (filtersActive) {
          // Nested-project blocklist: open-but-filtered-out dirs.
          const effectiveSet = new Set(projectDirs);
          for (const w of rawWindows) {
            const dir = canonicalProjectDir(w.workspacePath);
            if (!effectiveSet.has(dir) && !blockedDirs.includes(dir)) blockedDirs.push(dir);
          }
          if (rawWindows.length > 0 && windows.length === 0) {
            // Projects ARE open but the filters removed them all — refuse
            // EVERY call (even path-less ones).
            throw noAccessibleProjectsError();
          }
        }
      }

      // Fan-out: a path-less glob/grep/ls call facing 2+ effective projects.
      const modelSuppliedPath = (spec.pathArgs ?? []).some((pa) => {
        const v = args[pa];
        return typeof v === "string" && v.trim().length > 0;
      });
      if (spec.fanOut === true && !modelSuppliedPath && projectDirs.length >= 2) {
        return await runFanOut(spec, args, windows, maxResultChars, ctx);
      }

      // Scope path-bearing arguments against the open projects.
      const safe: Record<string, unknown> = { ...args };
      for (const pa of spec.pathArgs ?? []) {
        const v = safe[pa];
        if (typeof v === "string" && v.trim().length > 0) {
          if (!listed || projectDirs.length === 0) throw noBoundaryError(listed);
          const abs = assertScopedPath(v, projectDirs, blockedDirs, structureNames);
          safe[pa] = SEND_ABSOLUTE_PATHS ? abs : (toProjectRelative(abs, projectDirs) ?? abs);
        } else if (spec.defaultPathToRoot) {
          if (!listed || projectDirs.length === 0) throw noBoundaryError(listed);
          const abs = projectDirs[0];
          safe[pa] = SEND_ABSOLUTE_PATHS ? abs : (toProjectRelative(abs, projectDirs) ?? abs);
        }
      }

      // Tab-routing: explicit paths route strictly; path-less/defaulted keep
      // the lenient pick. Explicitness is judged on the ORIGINAL args.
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
      // Annotate the result with its source window (additive, never gating).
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

  /** The xcode_projects boundary report (custom execution, unlabeled). */
  async function runProjectsReport(ctx: { status?: (s: string) => void }): Promise<string> {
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
      // Report the EFFECTIVE boundary — the same filter the guard and routing
      // use, so the report can never disagree with what is accessible.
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
            ? "No accessible Xcode projects: every open project is filtered out by this session's project filters (excluded/allowed lists in the plugin settings). Review the plugin settings and retry."
            : "No Xcode projects are open, so nothing is accessible right now. Open your project in " +
              "Xcode (Xcode Settings → Intelligence → Model Context Protocol → \"Allow external " +
              "agents to use Xcode tools\" must be enabled) and retry.";
      } else {
        // Group by canonical project dir so a duplicate shows as ONE bullet.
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
  }

  return { run, runProjectsReport };
}
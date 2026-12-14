/**
 * Persistent MCP client to Xcode's built-in bridge (`xcrun mcpbridge`, Xcode 26.3+).
 *
 * Design notes:
 * - Lazy: the bridge subprocess spawns on first tool use, not at plugin load.
 * - Persistent: ONE session reused across calls (the shipped handoff spec
 *   called for this; generic proxies that respawn per-request are slower).
 *   Transport/stale-session errors trigger a single reset-and-retry.
 * - Schema-aware: caches the upstream `tools/list` so argument names are
 *   resolved against the LIVE schema (see src/toolMap.ts).
 * - Window-aware: Xcode enforces `tabIdentifier` at RUNTIME even when the
 *   cached schema doesn't list it as required. Observed live (Xcode 26.3):
 *     * multiple windows open → calls may silently route to the frontmost
 *       window (wrong-project results; punch-list task 2 adds deterministic
 *       path-match routing to stop that), AND/OR
 *     * a single window open → explicit refusal: "A valid tabIdentifier is
 *       required. Choose from the following open windows: …".
 *   This module resolves the right window from the path being accessed and
 *   injects `tabIdentifier` — proactively when the live schema mentions it
 *   (an UNDECLARED parameter is not force-injected: the bridge may strip or
 *   reject it), reactively when Xcode's error says it's required (that error
 *   text enumerates the open windows, which is also a parse source). The
 *   model never sees `tabIdentifier`.
 *
 *   Deterministic routing (punch-list task 2): an EXPLICITLY-supplied path
 *   must lie inside an open window's workspace — the call's path is matched
 *   against open windows' `workspacePath`s (symlink-normalized: /var →
 *   /private/var, case canonicalisation) and REFUSED here, before Xcode
 *   ever sees it, when it lies inside none. Path-less calls keep the lenient
 *   pick (single window → it; else fallback-hint match); punch-list task 3
 *   (chat I) implements their announcement as DETERMINISTIC addressing +
 *   source annotation: XcodeListWindows exposes no frontmost indicator (the
 *   pinned shape carries only tabIdentifier + workspacePath), so the plugin
 *   addresses the lenient pick and every labeled result states its source
 *   window (task 4) — the announced target replaces reliance on Xcode's
 *   implicit frontmost default (see routeCall).
 *
 *   Recovery ladder on a tab-required error (bounded — every step is once):
 *     1. Fresh XcodeListWindows (the cache is NEVER trusted after an error;
 *        tab IDs are session-specific) with Xcode's error echo as fallback
 *        parse source → pick by path match → retry once with the tab injected.
 *        No window could be picked (multi-window, path matches none) or zero
 *        windows listed → fail fast with an actionable message.
 *     2. Still tab-required → the MCP session itself may be bound to a
 *        stale/dead tab: reset the bridge (a fresh session rebinds to the
 *        current windows) and retry once WITHOUT injection.
 *     3. Still tab-required → re-resolve with the fresh session, inject once
 *        more. Still refused → fail with a diagnostic naming what was tried
 *        and whether the live schema declares `tabIdentifier` at all
 *        (if it doesn't, the bridge is likely stripping the injected
 *        parameter — recapture tools/list; see README / toolMap.ts header).
 *
 * The MCP SDK is loaded via dynamic import() so it works with both ESM-only
 * and dual CJS/ESM SDK builds, and plugin load stays cheap when Xcode isn't
 * in play. (tsconfig uses module: NodeNext precisely so import() is preserved
 * natively rather than downleveled to require().)
 */

import { realpathSync } from "node:fs";
import { resolveArg } from "./toolMap";

const XCRUN_PATH = process.env.XCODE_BRIDGE_XCRUN ?? "/usr/bin/xcrun";
const CALL_TIMEOUT_MS = Number(process.env.XCODE_BRIDGE_TIMEOUT_MS ?? "") || 45_000;

/** Minimal structural views of MCP types — survives SDK type drift. */
interface UpstreamTool {
  name: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

interface McpClientLike {
  connect(transport: unknown): Promise<void>;
  listTools(): Promise<{ tools?: UpstreamTool[] }>;
  callTool(request: {
    name: string;
    arguments: Record<string, unknown>;
  }): Promise<{ content?: Array<{ type: string; text?: string }>; isError?: boolean }>;
  close(): Promise<void>;
}

/** One open Xcode window, as reported by XcodeListWindows (or its error echoes). */
export interface WindowEntry {
  tabIdentifier: string;
  workspacePath: string;
}

/**
 * Which open Xcode window/tab a call should be addressed to (punch-list
 * task 2). `explicitPath` is a path the MODEL supplied (already scoped
 * against the open projects — §10 pivot, chat J: configured roots are
 * gone): it is matched STRICTLY against open windows'
 * workspacePaths — no match means the call is refused, never frontmost-
 * routed. `fallbackPath` is the lenient hint used for path-less calls (the
 * first open project's directory); punch-list task 3 (chat I) annotates those calls'
 * results with the addressed window instead — the bridge exposes no
 * frontmost indicator, so the deterministic lenient pick stands (see
 * routeCall).
 */
export interface TabRouting {
  explicitPath?: string;
  fallbackPath?: string;
}

let client: McpClientLike | null = null;
let connecting: Promise<McpClientLike> | null = null;
let toolCache: Map<string, UpstreamTool> | null = null;

async function connect(): Promise<McpClientLike> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } =
    await import("@modelcontextprotocol/sdk/client/stdio.js");

  const transport = new StdioClientTransport({
    command: XCRUN_PATH,
    args: ["mcpbridge"],
  });
  const c = new Client({ name: "xcode-readonly-plugin", version: "0.1.0" }) as unknown as McpClientLike;
  await c.connect(transport);

  const listed = await c.listTools();
  toolCache = new Map((listed.tools ?? []).map((t) => [t.name, t]));
  return c;
}

/** Single-flight lazy connect. */
export async function ensureBridge(): Promise<McpClientLike> {
  if (client) return client;
  if (!connecting) {
    connecting = connect()
      .then((c) => {
        client = c;
        connecting = null;
        return c;
      })
      .catch((e) => {
        connecting = null;
        throw e;
      });
  }
  return connecting;
}

export async function resetBridge(): Promise<void> {
  const old = client;
  client = null;
  connecting = null;
  toolCache = null;
  if (old) {
    try {
      await old.close();
    } catch {
      /* already dead */
    }
  }
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function isStaleSessionError(e: unknown): boolean {
  return /closed|EOF|EPIPE|disconnected|transport|not connected|reset before/i.test(errMsg(e));
}

function isTabError(e: unknown): boolean {
  const m = errMsg(e);
  return /tab|window/i.test(m) && /not found|invalid|missing|required|no open|empty/i.test(m);
}

/**
 * Xcode's runtime demand for tab disambiguation — schema or not, and
 * observed with BOTH multi-window and single-window setups. Wording varies
 * by Xcode version/context ("tabIdentifier is required for this action",
 * "A valid tabIdentifier is required. Choose from the following open
 * windows: …"), so match any observed phrasing rather than one exact string.
 */
function isTabRequiredError(e: unknown): boolean {
  const m = errMsg(e);
  return /tab\s*identifier[^.]*required/i.test(m) || /choose from the following open windows/i.test(m);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function doCall(name: string, args: Record<string, unknown>): Promise<string> {
  const c = client;
  if (!c) throw new Error("Bridge not connected.");
  const res = await withTimeout(c.callTool({ name, arguments: args }), CALL_TIMEOUT_MS, name);

  const text = (res.content ?? [])
    .map((b) => (b.type === "text" ? (b.text ?? "") : `[${b.type} content omitted]`))
    .join("\n")
    .trim();

  if (res.isError) {
    throw new Error(`Xcode reported an error for ${name}: ${text || "(no detail)"}`);
  }
  return text;
}

/**
 * Call an upstream tool.
 *
 * `routing` carries the path this call is about (already scoped against
 * the open projects, when there is one — §10 pivot, chat J) and whether the model supplied it
 * explicitly. It is used ONLY to pick which open Xcode window/tab to
 * address when several projects are open (Xcode enforces tabIdentifier at
 * runtime then). Explicit paths are routed strictly — a path inside no open
 * project is refused in mapArgs before the call is made; path-less calls
 * keep the lenient pick and are annotated with their addressed window
 * (punch-list task 3, chat I — see routeCall).
 *
 * Recovery behaviour:
 * - "tabIdentifier is required" (runtime enforcement, schema or not): see
 *   the bounded recovery ladder in recoverFromTabRequired below. No bridge
 *   reset on the first attempt — the session is usually healthy.
 * - stale-session / dead-tab errors: one reset-and-retry.
 */
export async function callBridge(
  name: string,
  args: Record<string, unknown>,
  routing?: TabRouting,
): Promise<string> {
  await ensureBridge();
  try {
    return await doCall(name, args);
  } catch (e) {
    if (isTabRequiredError(e)) {
      return await recoverFromTabRequired(name, args, routing, e);
    }
    if (isStaleSessionError(e) || isTabError(e)) {
      await resetBridge();
      await ensureBridge();
      return await doCall(name, args);
    }
    throw e;
  }
}

/**
 * Recovery for Xcode's runtime tab demand. Bounded: at most three further
 * Xcode calls plus one session reset. Always lists windows fresh (tab IDs
 * are session-specific and windows may have closed), and always fails with
 * an actionable message rather than a bare upstream error.
 */
async function recoverFromTabRequired(
  name: string,
  args: Record<string, unknown>,
  routing: TabRouting | undefined,
  firstError: unknown,
): Promise<string> {
  const effective: TabRouting = routing ?? { fallbackPath: hintFromArgs(args) };
  const shownPath = effective.explicitPath ?? effective.fallbackPath;

  // ── Attempt 1: fresh inventory, inject, retry (session untouched). ──
  const listing = await freshWindows();
  let windows = listing.windows;
  if (windows.length === 0) {
    // Xcode's error echo enumerates the open windows — parse it as fallback.
    windows = extractWindows(errMsg(firstError));
  }
  if (windows.length === 0) {
    throw new Error(
      `Xcode is demanding a tab identifier for ${name}, but no open Xcode ` +
        `windows could be listed or parsed from its error. ` +
        (listing.problem ? `XcodeListWindows failed: ${listing.problem}. ` : "") +
        `Is Xcode running with your project open?`,
    );
  }

  const tab = pickWindowFor(windows, effective);
  if (!tab) {
    // Several windows open and the path matched none — deterministic failure;
    // say so with the inventory instead of burning a reset attempt on it.
    throw new Error(unresolvedRoutingMessage(shownPath, windows));
  }

  let lastError: unknown;
  try {
    return await doCall(name, { ...args, tabIdentifier: tab });
  } catch (e) {
    lastError = e;
    if (!isTabRequiredError(e)) throw e; // a real error — the tab was accepted
  }

  // ── Attempt 2: fresh bridge session. A session bound to a tab that has
  // since closed rebinds to the current windows on reconnect. ──
  await resetBridge();
  await ensureBridge();
  try {
    return await doCall(name, args); // no injection: does the fresh session self-bind?
  } catch (e) {
    lastError = e;
    if (!isTabRequiredError(e)) throw e;
  }

  // ── Attempt 3: re-resolve under the fresh session and inject once more. ──
  const fresh = await freshWindows();
  const windows2 =
    fresh.windows.length > 0 ? fresh.windows : extractWindows(errMsg(lastError));
  const tab2 = pickWindowFor(windows2, effective);
  if (tab2) {
    try {
      return await doCall(name, { ...args, tabIdentifier: tab2 });
    } catch (e) {
      lastError = e;
      if (!isTabRequiredError(e)) throw e;
    }
  }

  // ── Still demanded after every bounded step: fail with the full picture. ──
  throw tabDiagnostic(name, shownPath, windows2, lastError);
}

/** Best-effort window inventory for recovery paths (reports the failure instead of throwing). */
async function freshWindows(): Promise<{ windows: WindowEntry[]; problem: string | null }> {
  try {
    return { windows: await listWindows(), problem: null };
  } catch (e) {
    return { windows: [], problem: errMsg(e) };
  }
}

/**
 * The clean "no match" error for punch-list task 2: names the path that
 * matched no open window and lists the accessible (open) projects. Used for
 * explicit-path refusals in mapArgs, for required-but-unresolvable tabs in
 * mapArgs, and for unmatched paths in the recovery ladder.
 *
 * §10 pivot note (chat J): with the guard's reference set now ALSO the open
 * projects (task 6), most out-of-boundary paths are refused earlier — in
 * pathGuard with the boundary wording. This message remains the second
 * layer: reachable when the window set changes between the guard's fresh
 * listing and mapArgs' fresh one (the path was inside a project at guard
 * time, inside none at routing time).
 */
function unresolvedRoutingMessage(shownPath: string | undefined, windows: WindowEntry[]): string {
  const shown = shownPath && shownPath.length > 0 ? shownPath : "(no path hint)";
  const inventory = windows.map((w) => `${w.workspacePath} → ${w.tabIdentifier}`);
  if (inventory.length === 0) {
    return (
      `Could not route the call for path '${shown}': no Xcode windows could be listed or parsed. ` +
      `Open your project in Xcode and retry. ` +
      `(Xcode must be running with the project loaded before the model prompts it.)`
    );
  }
  return (
    `Path '${shown}' does not lie inside any open Xcode project, so the call was not sent to Xcode ` +
    `(calls are never routed to a window the path doesn't belong to). ` +
    `Open Xcode windows: ${inventory.join("; ")}. ` +
    `Open the project containing this path in Xcode and retry, or use a path under one of the open projects.`
  );
}

/** Final, fully-actionable failure for a persistent tab demand. */
function tabDiagnostic(
  name: string,
  shownPath: string | undefined,
  windows: WindowEntry[],
  lastError: unknown,
): Error {
  const shown = shownPath && shownPath.length > 0 ? shownPath : "(no path)";
  const inventory = windows.map((w) => `${w.workspacePath} → ${w.tabIdentifier}`);
  const props = toolCache?.get(name)?.inputSchema?.properties;
  const declares = props !== undefined && Object.keys(props).includes("tabIdentifier");
  return new Error(
    `Xcode still demands a tab identifier for ${name} after recovery ` +
      `(injecting the resolved tabIdentifier for path '${shown}', ` +
      `resetting the bridge session, and retrying). Last error: ${errMsg(lastError)}. ` +
      (inventory.length > 0 ? `Open Xcode windows: ${inventory}. ` : "") +
      (declares
        ? `The live schema for ${name} DOES declare 'tabIdentifier', so the injected value itself is being rejected — the window inventory may be stale or Xcode may have changed the tab format.`
        : `The live schema for ${name} does NOT declare 'tabIdentifier', so the bridge may strip it before Xcode sees it. Recapture tools/list (MCP Inspector, or https://github.com/farkasseb/xcrun-mcpbridge-tools-list) to check how this Xcode version wants the tab addressed, then update src/bridge.ts.`),
  );
}

/**
 * Map model-facing arguments to the upstream tool's actual parameter names,
 * resolved against the LIVE schema cached from tools/list.
 *
 * Also performs punch-list task 2 routing: an explicitly-supplied path is
 * matched against open windows' workspaces (symlink-normalized); a path
 * that lies inside no open project is refused HERE, before Xcode sees it.
 * Injects `tabIdentifier` (resolved from `routing`) when the upstream tool
 * requires it or at least declares it — Xcode may enforce it at runtime
 * regardless (handled reactively in callBridge when the schema doesn't
 * declare it).
 *
 * Drift fails LOUDLY and fixably: if Apple renames a parameter, the error
 * lists what the installed Xcode actually accepts.
 */
export async function mapArgs(
  upstreamName: string,
  args: Record<string, unknown>,
  routing?: TabRouting,
): Promise<Record<string, unknown>> {
  await ensureBridge();
  const tool = toolCache?.get(upstreamName);
  if (!tool) {
    const available = [...(toolCache?.keys() ?? [])].join(", ");
    throw new Error(
      `Xcode's bridge does not expose a tool named '${upstreamName}'. ` +
        `Available tools: ${available || "(none)"}. ` +
        `Your Xcode version may differ from what this plugin was written against — ` +
        `recapture tools/list (MCP Inspector) and update the mapping (see README).`,
    );
  }

  const schema = tool.inputSchema ?? {};
  const props = Object.keys(schema.properties ?? {});
  const required = Array.isArray(schema.required) ? schema.required : [];

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null || value === "") continue;
    const target = resolveArg(key, props);
    if (!target) {
      throw new Error(
        `This Xcode version's ${upstreamName} has no parameter matching '${key}' ` +
          `(it accepts: ${props.join(", ") || "none"}). ` +
          `Add an alias in src/toolMap.ts (ARG_ALIASES).`,
      );
    }
    out[target] = value;
  }

  // ── Punch-list task 2: deterministic window routing ──────────────────
  // An explicitly-supplied path must lie inside an open window's workspace
  // (symlink-normalized match). When it lies inside none, the call is
  // refused HERE — before Xcode ever sees it — instead of falling through
  // to Xcode's implicit frontmost-window routing (chat-C run 1: a project
  // that was never granted access answered from the frontmost window).
  // This holds whether or not the live schema declares tabIdentifier.
  // Residual gap (deliberate, not fixed here): when the schema does NOT
  // declare tabIdentifier there is nothing to inject, so a multi-window
  // frontmost route can still occur for a path that DID match a window —
  // Xcode's runtime demand (if any) is caught by the recovery ladder, but
  // silent misrouting on an undeclared schema can't be prevented without
  // force-injecting an undeclared parameter (deliberately not done: the
  // bridge may strip or reject it — §8 design decision). The multi-window
  // regression (punch-list task 13, chat I) measured it: the gap did NOT
  // manifest (R4/R5a/R5b all answered the addressed window).
  // Path-less calls keep the lenient pick; task 3 (chat I) annotates their
  // results with the addressed window instead of relying on the server's
  // implicit frontmost default.
  // If the window inventory can't be enumerated (listing failed or empty),
  // the strict check is skipped and historical behaviour applies — a flaky
  // listing must not block otherwise-valid calls.
  // §10 pivot note (chat J): with the guard (task 6) now scoping paths
  // against the same open-projects boundary, this gate is the SECOND layer —
  // it fires when the window set changes between the guard's listing and
  // this one. Logic deliberately UNCHANGED (verified chats E–J).
  const explicit = routing?.explicitPath;
  if (explicit && explicit.length > 0) {
    let windows: WindowEntry[] = [];
    let listed = true;
    try {
      windows = await listWindows();
    } catch {
      listed = false;
    }
    if (listed && windows.length > 0) {
      const tab = pickWindowFor(windows, routing);
      if (!tab) {
        throw new Error(unresolvedRoutingMessage(explicit, windows));
      }
      const declaresTab =
        required.includes("tabIdentifier") || props.includes("tabIdentifier");
      if (declaresTab && out.tabIdentifier === undefined) {
        out.tabIdentifier = tab;
      }
    }
  }

  const needsTab = required.includes("tabIdentifier");
  if ((needsTab || props.includes("tabIdentifier")) && out.tabIdentifier === undefined) {
    const tab = await resolveTabId(routing);
    if (tab) {
      out.tabIdentifier = tab;
    } else if (needsTab) {
      let windows: WindowEntry[] = [];
      try {
        windows = await listWindows();
      } catch {
        /* listing failed — report without the inventory */
      }
      throw new Error(
        unresolvedRoutingMessage(routing?.explicitPath ?? routing?.fallbackPath, windows),
      );
    }
  }

  const missing = required.filter((r) => out[r] === undefined && r !== "tabIdentifier");
  if (missing.length > 0) {
    throw new Error(
      `${upstreamName} requires parameter(s) this tool definition doesn't collect: ${missing.join(", ")}. ` +
        `Extend the tool's parameters in src/toolsProvider.ts.`,
    );
  }

  return out;
}

/**
 * Fetch the list of open Xcode windows — ALWAYS fresh (chat-H fix, defect
 * #4: the window cache is gone).
 * Calls doCall directly — never callBridge — so the tab-required recovery
 * path can't recurse through here.
 *
 * Why there is no cache: Xcode's window set changes arbitrarily between
 * calls (the user opens/closes projects mid-session — the multi-window
 * regression scenario). A cached view is stale in ONE direction or the
 * other: the chat-H regression's R1 probe false-refused a valid explicit
 * path because the routing inventory predated the newly opened project,
 * and a CLOSED project lingering in the cache would pass the strict gate
 * with a dead tab id. The task-2 strict gate is a security boundary and
 * must never run on a stale inventory. XcodeListWindows is a cheap call on
 * the persistent local session, so freshness wins over the old
 * micro-optimization.
 *
 * Chat-F validation still applies: extractWindows returns ONLY validated
 * entries, so a garbage parse degrades to [] here — which callers treat as
 * "no inventory" (the strict check is skipped: documented escape hatch),
 * never as an inventory that blocks valid paths.
 */
export async function listWindows(): Promise<WindowEntry[]> {
  await ensureBridge();
  const text = await doCall("XcodeListWindows", {});
  return extractWindows(text);
}

/**
 * Resolve the tab identifier to use for `routing` (a path under an open
 * project, or the first-open-project fallback). Explicit paths route strictly;
 * path-less calls are lenient. No match → null (caller decides).
 */
export async function resolveTabId(routing?: TabRouting): Promise<string | null> {
  const windows = await listWindows();
  return pickWindowFor(windows, routing);
}

/**
 * Punch-list tasks 3+4 (chat I): the window a call was ADDRESSED to, for
 * response annotation. Resolved once per labeled call by routeCall() from a
 * FRESH inventory (chat-H discipline: no cache), using the SAME
 * pickWindowFor() logic the routing itself uses — but annotation-only:
 * routeCall never refuses and never reroutes anything. The security-
 * relevant strict gate stays in mapArgs exactly as verified in chats E–I.
 */
export interface RouteOutcome {
  /** The window the call was addressed to; null when no window matched. */
  window: WindowEntry | null;
  /** Fresh inventory at decision time (task-3 "also open" announcements). */
  windows: WindowEntry[];
  /** False when the inventory could not be enumerated — annotation degrades to UNKNOWN, never to a wrong claim. */
  listed: boolean;
}

/**
 * Resolve the addressed window for `routing` WITHOUT touching the call
 * (annotation only). NEVER throws: a listing failure degrades to
 * { window: null, windows: [], listed: false } so annotation can never
 * break an otherwise-successful call — and can only ever under-claim
 * (UNKNOWN), never mis-claim a source.
 */
export async function routeCall(routing?: TabRouting): Promise<RouteOutcome> {
  let windows: WindowEntry[];
  try {
    windows = await listWindows();
  } catch {
    return { window: null, windows: [], listed: false };
  }
  const tab = pickWindowFor(windows, routing);
  const win = tab === null ? null : (windows.find((w) => w.tabIdentifier === tab) ?? null);
  return { window: win, windows, listed: true };
}

/**
 * Display name of a window's project (tasks 3/4 annotations): the basename
 * of the directory containing the .xcodeproj/.xcworkspace —
 * "Hollins Orders", "LightBox". Falls back to the full workspacePath when
 * there is no parent directory to name.
 */
export function projectName(w: WindowEntry): string {
  const dir = w.workspacePath.replace(/\/[^/]*$/, "");
  const name = dir.replace(/^.*\//, "");
  return name.length > 0 ? name : w.workspacePath;
}

/**
 * Pick the tab identifier for a call (punch-list task 2 routing).
 *
 * EXPLICIT path: STRICT — the path must match an open window's workspace
 * (symlink-normalized); when several match (nested projects), the most
 * specific (deepest) workspace wins, deterministically. No match → null
 * (the caller refuses the call with the project inventory — never a silent
 * frontmost route).
 *
 * Path-less / defaulted: LENIENT, as before task 2 — single window → it;
 * else the fallback hint (first open project's directory) must match; else null.
 * (Task 3 — chat I — annotates path-less calls with the addressed window;
 * the bridge exposes no frontmost indicator, so the deterministic lenient
 * pick stands.)
 */
export function pickWindowFor(windows: WindowEntry[], routing?: TabRouting): string | null {
  if (windows.length === 0) return null;
  const explicit = routing?.explicitPath;
  if (explicit && explicit.length > 0) {
    return bestMatch(windows, explicit);
  }
  if (windows.length === 1) return windows[0].tabIdentifier;
  const hint = routing?.fallbackPath;
  if (hint && hint.length > 0) {
    return bestMatch(windows, hint);
  }
  return null;
}

/**
 * Best-matching window for `hint`, or null when none matches (nested-projects
 * fix, 2026-12-14). Ranking: windows that CONTAIN the hint (tier 0) beat
 * windows the hint merely relates to loosely (tier 1: the hint is an
 * ancestor of the workspace, or a file beside it); within a tier the deepest
 * matching workspace candidate wins; full ties keep inventory order (stable
 * sort — the duplicate-window policy, see canonicalProjectDir).
 *
 * Before this fix the sort key was workspace depth alone, so with one project
 * nested in another's tree (`Repo/Outer.xcodeproj` + `Repo/Sub/Inner.xcodeproj`)
 * every hint at or near the outer root — including fan-out's own
 * `explicitPath = Repo` — also loosely matched the deeper inner workspace and
 * was routed to it. The lenient branch used first-match and so depended on
 * inventory order for the same overlap.
 */
function bestMatch(windows: WindowEntry[], hint: string): string | null {
  const ranked = windows
    .map((w) => ({ w, score: matchScore(hint, w.workspacePath) }))
    .filter((m): m is { w: WindowEntry; score: MatchScore } => m.score !== null)
    .sort((a, b) => a.score.tier - b.score.tier || b.score.depth - a.score.depth);
  return ranked.length > 0 ? ranked[0].w.tabIdentifier : null;
}

/** First string-valued path-ish argument — best-effort tab hint fallback. */
function hintFromArgs(args: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string" && value.length > 0 && /path|location|file/i.test(key)) {
      return value;
    }
  }
  return undefined;
}

/**
 * Does `hint` (a scoped file or directory path) refer to the project whose
 * workspace is `workspacePath`? Both sides are symlink-normalized first
 * (see normalizeForMatch), then compared tolerantly: the `.xcodeproj` /
 * `.xcworkspace` suffix, trailing slashes, and file-vs-directory hints are
 * all tolerated (a file hint matches its containing workspace; a root/dir
 * hint matches a workspace nested inside it).
 *
 * Chat-G fix: the hint is tested against TWO normalized workspace
 * candidates — the suffix-stripped workspacePath (the historical form) AND
 * the workspace's CONTAINING directory (trailing `/basename` removed). The
 * stripped form alone is one segment deeper than the project dir whenever
 * the `.xcodeproj` lives INSIDE the project folder
 * (`…/Hollins Orders/Hollins Orders.xcodeproj` →
 * `…/Hollins Orders/Hollins Orders`, the app-target subdir), so explicit
 * FILE paths elsewhere in the project matched nothing and task-2 strict
 * routing falsely refused them (chat-G step 3). The containing-directory
 * candidate is the project dir itself, which contains those files.
 */
interface MatchScore {
  /** 0 = hint is the workspace dir or inside it; 1 = looser tolerant match. */
  tier: 0 | 1;
  /** Length of the best matching normalized candidate (deeper = more specific). */
  depth: number;
}

function matchScore(hint: string, workspacePath: string): MatchScore | null {
  const h = normalizeForMatch(hint);
  if (h.length === 0) return null;
  let best: MatchScore | null = null;
  for (const w of workspaceCandidates(workspacePath)) {
    const m = matchesOneWorkspace(h, w);
    if (m === null) continue;
    const score: MatchScore = { tier: m, depth: w.length };
    if (!best || score.tier < best.tier || (score.tier === best.tier && score.depth > best.depth)) {
      best = score;
    }
  }
  return best;
}

/**
 * Normalized workspace forms a hint may match against (chat-G fix):
 *   (a) the suffix-stripped workspacePath (`.xcodeproj`/`.xcworkspace`
 *       removed) — the historical form;
 *   (b) the workspace's CONTAINING directory (trailing `/basename`
 *       removed) — the directory holding the .xcodeproj/.xcworkspace.
 * Both are symlink/case-normalized (normalizeForMatch). Candidate (b) is
 * only added when stripping actually shortens the path (avoids a
 * degenerate candidate for slash-less inputs).
 */
function workspaceCandidates(workspacePath: string): string[] {
  const out: string[] = [];
  const stripped = normalizeForMatch(workspacePath);
  if (stripped.length > 0) out.push(stripped);
  const dirRaw = workspacePath.replace(/\/[^/]*$/, "");
  if (dirRaw !== workspacePath) {
    const dir = normalizeForMatch(dirRaw);
    if (dir.length > 0 && !out.includes(dir)) out.push(dir);
  }
  return out;
}

/**
 * Tolerant single-workspace comparison (bidirectional prefix + file-vs-dir
 * parent check). Returns the match tier (see MatchScore), or null for no
 * match: 0 when the hint IS the workspace dir or lies inside it, 1 for the
 * looser forms (workspace lives inside the hinted dir — a root/dir hint — or
 * inside the hinted file's parent dir). Tier 1 is what overlaps between
 * nested projects, so bestMatch ranks it below any tier-0 owner.
 */
function matchesOneWorkspace(h: string, w: string): 0 | 1 | null {
  if (w.length === 0) return null;
  if (h === w) return 0;
  if (h.startsWith(w + "/")) return 0; // hinted path lives inside workspace dir
  if (w.startsWith(h + "/")) return 1; // workspace lives inside hinted dir (root/dir hint)
  const hDir = h.includes("/") ? h.slice(0, h.lastIndexOf("/")) : "";
  // file hint: its parent dir contains the workspace (hDir === w and
  // hDir inside w are already covered by the tier-0 prefix test above)
  if (hDir.length > 0 && w.startsWith(hDir + "/")) return 1;
  return null;
}

/**
 * Symlink/case-normalized form of a path for window matching (punch-list
 * task 2). realpath resolves /var → /private/var and canonicalises case on
 * case-insensitive volumes; a path that isn't on disk falls back to lexical
 * trimming. Also strips the .xcodeproj/.xcworkspace suffix and trailing
 * slashes so a workspace path and a project directory compare equal.
 */
function normalizeForMatch(p: string): string {
  let s = p.trim().replace(/\/+$/, "");
  s = s.replace(/\.xcodeproj$/, "").replace(/\.xcworkspace$/, "");
  if (s.length === 0) return s;
  try {
    s = realpathSync(s);
  } catch {
    // not on disk (yet) — lexical normalization only
  }
  return s.replace(/\/+$/, "");
}

/** JSON string escape codes → decoded characters (single-pass unescape map). */
const JSON_STRING_ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
};

/**
 * Sanitize a candidate workspacePath parsed out of a raw response fragment.
 *
 * Chat-F defect (2026-12-11): the DIRECT XcodeListWindows response is not
 * the plain-text echo shape — it carries JSON-escape artifacts (literal `\/`
 * sequences and a trailing `\n"}` fragment), which the old parser passed
 * through verbatim. The garbage-but-nonempty inventory then satisfied the
 * task-2 strict-routing gate ("≥1 window listed"), so every explicit-path
 * call was refused with a mangled inventory (chat-F steps 3 and 6).
 *
 * Sanitization is hypothesis-agnostic — it repairs the value whether it came
 * from the JSON walk or the line regex:
 *   1. JSON-unescape when escape artifacts are present (quoted-literal
 *      JSON.parse first; single-pass targeted replacement as fallback);
 *   2. truncate at the first character that cannot occur in a sane POSIX
 *      path (`"`, `{`, `}`, `\`, control chars);
 *   3. require an absolute POSIX path.
 * Returns null when the candidate is not trustworthy — callers DISCARD the
 * entry: a garbage parse must degrade to "no inventory" (strict check
 * skipped, lenient behaviour — the documented escape hatch), never to an
 * inventory that blocks valid paths.
 */
function sanitizeWorkspacePath(raw: string): string | null {
  let s = raw.trim();
  if (s.length === 0) return null;

  if (/\\(\/|["\\bnrtf])/.test(s)) {
    try {
      const decoded: unknown = JSON.parse(`"${s}"`);
      if (typeof decoded === "string") s = decoded;
    } catch {
      s = s.replace(/\\(\/|["\\bnrtf])/g, (full: string, code: string) =>
        Object.prototype.hasOwnProperty.call(JSON_STRING_ESCAPES, code)
          ? JSON_STRING_ESCAPES[code]
          : full,
      );
    }
  }

  const cut = s.search(/["{}\\\u0000-\u001F]/);
  if (cut >= 0) s = s.slice(0, cut);
  s = s.trim();
  if (!s.startsWith("/")) return null;
  return s;
}

/**
 * Sanitize a candidate tab identifier. Kept loose (the `windowtab-` format
 * may change across Xcode versions) but rejects empty values and the same
 * JSON-garbage characters as sanitizeWorkspacePath.
 */
function sanitizeTabIdentifier(raw: string): string | null {
  const s = raw.trim();
  if (s.length === 0) return null;
  if (/["{}\\\u0000-\u001F]/.test(s)) return null;
  return s;
}

/**
 * Lenient window-list extraction. Primary shape (verified live via Xcode's
 * own error echo): lines of the form
 *   * tabIdentifier: windowtab-XXXX, workspacePath: /path/to/Project.xcodeproj
 * JSON is tried first in case XcodeListWindows returns structured content.
 *
 * Chat-F hardening: every candidate pair is sanitized (sanitizeWorkspacePath
 * / sanitizeTabIdentifier) before it becomes a WindowEntry, and entries
 * failing validation are DISCARDED. The direct XcodeListWindows response
 * (first observed in chat F) carries JSON-escape artifacts the echo shape
 * never had; unvalidated, those produced a garbage-but-nonempty inventory
 * that made task-2 strict routing refuse valid paths. With sanitization, a
 * garbage parse degrades to [] — listWindows returns [] (there is no cache
 * to poison) and the strict check is skipped (documented escape hatch) —
 * never to an inventory that blocks valid paths.
 *
 * Chat-G pinning (raw capture, 2026-12-11, §6 item 4): the DIRECT
 * XcodeListWindows response is a single JSON object whose one `message`
 * value carries the echo line with JSON-escape artifacts (literal `\/` for
 * `/`, trailing `\n`). When that shape is recognized — JSON parse succeeds,
 * no structured window records found, non-empty string `message` — the line
 * regex runs against the DECODED message instead of the raw text: the
 * artifacts are gone at the JSON layer and the regex captures clean values
 * directly. Sanitization remains the safety net for error-echo shapes and
 * any future drift.
 */
function extractWindows(text: string): WindowEntry[] {
  // Strip our own friendlyError checklist suffix if we're parsing an echoed error.
  const clean = text.replace(/\s*—\s*checklist:[\s\S]*$/, "");

  // Line-parse source: the raw text by default; the decoded `message` when
  // the direct-response JSON shape is recognized (see above).
  let lineSource = clean;

  try {
    const parsed: unknown = JSON.parse(clean);
    const found = findWindows(parsed, 0);
    if (found.length > 0) return found;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const message = (parsed as Record<string, unknown>).message;
      if (typeof message === "string" && message.length > 0) lineSource = message;
    }
  } catch {
    /* not JSON — fall through to line parsing of the raw text */
  }

  const lineRe = /tabIdentifier:\s*([^\s,]+),\s*workspacePath:\s*(.+?)\s*(?:\n|$)/g;
  const out: WindowEntry[] = [];
  let m: RegExpExecArray | null = null;
  while ((m = lineRe.exec(lineSource)) !== null) {
    const tab = sanitizeTabIdentifier(m[1]);
    const ws = sanitizeWorkspacePath(m[2]);
    if (tab !== null && ws !== null) out.push({ tabIdentifier: tab, workspacePath: ws });
  }
  return out;
}

/** Recursively collect {tabIdentifier, workspacePath} pairs from parsed JSON. */
function findWindows(obj: unknown, depth: number): WindowEntry[] {
  const out: WindowEntry[] = [];
  const walk = (o: unknown, d: number): void => {
    if (d > 6 || o === null || o === undefined) return;
    if (Array.isArray(o)) {
      for (const item of o) walk(item, d + 1);
      return;
    }
    if (typeof o === "object") {
      const rec = o as Record<string, unknown>;
      let tab: string | null = null;
      let ws: string | null = null;
      for (const [k, v] of Object.entries(rec)) {
        if (typeof v !== "string" || v.length === 0) continue;
        if (/tabidentifier/i.test(k)) tab = v;
        else if (/workspace(path)?$/i.test(k) || (/path/i.test(k) && ws === null)) ws = v;
      }
      if (tab !== null && ws !== null) {
        const cleanTab = sanitizeTabIdentifier(tab);
        const cleanWs = sanitizeWorkspacePath(ws);
        if (cleanTab !== null && cleanWs !== null) {
          out.push({ tabIdentifier: cleanTab, workspacePath: cleanWs });
          return;
        }
        // Sanitization rejected this record's values — fall through and walk
        // children instead of trusting (or silently dropping) the record.
      }
      for (const v of Object.values(rec)) walk(v, d + 1);
    }
  };
  walk(obj, depth);
  return out;
}

/** Turn raw failures into actionable messages. */
export function friendlyError(e: unknown): string {
  const msg = errMsg(e);
  if (/ENOENT/i.test(msg)) {
    return (
      `xcrun not found at ${XCRUN_PATH}. Install Xcode (with command line tools), ` +
      `or set the XCODE_BRIDGE_XCRUN environment variable. Detail: ${msg}`
    );
  }
  if (/EACCES|EPERM|permission/i.test(msg)) {
    return `Permission problem launching ${XCRUN_PATH}: ${msg}`;
  }
  if (/timed out/i.test(msg)) {
    return `${msg}. Xcode may be busy, stuck on a modal dialog, or still indexing the project.`;
  }
  // Already-actionable mapping/recovery/routing errors pass through untouched.
  if (
    /does not expose a tool named|no parameter matching|requires parameter|Could not resolve an Xcode window|does not lie inside any open Xcode project|Could not route the call|no open Xcode windows could be listed|still demands a tab identifier/i.test(
      msg,
    )
  ) {
    return msg;
  }
  return (
    `${msg} — checklist: (1) Xcode is running with your project open; ` +
    `(2) Xcode Settings → Intelligence → Model Context Protocol → ` +
    `"Allow external agents to use Xcode tools" is enabled.`
  );
}

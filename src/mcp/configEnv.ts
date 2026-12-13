import type { ResolvedConfig } from "../core/types";
import { numOr } from "../core/util";

/**
 * Environment-variable → ResolvedConfig adapter for the standalone MCP
 * server (the Goose-facing frontend).
 *
 * The LM Studio frontend reads its config from the plugin settings UI
 * (src/config.ts); this file is the MCP frontend's equivalent — the same
 * knobs expressed as environment variables, so a stdio client (Goose, MCP
 * Inspector, …) can configure the server without a settings UI:
 *
 *   XCODE_RO_MAX_READ_LINES          xcode_read per-line cap           (default 400)
 *   XCODE_RO_MAX_RESULT_CHARS        hard per-result char cap          (default 12000)
 *   XCODE_RO_EXCLUDED_PROJECTS       `;`-separated deny list           (default: empty)
 *   XCODE_RO_ALLOWED_PROJECTS         `;`-separated allowlist          (default: empty)
 *   XCODE_RO_ENABLE_BUILD_LOG         1/true/yes/on → get_build_log    (default off)
 *   XCODE_RO_ENABLE_TEST_LIST         1/true/yes/on → get_test_list    (default off)
 *   XCODE_RO_ENABLE_NAVIGATOR_ISSUES  1/true/yes/on → navigator tools  (default off)
 *   XCODE_RO_ENABLE_RENDER_PREVIEW    1/true/yes/on → render_preview   (default off)
 *   XCODE_RO_SHOW_WINDOW_TOOL         1/true/yes/on → xcode_list_windows (default off)
 *   XCODE_RO_DEBUG                    1/true/yes/on → runner status + config dump → stderr
 *
 * Defaults mirror the LM Studio plugin's defaults (src/config.ts) exactly —
 * including the all-off toggle defaults (enforcement by omission: a disabled
 * feature's tools are never registered, never merely refused at call time).
 *
 * Numeric values go through the core's `numOr`: an unparsable, non-positive,
 * or non-finite value silently falls back to the default, matching the
 * plugin's tolerance. (The plugin UI's slider ranges are UI constraints, not
 * core constraints; env values are validated only as "positive finite
 * number".) Plain decimal integers/floats only — `Number()` semantics, so
 * no underscores, no units.
 *
 * List entries are project directories or their .xcodeproj/.xcworkspace
 * paths — the same raw entries the plugin settings accept; the core
 * canonicalizes them (canonicalProjectFilterEntry). Entries are `;`-separated;
 * a `;` inside a project path is pathological and unsupported (documented
 * limitation). Entries matching no open project filter nothing —
 * `xcode_projects` is the check.
 *
 * This module is pure (no I/O; the env record is a parameter), so it is
 * directly unit-testable — see test/mcp-selfcheck.ts.
 */

/** Mirrors the plugin default (src/config.ts: maxReadLines). */
export const DEFAULT_MAX_READ_LINES = 400;
/** Mirrors the plugin default (src/config.ts: maxResultChars). */
export const DEFAULT_MAX_RESULT_CHARS = 12_000;

/** Truthy flag parsing for env vars: 1/true/yes/on (case-insensitive, trimmed). Anything else (including unset) is false. */
export function envFlag(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** Numeric env parsing with the core's numOr fallback semantics. */
function envNum(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  return numOr(Number(raw), fallback);
}

/** `;`-separated list parsing; empty/whitespace entries are dropped. */
function envList(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Build the core's ResolvedConfig from an env record (default: process.env). */
export function resolveConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ResolvedConfig {
  return {
    maxReadLines: envNum(env.XCODE_RO_MAX_READ_LINES, DEFAULT_MAX_READ_LINES),
    maxResultChars: envNum(env.XCODE_RO_MAX_RESULT_CHARS, DEFAULT_MAX_RESULT_CHARS),
    excludedProjects: envList(env.XCODE_RO_EXCLUDED_PROJECTS),
    allowedProjects: envList(env.XCODE_RO_ALLOWED_PROJECTS),
    enableBuildLog: envFlag(env.XCODE_RO_ENABLE_BUILD_LOG),
    enableTestList: envFlag(env.XCODE_RO_ENABLE_TEST_LIST),
    enableNavigatorIssues: envFlag(env.XCODE_RO_ENABLE_NAVIGATOR_ISSUES),
    enableRenderPreview: envFlag(env.XCODE_RO_ENABLE_RENDER_PREVIEW),
    showWindowTool: envFlag(env.XCODE_RO_SHOW_WINDOW_TOOL),
  };
}
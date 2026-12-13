import type { ZodTypeAny } from "zod";

/**
 * Client-agnostic resolved configuration.
 *
 * Both frontends — the LM Studio tools provider and the standalone MCP
 * server — build one of these from their native config source (LM Studio
 * settings UI / environment variables) and hand it to the core. The core
 * never reads config directly; it only consumes this shape. That is what
 * keeps the core (and therefore the MCP server) free of any host-SDK
 * dependency, notably `@lmstudio/sdk`.
 *
 * Numeric fields are expected to be pre-validated positive numbers (the
 * frontends apply `numOr` when building this). Toggle fields are plain
 * booleans; gating is enforcement-by-omission — a disabled feature's tools
 * are never registered (see `selectTools`), not merely refused at call time.
 */
export interface ResolvedConfig {
  /** xcode_read per-line cap. */
  maxReadLines: number;
  /** Hard character cap on any single tool result, regardless of tool. */
  maxResultChars: number;
  /**
   * Per-session deny list — raw entries (a project dir OR its
   * .xcodeproj/.xcworkspace path). Canonicalized by the core via
   * canonicalProjectFilterEntry. Excluded projects are INVISIBLE by design.
   */
  excludedProjects: string[];
  /**
   * Optional power-user allowlist — raw entries. When non-empty, the
   * effective boundary narrows to open ∩ allowed. Empty (default) = every
   * open project is accessible.
   */
  allowedProjects: string[];
  enableBuildLog: boolean;
  enableTestList: boolean;
  enableNavigatorIssues: boolean;
  enableRenderPreview: boolean;
  showWindowTool: boolean;
}

/** Config keys that gate an optional tool (all boolean toggles). */
export type ToggleKey =
  | "enableBuildLog"
  | "enableTestList"
  | "enableNavigatorIssues"
  | "enableRenderPreview"
  | "showWindowTool";

/**
 * How a tool maps onto the upstream `xcrun mcpbridge` tool. Moved verbatim
 * from the LM Studio toolsProvider — client-agnostic. The field semantics
 * (and the security rationale behind each) are unchanged; see the original
 * doc comments preserved in git history / MAINTENANCE.md.
 */
export interface RunSpec {
  upstream: string;
  /** model-facing argument names holding filesystem paths (scoped + rewritten) */
  pathArgs?: string[];
  /**
   * When a path arg is omitted, default it to the FIRST OPEN project
   * (inventory order) instead of sending nothing. Needed because upstream
   * XcodeLS lists `path` as REQUIRED — without this, an omitted path fails
   * the required-arg check in mapArgs before the call is made.
   */
  defaultPathToRoot?: boolean;
  /**
   * A PATH-LESS call on this tool facing 2+ effective projects fans out —
   * search every project and return a per-project summary (src/fanOut.ts).
   * Set on glob/grep/ls. Ignored when the model supplied a path or only one
   * project is open.
   */
  fanOut?: boolean;
  /** apply the per-line cap (xcode_read only) */
  lineCapped?: boolean;
  /**
   * Prepend the [source: …] annotation to the result (see annotateRoute).
   * Deliberately OFF for documentation_search (runs locally — no window) and
   * xcode_list_windows (raw output must stay byte-comparable with the pinned
   * XcodeListWindows captures). xcode_projects is a plugin-level report about
   * ALL windows — also deliberately unlabeled.
   */
  labelSource?: boolean;
}

/**
 * One model-facing tool definition — the single source of truth shared by
 * both frontends. The description is a function of config because a couple
 * of them interpolate the result caps.
 *
 * Execution is described, not implemented: `runSpec` selects the standard
 * run() pipeline, while `isProjectsReport` marks the xcode_projects boundary
 * report (custom execution). Exactly one of the two is set per tool.
 */
export interface ToolSpec {
  name: string;
  description: (config: ResolvedConfig) => string;
  /** zod parameter schemas; `{}` (required, not omitted) for arg-less tools */
  parameters: Record<string, ZodTypeAny>;
  /** if set, the tool is registered only when this toggle is true */
  gatedBy?: ToggleKey;
  /** standard execution via the run() pipeline (absent for xcode_projects) */
  runSpec?: RunSpec;
  /** marks the xcode_projects boundary report (custom execution) */
  isProjectsReport?: boolean;
}
import { z } from "zod";
import type { ResolvedConfig, ToolSpec } from "./types";
import { templateText } from "./util";

/**
 * The curated, read-only tool table — the single source of truth for which
 * tools exist, their names, parameters, descriptions, and how each maps onto
 * the upstream `xcrun mcpbridge` tool. Both frontends (LM Studio + MCP)
 * consume this.
 *
 * Enforcement by omission — the read-only guarantee is structural: the
 * mutating upstream tools (XcodeWrite, XcodeUpdate, XcodeMakeDir, XcodeRM,
 * XcodeMV, BuildProject, RunProject, RunAllTests, RunSomeTests,
 * ExecuteSnippet, …) are simply NEVER listed here, so no client can see or
 * call them. This is the same guarantee the LM Studio plugin has always
 * provided; centralizing the table means the Goose/MCP frontend inherits it
 * byte-for-byte instead of re-deriving (and possibly drifting from) it.
 *
 * ORDER MATTERS: this array order is the registration order the model sees.
 * Core tools first (always registered), then gated tools in their original
 * toggle-push order. `selectTools` below filters by `gatedBy` while
 * preserving this order.
 */
export const TOOL_SPECS: ToolSpec[] = [
  // ── Core read-only tools (always registered) ────────────────────────────

  {
    name: "xcode_read",
    description: (config) =>
      templateText(`
Read a text file from an open Xcode project.
Any project open in Xcode is accessible — xcode_projects lists them. A path may be absolute, or the project-structure path a result returned (e.g. 'ProjectName/Sources/File.swift') — pass those back verbatim.
Results are capped (${config.maxReadLines} lines / ${config.maxResultChars} chars). If you need to locate a file first, use xcode_glob, xcode_grep, or xcode_ls.
`),
    parameters: {
      path: z
        .string()
        .min(1)
        .describe("Path to the file — absolute, or a project-structure path exactly as tool results return it."),
    },
    runSpec: { upstream: "XcodeRead", pathArgs: ["path"], lineCapped: true, labelSource: true },
  },

  {
    name: "xcode_glob",
    description: () =>
      templateText(`
Find project files whose paths match a glob pattern, e.g. "**/*.swift" or "Sources/Network/*".
Returns matching paths only (no file contents). Searches all open projects; with several open, returns a per-project summary of matches.
`),
    parameters: {
      pattern: z.string().min(1).describe("Glob pattern, e.g. '**/*.swift'."),
    },
    runSpec: { upstream: "XcodeGlob", fanOut: true, labelSource: true },
  },

  {
    name: "xcode_grep",
    description: () =>
      templateText(`
Search file contents in the open Xcode project for a regular expression.
Returns matching lines. Capped to keep context small.
Any project open in Xcode is accessible — xcode_projects lists them.
`),
    parameters: {
      pattern: z.string().min(1).describe("Regular expression to search for."),
      path: z
        .string()
        .optional()
        .describe("Optional path or directory to limit the search to. Omit to search ALL open projects (a per-project summary is returned when several are open)."),
    },
    runSpec: {
      upstream: "XcodeGrep",
      pathArgs: ["path"],
      defaultPathToRoot: true,
      fanOut: true,
      labelSource: true,
    },
  },

  {
    name: "xcode_ls",
    description: () =>
      templateText(`
List directory entries in the open Xcode project.
Omit path to list ALL open projects (a per-project listing is returned when several are open).
`),
    parameters: {
      path: z.string().optional().describe("Directory to list. Omit to list all open projects."),
    },
    runSpec: {
      upstream: "XcodeLS",
      pathArgs: ["path"],
      defaultPathToRoot: true,
      fanOut: true,
      labelSource: true,
    },
  },

  {
    name: "documentation_search",
    description: () =>
      templateText(`
Search Apple's developer documentation (iOS 15–26 and WWDC session content). Runs locally on this machine.
Prefer this tool over memory whenever citing an Apple API — deprecated and renamed APIs are common in training data; this is ground truth for the installed SDKs.
`),
    parameters: {
      query: z.string().min(1).describe("Search query, e.g. 'UIApplicationSceneManifest'."),
    },
    runSpec: { upstream: "DocumentationSearch" },
  },

  // Boundary report: the open projects ARE the accessible boundary. Custom
  // execution (isProjectsReport) — it enumerates windows directly rather than
  // going through the run() pipeline. Deliberately unlabeled.
  {
    name: "xcode_projects",
    description: () =>
      templateText(`
List the Xcode projects currently open — the accessible boundary (open = accessible: every open project can be read/searched by the other tools, and every result states which project it came from). Per-session project filters (excluded/allowed lists in the plugin settings), if configured, narrow this list.
Call this when you need to know what is accessible, or to pick which project to search.
`),
    parameters: {},
    isProjectsReport: true,
  },

  // ── Gated tools (registered only when their toggle is ON) ───────────────
  //
  // Chat-F fix preserved: arg-less tools MUST declare `parameters: {}` (an
  // omitted field crashes the SDK's tool() wrapper at call time). The `{}`
  // entries below are load-bearing, not cosmetic.

  {
    name: "xcode_list_windows",
    description: () =>
      templateText(`
List open Xcode windows/tabs with their identifiers.
Normally unnecessary: tab identifiers are resolved and injected automatically. For debugging only.
`),
    parameters: {},
    gatedBy: "showWindowTool",
    runSpec: { upstream: "XcodeListWindows" },
  },

  {
    name: "get_build_log",
    description: () =>
      templateText(`
Return the most recent build log (read-only — this does NOT trigger a build).
`),
    parameters: {},
    gatedBy: "enableBuildLog",
    runSpec: { upstream: "GetBuildLog", labelSource: true },
  },

  {
    name: "get_test_list",
    description: () =>
      templateText(`
List the project's tests (identifiers only — does NOT run tests).
`),
    parameters: {},
    gatedBy: "enableTestList",
    runSpec: { upstream: "GetTestList", labelSource: true },
  },

  {
    name: "list_navigator_issues",
    description: () =>
      templateText(`
List current Issue Navigator diagnostics (errors and warnings) for the project.
`),
    parameters: {},
    gatedBy: "enableNavigatorIssues",
    runSpec: { upstream: "XcodeListNavigatorIssues", labelSource: true },
  },

  {
    name: "refresh_file_issues",
    description: () =>
      templateText(`
Re-run diagnostics for one file and return its issues (read-only — does not modify the file).
`),
    parameters: {
      path: z.string().min(1).describe("Path to the file whose issues should be refreshed."),
    },
    gatedBy: "enableNavigatorIssues",
    runSpec: { upstream: "XcodeRefreshCodeIssuesInFile", pathArgs: ["path"], labelSource: true },
  },

  {
    name: "render_preview",
    description: () =>
      templateText(`
Render a SwiftUI view file to a PNG preview image.
NOTE: this EXECUTES the view's code to produce the image — it is disabled by default for that reason.
`),
    parameters: {
      path: z.string().min(1).describe("Path to the SwiftUI view file to preview."),
    },
    gatedBy: "enableRenderPreview",
    runSpec: { upstream: "RenderPreview", pathArgs: ["path"], labelSource: true },
  },
];

/**
 * The tools a given config activates, in registration order. Core tools
 * (no `gatedBy`) are always included; gated tools are included only when
 * their toggle is true. This is the enforcement-by-omission filter — a
 * disabled feature's tool is ABSENT from the returned list, so the model
 * cannot see or call it.
 */
export function selectTools(config: ResolvedConfig): ToolSpec[] {
  return TOOL_SPECS.filter((spec) => spec.gatedBy === undefined || config[spec.gatedBy] === true);
}
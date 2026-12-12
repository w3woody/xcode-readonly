import { createConfigSchematics } from "@lmstudio/sdk";

/**
 * Per-chat configuration — LM Studio renders this as the plugin's settings UI
 * (the sidebar). Toggles gate which Xcode tools the model can even SEE:
 * tools for disabled features are never registered (enforcement by omission),
 * not merely refused at call time.
 *
 * §10 PIVOT (chat J, task 7): the `allowedProjectRoots` field is GONE. The
 * accessible boundary is now the set of Xcode projects currently OPEN
 * (open = accessible) — a visible, user-controllable boundary that cannot
 * drift stale the way config can. Path scoping, the path-less default, and
 * the guard's reference set all derive from the fresh window inventory
 * (src/pathGuard.ts `projectDirsFromWindows`); `xcode_projects` reports the
 * boundary to the model.
 *
 * §10 items 9+10 (chat L): the two OPTIONAL per-session project filters
 * below narrow the open-projects boundary (effective boundary = open ∩
 * allowed − excluded). They are NOT a return of the roots config: both
 * default to empty (= the pivot behavior, byte-for-byte), and the boundary
 * remains "open = accessible" by default. Exclusion is INVISIBLE by design
 * (an excluded project drops out of the report, the guard's reference set,
 * and routing — it is never named in a refusal); the allowlist is an
 * optional power-user narrowing. See src/toolsProvider.ts `applyProjectFilters`.
 *
 * Field shapes mirror the zexigh/filesystem plugin (LM Studio Hub), which is
 * known to build and run against @lmstudio/sdk ^1.5.0.
 */
export const configSchematics = createConfigSchematics()
  .field(
    "maxReadLines",
    "numeric",
    {
      displayName: "Max read lines",
      hint: "xcode_read results are capped at this many lines. Context is the scarce resource for small local models — keep this conservative.",
      slider: { min: 50, max: 2000, step: 50 },
      int: true,
    },
    400,
  )
  .field(
    "maxResultChars",
    "numeric",
    {
      displayName: "Max result characters",
      hint: "Hard character cap on any single tool result, regardless of tool.",
      slider: { min: 2000, max: 40000, step: 2000 },
      int: true,
    },
    12000,
  )
  .field(
    "excludedProjects",
    "stringArray",
    {
      displayName: "Excluded projects (per session)",
      hint: "Per-session deny list: projects listed here are INVISIBLE to the model — they drop out of xcode_projects, the path guard's reference set, and routing, even when open in Xcode, and their name never appears in an error. Entries: a project directory path (or its .xcodeproj path). An entry that matches no open project filters nothing — xcode_projects is the check.",
    },
    [],
  )
  .field(
    "allowedProjects",
    "stringArray",
    {
      displayName: "Allowed projects (optional allowlist)",
      hint: "Optional power-user allowlist: when NON-EMPTY, only these open projects are accessible (the boundary narrows to open ∩ this list). Empty (default) = every open project is accessible — the pivot default. Entries: a project directory path (or its .xcodeproj path).",
    },
    [],
  )
  .field(
    "enableBuildLog",
    "boolean",
    {
      displayName: "Build log access",
      hint: "Expose get_build_log (reads the most recent build log; does NOT trigger builds). Off by default.",
    },
    false,
  )
  .field(
    "enableTestList",
    "boolean",
    {
      displayName: "Test list access",
      hint: "Expose get_test_list (enumerates test identifiers; does NOT run tests). Off by default.",
    },
    false,
  )
  .field(
    "enableNavigatorIssues",
    "boolean",
    {
      displayName: "Issue navigator access",
      hint: "Expose list_navigator_issues + refresh_file_issues (project diagnostics). Read-only, but off by default to keep the tool surface minimal.",
    },
    false,
  )
  .field(
    "enableRenderPreview",
    "boolean",
    {
      displayName: "Render Preview (executes code)",
      hint: "Expose render_preview (SwiftUI view -> PNG). Borderline: it EXECUTES the view's code to produce the image. Enable deliberately, per chat, if you want it.",
    },
    false,
  )
  .field(
    "showWindowTool",
    "boolean",
    {
      displayName: "Show window/tab tool (debug)",
      hint: "Expose xcode_list_windows to the model. Normally unnecessary — tab identifiers are resolved and injected automatically. For debugging only.",
    },
    false,
  )
  .build();
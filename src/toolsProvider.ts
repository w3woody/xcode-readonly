import { rawFunctionTool, type ToolsProviderController } from "@lmstudio/sdk";
import { z } from "zod";
import { configSchematics } from "./config";
import { createRunner } from "./core/runner";
import { selectTools } from "./core/toolSpecs";
import type { ResolvedConfig } from "./core/types";
import { numOr } from "./core/util";

/**
 * LM Studio tools provider — a thin adapter over the client-agnostic core.
 *
 * The curated tool table (`src/core/toolSpecs.ts`) and the execution engine
 * (`src/core/runner.ts`) are shared with the standalone MCP server. This file
 * only does the LM Studio-specific wiring:
 *
 *   1. Read the per-chat config from the LM Studio settings UI and normalize
 *      it into the core's `ResolvedConfig`.
 *   2. Build the runner for that config.
 *   3. Register the config-selected tools — `selectTools` applies the
 *      enforcement-by-omission gating — as LM Studio `tool()` objects, each
 *      implementation delegating to the runner.
 *
 * The read-only guarantee, path scoping, tab routing, fan-out, source
 * labeling, and truncation all live in the core and are unchanged by this
 * refactor; see `src/core/*` and MAINTENANCE.md for the design history
 * (the "open = accessible" pivot, per-session project filters, duplicate-window
 * dedupe, and labeled fan-out). Config is read once at provider-build time;
 * toggles apply when the provider is rebuilt (next chat / next generation, per
 * LM Studio's plugin lifecycle).
 */

/** Coerce a config value to a string array (defensive; the core filters too). */
function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export async function toolsProvider(ctl: ToolsProviderController) {
  const raw = ctl.getPluginConfig(configSchematics);

  const config: ResolvedConfig = {
    maxReadLines: numOr(raw.get("maxReadLines"), 400),
    maxResultChars: numOr(raw.get("maxResultChars"), 12_000),
    excludedProjects: asStringArray(raw.get("excludedProjects")),
    allowedProjects: asStringArray(raw.get("allowedProjects")),
    enableBuildLog: raw.get("enableBuildLog") === true,
    enableTestList: raw.get("enableTestList") === true,
    enableNavigatorIssues: raw.get("enableNavigatorIssues") === true,
    enableRenderPreview: raw.get("enableRenderPreview") === true,
    showWindowTool: raw.get("showWindowTool") === true,
  };

  const runner = createRunner(config);

  return selectTools(config).map((spec) =>
    {
      // zod 4 schemas can't go through LM Studio's tool(): it wraps them in
      // its own bundled zod 3 (z.object) and zod-to-json-schema, which yields
      // an empty JSON schema and throws on every parse. So convert with zod 4's
      // native toJSONSchema and validate with zod 4 ourselves.
      const schema = z.object(spec.parameters);
      // draft-7 + output mode reproduces what zod-to-json-schema emitted
      // under zod 3 (incl. additionalProperties: false), so the model sees
      // the same tool definitions as before.
      const parametersJsonSchema = z.toJSONSchema(schema, { target: "draft-7" });
      return rawFunctionTool({
        name: spec.name,
        description: spec.description(config),
        parametersJsonSchema,
        implementation: (params, ctx) => {
          const parsed = schema.safeParse(params);
          if (!parsed.success) {
            throw new Error(`Failed to parse arguments for tool "${spec.name}":\n${z.prettifyError(parsed.error)}`);
          }
          return spec.isProjectsReport
            ? runner.runProjectsReport(ctx)
            : runner.run(spec.runSpec!, parsed.data, ctx);
        },
      });
    },
  );
}
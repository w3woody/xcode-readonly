/**
 * Pure, client-agnostic helpers shared by the core and both frontends.
 * Nothing here imports a host SDK.
 */

/**
 * Validate a numeric config value: a positive finite number, else fallback.
 * (Moved verbatim from the LM Studio toolsProvider.)
 */
export function numOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Normalize a multi-line description template into the single-line form the
 * model sees.
 *
 * This replicates the behavior of @lmstudio/sdk's `text` tag for the
 * descriptions used here (strip leading/trailing whitespace, collapse
 * internal whitespace runs — including newlines — to single spaces), so the
 * LM Studio frontend's descriptions stay byte-identical to the pre-refactor
 * `text` output.
 *
 * Why not just import `text`? Because that would pull `@lmstudio/sdk` into
 * the core's dependency graph — and therefore into the MCP server's install
 * tree, where it is never used. The whole point of the core split is that
 * the MCP path depends only on `@modelcontextprotocol/sdk` + `zod`. So the
 * core carries this small local equivalent instead.
 *
 * The plugin's descriptions carry no meaningful intra-line multiple spaces
 * and no significant indentation, so whitespace-collapsing + trimming is
 * behaviorally identical to `text` for every description in the tool table.
 */
export function templateText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}
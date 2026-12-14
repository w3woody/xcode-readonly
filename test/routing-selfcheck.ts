/**
 * Window-routing self-check (pickWindowFor) — nested-projects regression.
 *
 * Imports src/bridge.ts for its pure routing helper only; nothing here
 * connects to Xcode or spawns mcpbridge (ensureBridge is lazy). Fixtures are
 * real temp dirs so realpath normalization runs as it does on a Mac.
 *
 *     npx tsx test/routing-selfcheck.ts
 */

import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pickWindowFor, type WindowEntry } from "../src/bridge";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? `\n          ${detail}` : ""}`);
  }
}

const root = realpathSync(mkdtempSync(join(tmpdir(), "xr-routing-")));
const mk = (...parts: string[]) => mkdirSync(join(root, ...parts), { recursive: true });
const p = (...parts: string[]) => join(root, ...parts);
const win = (tab: string, ...ws: string[]): WindowEntry => ({ tabIdentifier: tab, workspacePath: p(...ws) });

/** Explicit and lenient routing must agree, in both inventory orders. */
function expect(name: string, windows: WindowEntry[], hint: string, want: string | null): void {
  for (const order of [windows, [...windows].reverse()]) {
    const tag = windows.length > 1 ? ` [${order[0].tabIdentifier} first]` : "";
    const ex = pickWindowFor(order, { explicitPath: hint });
    check(`${name}${tag}: explicit -> ${want}`, ex === want, `got ${ex}`);
    if (order.length > 1) {
      const fb = pickWindowFor(order, { fallbackPath: hint });
      check(`${name}${tag}: fallback -> ${want}`, fb === want, `got ${fb}`);
    }
  }
}

try {
  // ── Nested: Repo/Outer.xcodeproj + Repo/Sub/Inner.xcodeproj ─────────────
  console.log("\nNested projects in one tree");
  mk("Repo", "Outer.xcodeproj");
  mk("Repo", "Sources");
  mk("Repo", "Sub", "Inner.xcodeproj");
  mk("Repo", "Sub", "Src");
  const nested = [win("OUTER", "Repo", "Outer.xcodeproj"), win("INNER", "Repo", "Sub", "Inner.xcodeproj")];
  expect("outer project dir (fan-out route)", nested, p("Repo"), "OUTER");
  expect("file at outer root", nested, p("Repo", "Package.swift"), "OUTER");
  expect("outer source dir", nested, p("Repo", "Sources"), "OUTER");
  expect("file in outer source dir", nested, p("Repo", "Sources", "a.swift"), "OUTER");
  expect("inner project dir (fan-out route)", nested, p("Repo", "Sub"), "INNER");
  expect("file at inner root", nested, p("Repo", "Sub", "x.swift"), "INNER");
  expect("file in inner source dir", nested, p("Repo", "Sub", "Src", "b.swift"), "INNER");
  expect("outer .xcodeproj path", nested, p("Repo", "Outer.xcodeproj"), "OUTER");
  expect("inner .xcodeproj path", nested, p("Repo", "Sub", "Inner.xcodeproj"), "INNER");

  // ── Pre-existing tolerant matches must survive ───────────────────────────
  console.log("\nSingle-project tolerances (unchanged behaviour)");
  mk("Hollins", "App", "App.xcodeproj");
  mk("Hollins", "App", "App", "Views");
  const hollins = [win("H", "Hollins", "App", "App.xcodeproj")];
  expect("file in app-target subdir", hollins, p("Hollins", "App", "App", "Views", "v.swift"), "H");
  expect("file elsewhere in project dir (chat-G)", hollins, p("Hollins", "App", "README.md"), "H");
  expect("ancestor dir hint (root/dir hint)", hollins, p("Hollins"), "H");
  expect("file beside project folder (parent-dir hint)", hollins, p("Hollins", "notes.txt"), "H");
  expect("trailing slash on hint", hollins, p("Hollins", "App") + "/", "H");

  console.log("\nSibling projects");
  mk("Sib", "A", "A.xcodeproj");
  mk("Sib", "B", "B.xcodeproj");
  const sibs = [win("A", "Sib", "A", "A.xcodeproj"), win("B", "Sib", "B", "B.xcodeproj")];
  expect("file in A", sibs, p("Sib", "A", "f.swift"), "A");
  expect("file in B", sibs, p("Sib", "B", "f.swift"), "B");
  expect("unrelated path refused", sibs, p("Elsewhere", "f.swift"), null);

  console.log("\nDuplicate windows keep inventory order");
  const dup = [win("D1", "Sib", "A", "A.xcodeproj"), win("D2", "Sib", "A", "A.xcodeproj")];
  check("explicit -> first in inventory", pickWindowFor(dup, { explicitPath: p("Sib", "A", "f.swift") }) === "D1");
  check("fallback -> first in inventory", pickWindowFor(dup, { fallbackPath: p("Sib", "A") }) === "D1");
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n${"=".repeat(64)}`);
console.log(`${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log("ROUTING SELF-CHECK FAILED");
  process.exit(1);
}
console.log("ROUTING SELF-CHECK PASSED");

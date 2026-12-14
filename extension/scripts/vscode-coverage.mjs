import * as NodeFs from "node:fs";

import * as Coverage from "@vitest/istanbul-lib-coverage";
import * as SourceMaps from "@vitest/istanbul-lib-source-maps";

/**
 * Combines coverage from the VS Code profiles that have finished so far.
 *
 * The profiles run in sequence against the same build. Merge their counters
 * while they still refer to identical JavaScript locations, then map the
 * combined counts back to TypeScript.
 */
export async function mochaGlobalTeardown() {
  if (!globalThis.__coverage__) {
    throw new Error("The extension was not instrumented");
  }
  const coverage = Coverage.createCoverageMap(globalThis.__coverage__);
  const countersPath = process.env.MARIMO_TEST_COUNTERS;
  if (NodeFs.existsSync(countersPath)) {
    coverage.merge(JSON.parse(NodeFs.readFileSync(countersPath, "utf8")));
  }
  NodeFs.writeFileSync(countersPath, JSON.stringify(coverage));
  const typeScriptCoverage =
    await SourceMaps.createSourceMapStore().transformCoverage(coverage);
  NodeFs.writeFileSync(
    process.env.MARIMO_TEST_COVERAGE,
    JSON.stringify(typeScriptCoverage),
  );
}

import * as NodeFs from "node:fs";

import * as Coverage from "@vitest/istanbul-lib-coverage";
import * as SourceMaps from "@vitest/istanbul-lib-source-maps";

/** Saves the extension host's counters after the last Mocha suite. */
export async function mochaGlobalTeardown() {
  if (!globalThis.__coverage__) {
    throw new Error("The extension was not instrumented");
  }
  const coverage = Coverage.createCoverageMap(globalThis.__coverage__);
  // The two profiles run in sequence against the same temporary build. Merge
  // its counters before source mapping, while both use identical locations.
  const counters = process.env.MARIMO_TEST_COUNTERS;
  if (NodeFs.existsSync(counters)) {
    coverage.merge(JSON.parse(NodeFs.readFileSync(counters, "utf8")));
  }
  NodeFs.writeFileSync(counters, JSON.stringify(coverage));
  const mapped =
    await SourceMaps.createSourceMapStore().transformCoverage(coverage);
  NodeFs.writeFileSync(
    process.env.MARIMO_TEST_COVERAGE,
    JSON.stringify(mapped),
  );
}

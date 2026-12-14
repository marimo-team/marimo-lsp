import fs from "node:fs";
import path from "node:path";

import { createCoverageMap } from "@vitest/istanbul-lib-coverage";
import { createSourceMapStore } from "@vitest/istanbul-lib-source-maps";

/** Saves the extension host's counters after the last Mocha suite. */
export async function mochaGlobalTeardown() {
  if (!globalThis.__coverage__) {
    throw new Error("The extension was not instrumented");
  }
  const coverage = createCoverageMap(globalThis.__coverage__);
  const mapped = await createSourceMapStore().transformCoverage(coverage);
  fs.mkdirSync(path.dirname(process.env.MARIMO_TEST_COVERAGE), {
    recursive: true,
  });
  fs.writeFileSync(process.env.MARIMO_TEST_COVERAGE, JSON.stringify(mapped));
}

/**
 * Combines Vitest and extension host coverage by source location.
 * @module
 */
import * as NodeFs from "node:fs/promises";

import * as Coverage from "@vitest/istanbul-lib-coverage";
import * as Report from "@vitest/istanbul-lib-report";

async function readCoverage(suite) {
  const json = await NodeFs.readFile(
    `coverage/typescript-${suite}/coverage-final.json`,
    "utf8",
  );
  const map = Coverage.createCoverageMap({});
  for (const file of Object.values(JSON.parse(json))) {
    // CI jobs can check out the repository in different directories.
    file.path = file.path.replaceAll("\\", "/").replace(/^.*\/extension\//, "");
    map.addFileCoverage(file);
  }
  return map;
}

const coverageMap = await readCoverage("vitest");
const editor = await readCoverage("vscode");
// Vitest includes untested files and owns the exclusions in vite.config.mts.
const sources = new Set(coverageMap.files());
editor.filter((file) => sources.has(file));
coverageMap.merge(editor);

const dir = "coverage/typescript";
const context = Report.createContext({ dir, coverageMap });
for (const reporter of ["json", "json-summary", "lcov", "text-summary"]) {
  Report.create(reporter).execute(context);
}
console.log(`Open extension/${dir}/lcov-report/index.html to browse coverage.`);

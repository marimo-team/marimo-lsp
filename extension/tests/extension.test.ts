import * as Vitest from "@effect/vitest";

import * as pkg from "../package.json";
import { NOTEBOOK_TYPE } from "../src/constants.ts";

Vitest.describe("package.json", () => {
  Vitest.it("contributes one notebook type", () => {
    Vitest.expect(pkg.contributes.notebooks.map((n) => n.type)).toEqual([
      NOTEBOOK_TYPE,
    ]);
  });
});

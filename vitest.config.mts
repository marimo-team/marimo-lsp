import * as NodePath from "node:path";

import extension from "./extension/vite.config.mts";

export default {
  root: NodePath.join(import.meta.dirname, "extension"),
  test: {
    watch: false,
    projects: ["./vite.config.mts", "../packages/tools/vite.config.ts"],
    coverage: extension.test?.coverage,
  },
};

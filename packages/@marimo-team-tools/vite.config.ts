import { defineConfig } from "vite-plus";

// Each worker needs its own copy of Effect and its platform's WASM loader.
const worker = {
  deps: { alwaysBundle: [/^effect(\/|$)/], onlyBundle: false as const },
  minify: true,
  dts: false,
};

export default defineConfig({
  lint: { options: { typeAware: true, typeCheck: true } },
  pack: [
    {
      entry: ["src/index.ts", "src/node.ts", "src/browser.ts"],
      platform: "neutral",
      deps: { neverBundle: ["#platform", /^node:/] },
      copy: ["rust/target/bindings/marimo_wasm_bg.wasm"],
      dts: true,
    },
    {
      ...worker,
      entry: { "worker-node": "src/worker.ts" },
      alias: { "#platform": import.meta.dirname + "/src/node.ts" },
    },
    {
      ...worker,
      entry: { "worker-browser": "src/worker.ts" },
      alias: { "#platform": import.meta.dirname + "/src/browser.ts" },
      platform: "browser",
    },
  ],
});

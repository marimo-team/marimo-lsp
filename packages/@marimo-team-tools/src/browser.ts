/**
 * Resolves browser assets relative to the installed module.
 * @module
 */
// Bundlers discover workers when the URL appears directly in the constructor.
export const spawnWorker = () =>
  new Worker(new URL("./worker-browser.js", import.meta.url), {
    type: "module",
  });

export const wasmSource = () => new URL("./marimo_wasm_bg.wasm", import.meta.url);

/** Compile the Rust library and generate bindings for both workers. */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const target = "wasm32-unknown-unknown";
execFileSync(
  "cargo",
  ["build", "--locked", "--manifest-path", "rust/Cargo.toml", "--release", "--target", target],
  { stdio: "inherit" },
);

execFileSync(
  resolve(".cache/wasm-tools/bin/wasm-bindgen"),
  [
    "--target",
    "web",
    "--omit-default-module-path",
    "--out-dir",
    "rust/target/bindings",
    `rust/target/${target}/release/marimo_wasm.wasm`,
  ],
  { stdio: "inherit" },
);

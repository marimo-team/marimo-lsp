import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const target = "wasm32-unknown-unknown";
NodeChildProcess.execFileSync(
  "cargo",
  ["build", "--locked", "--manifest-path", "rust/Cargo.toml", "--release", "--target", target],
  { stdio: "inherit" },
);

NodeChildProcess.execFileSync(
  NodePath.resolve(".cache/wasm-tools/bin/wasm-bindgen"),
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

import { copyFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sourceDirectory = fileURLToPath(new URL("./helm-gzip-wasm/", import.meta.url));
const assetsDirectory = path.join(sourceDirectory, "assets");
const goVersion = execFileSync("go", ["version"], { encoding: "utf8" }).trim();
if (!/\bgo1\.26\.8\b/u.test(goVersion)) throw new Error(`Helm v4.3.3 gzip assets require Go 1.26.8, found ${goVersion}`);
const goRoot = execFileSync("go", ["env", "GOROOT"], { encoding: "utf8" }).trim();

execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", path.join(assetsDirectory, "helm-gzip.wasm"), "."], {
  cwd: sourceDirectory,
  env: { ...process.env, GOOS: "js", GOARCH: "wasm", CGO_ENABLED: "0" },
  stdio: "inherit",
});
await copyFile(path.join(goRoot, "lib", "wasm", "wasm_exec.js"), path.join(assetsDirectory, "wasm_exec.cjs"));

import { chmod, copyFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sourceDirectory = fileURLToPath(new URL("./helm-gzip-wasm/", import.meta.url));
const assetsDirectory = path.join(sourceDirectory, "assets");
const goEnvironment = { ...process.env, GOTOOLCHAIN: "go1.27.4" };
const goVersion = execFileSync("go", ["version"], { encoding: "utf8", env: goEnvironment }).trim();
if (!/\bgo1\.27\.4\b/u.test(goVersion)) throw new Error(`Helm v4.3.3 gzip assets require Go 1.27.4, found ${goVersion}`);
const goRoot = execFileSync("go", ["env", "GOROOT"], { encoding: "utf8", env: goEnvironment }).trim();

execFileSync("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", path.join(assetsDirectory, "helm-gzip.wasm"), "."], {
  cwd: sourceDirectory,
  env: { ...goEnvironment, GOOS: "js", GOARCH: "wasm", CGO_ENABLED: "0" },
  stdio: "inherit",
});
const runtimeDestination = path.join(assetsDirectory, "wasm_exec.cjs");
await rm(runtimeDestination, { force: true });
await copyFile(path.join(goRoot, "lib", "wasm", "wasm_exec.js"), runtimeDestination);
await chmod(runtimeDestination, 0o644);

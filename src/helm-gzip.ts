import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

interface GoWasmRuntime {
  readonly importObject: WebAssembly.Imports;
  run(instance: WebAssembly.Instance): Promise<void>;
}

type GoWasmConstructor = new () => GoWasmRuntime;
type HelmGzipFunction = (input: Uint8Array) => Uint8Array;

type GzipGlobals = typeof globalThis & {
  Go?: GoWasmConstructor;
  helmTypescriptGzip?: HelmGzipFunction;
};

let helmGzip: HelmGzipFunction | undefined;
let runtimeError: unknown;

export function gzipWithHelmHeader(tar: Uint8Array): Buffer {
  const compressor = getCompressor();
  const compressed = compressor(tar);
  return Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength);
}

function getCompressor(): HelmGzipFunction {
  if (runtimeError !== undefined) throw runtimeError;
  if (helmGzip) return helmGzip;

  const require = createRequire(import.meta.url);
  require("./helm-gzip/wasm_exec.cjs");

  const globals = globalThis as GzipGlobals;
  if (!globals.Go) throw new Error("Helm gzip WebAssembly runtime did not initialize");

  const go = new globals.Go();
  const bytes = readFileSync(new URL("./helm-gzip/helm-gzip.wasm", import.meta.url));
  const module = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(module, go.importObject);
  void go.run(instance).catch((error: unknown) => {
    runtimeError = error;
  });

  const compressor = globals.helmTypescriptGzip;
  if (!compressor) throw new Error("Helm gzip WebAssembly compressor did not initialize");
  helmGzip = compressor;
  return compressor;
}

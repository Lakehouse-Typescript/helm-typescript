import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

interface GoWasmRuntime {
  readonly importObject: WebAssembly.Imports;
  run(instance: WebAssembly.Instance): Promise<void>;
}

type GoWasmConstructor = new () => GoWasmRuntime;
type HelmGzipFunction = (input: Uint8Array) => Uint8Array;
type HelmGzipStartFunction = (writeOutput: (chunk: Uint8Array) => boolean) => string;
type HelmGzipWriteFunction = (input: Uint8Array) => string;
type HelmGzipFinishFunction = () => string;
type HelmGzipAbortFunction = () => void;

type GzipGlobals = typeof globalThis & {
  Go?: GoWasmConstructor;
  helmTypescriptGzip?: HelmGzipFunction;
  helmTypescriptGzipStart?: HelmGzipStartFunction;
  helmTypescriptGzipWrite?: HelmGzipWriteFunction;
  helmTypescriptGzipFinish?: HelmGzipFinishFunction;
  helmTypescriptGzipAbort?: HelmGzipAbortFunction;
};

let helmGzipGlobals: GzipGlobals | undefined;
let runtimeError: unknown;

export function gzipWithHelmHeader(tar: Uint8Array): Buffer {
  const compressor = getCompressor();
  const compressed = compressor(tar);
  return Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength);
}

export interface HelmGzipWriter {
  write(data: Uint8Array): void;
  close(): void;
  abort(): void;
}

export function createHelmGzipWriter(writeOutput: (chunk: Uint8Array) => void): HelmGzipWriter {
  const globals = getGzipGlobals();
  const start = globals.helmTypescriptGzipStart;
  const write = globals.helmTypescriptGzipWrite;
  const finish = globals.helmTypescriptGzipFinish;
  const abortStream = globals.helmTypescriptGzipAbort;
  if (!start || !write || !finish || !abortStream) throw new Error("Helm gzip WebAssembly streaming functions did not initialize");

  let callbackFailed = false;
  let callbackError: unknown;
  let closed = false;
  const callback = (chunk: Uint8Array): boolean => {
    try {
      writeOutput(chunk);
      return true;
    } catch (error) {
      callbackFailed = true;
      callbackError = error;
      return false;
    }
  };
  throwGzipError(start(callback), callbackFailed, callbackError);

  return {
    write(data): void {
      if (closed) throw new Error("Helm gzip writer is closed");
      callbackFailed = false;
      callbackError = undefined;
      throwGzipError(write(data), callbackFailed, callbackError);
    },
    close(): void {
      if (closed) return;
      callbackFailed = false;
      callbackError = undefined;
      const errorMessage = finish();
      closed = true;
      throwGzipError(errorMessage, callbackFailed, callbackError);
    },
    abort(): void {
      if (closed) return;
      abortStream();
      closed = true;
    },
  };
}

function throwGzipError(errorMessage: string, callbackFailed: boolean, callbackError: unknown): void {
  if (callbackFailed) throw callbackError;
  if (errorMessage !== "") throw new Error(errorMessage);
}

function getCompressor(): HelmGzipFunction {
  const compressor = getGzipGlobals().helmTypescriptGzip;
  if (!compressor) throw new Error("Helm gzip WebAssembly compressor did not initialize");
  return compressor;
}

function getGzipGlobals(): GzipGlobals {
  if (runtimeError !== undefined) throw runtimeError;
  if (helmGzipGlobals) return helmGzipGlobals;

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
  helmGzipGlobals = globals;
  return globals;
}

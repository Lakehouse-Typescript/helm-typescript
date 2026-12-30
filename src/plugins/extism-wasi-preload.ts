import { createRequire, syncBuiltinESMExports } from "node:module";

type WasiConstructor = typeof import("node:wasi").WASI;
type WasiModule = { WASI: WasiConstructor };

const require = createRequire(import.meta.url);
const nodeWasi = require("node:wasi") as WasiModule;
const NativeWasi = nodeWasi.WASI;

class PluginWasi extends NativeWasi {
  constructor(options?: ConstructorParameters<typeof NativeWasi>[0]) {
    super({
      ...options,
      version: options?.version ?? "preview1",
      env: options?.env ?? Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
    });
  }
}

nodeWasi.WASI = PluginWasi;
syncBuiltinESMExports();

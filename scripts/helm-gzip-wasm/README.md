# Helm gzip WebAssembly

This helper uses Go's gzip writer to produce the same chart archive bytes as Helm v4.3.3. The synchronous `createHelmTarball` API remains available, while `packageChart` writes archive data through the streaming gzip interface.

The Go source and generated WebAssembly assets live in this directory. Regenerate them by running `npm run build:wasm` from the project root. The script selects Go 1.27.4 and copies the matching Go WebAssembly runtime into `assets`.

The Go runtime and standard library are distributed under the Go BSD-style license. The license is included in `LICENSES/Go.txt`.

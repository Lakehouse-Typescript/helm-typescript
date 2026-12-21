# Helm gzip WebAssembly

This helper uses Go's gzip writer to produce the same chart archive bytes as Helm v4.3.3 while keeping the TypeScript packaging API synchronous.

The Go source and generated WebAssembly assets live in this directory. Regenerate them with Go 1.26.8 by running `npm run build:wasm` from the project root. The build also copies the matching Go WebAssembly runtime into `assets`.

The Go runtime and standard library are distributed under the Go BSD-style license. The license is included in `LICENSES/Go.txt`.

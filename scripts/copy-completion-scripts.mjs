import { chmod, copyFile, mkdir, readdir, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const sourceDirectory = fileURLToPath(new URL("../src/completion-scripts/", import.meta.url));
const destinationDirectory = fileURLToPath(new URL("../dist/src/completion-scripts/", import.meta.url));

await mkdir(destinationDirectory, { recursive: true });
for (const shell of ["bash", "fish", "powershell", "zsh"]) {
  await copyFile(`${sourceDirectory}${shell}.txt`, `${destinationDirectory}${shell}.txt`);
}

const helpSourceDirectory = fileURLToPath(new URL("../src/command-help/", import.meta.url));
const helpDestinationDirectory = fileURLToPath(new URL("../dist/src/command-help/", import.meta.url));
await rm(helpDestinationDirectory, { recursive: true, force: true });
await mkdir(helpDestinationDirectory, { recursive: true });
for (const file of await readdir(helpSourceDirectory)) {
  if (file.endsWith(".txt")) await copyFile(`${helpSourceDirectory}${file}`, `${helpDestinationDirectory}${file}`);
}

const gzipSourceDirectory = fileURLToPath(new URL("../scripts/helm-gzip-wasm/assets/", import.meta.url));
const gzipDestinationDirectory = fileURLToPath(new URL("../dist/src/helm-gzip/", import.meta.url));
await mkdir(gzipDestinationDirectory, { recursive: true });
for (const file of ["helm-gzip.wasm", "wasm_exec.cjs"]) {
  const destination = `${gzipDestinationDirectory}${file}`;
  await rm(destination, { force: true });
  await copyFile(`${gzipSourceDirectory}${file}`, destination);
  await chmod(destination, 0o644);
}

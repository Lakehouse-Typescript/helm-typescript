/**
 * Records what the real Helm prints for command lines, so that the tests can compare helm-typescript with it.
 * To add a command line, add { "args": [...] } to a file listed below and run:
 *
 *   HELM=/path/to/helm node scripts/record-helm-output.mjs
 *
 * The recordings have "/home/helm" where Helm printed the path of the temporary directory that it ran in.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const helm = process.env.HELM ?? "helm";
const recordings = ["cli-commands.json", "cli-completions.json"];
const maxProcesses = 4;
const recordedHome = "/home/helm";

for (const name of recordings) {
  const file = new URL(`../test/fixtures/helm-v4.3.3/${name}`, import.meta.url);
  const { environment, runs } = JSON.parse(await readFile(file, "utf8"));
  const home = await mkdtemp(path.join(os.tmpdir(), "helm-recording-"));
  const temporaryEnvironment = JSON.parse(JSON.stringify(environment).replaceAll(recordedHome, home));
  let next = 0;
  await Promise.all(Array.from({ length: maxProcesses }, async () => {
    while (next < runs.length) {
      const index = next++;
      runs[index] = { args: runs[index].args, ...await run(runs[index].args, temporaryEnvironment) };
    }
  }));
  await rm(home, { recursive: true });
  const lines = runs.map((result) => JSON.stringify(result).replaceAll(home, recordedHome)).join(",\n");
  await writeFile(file, `{"environment":${JSON.stringify(environment)},"runs":[\n${lines}\n]}\n`);
  process.stdout.write(`Recorded ${runs.length} runs in ${name}\n`);
}

function run(args, environment) {
  return new Promise((resolve, reject) => {
    const child = execFile(helm, args, { env: { ...environment, PATH: process.env.PATH } }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ status: error ? error.code : 0, stdout, stderr });
    });
    child.stdin.end();
  });
}

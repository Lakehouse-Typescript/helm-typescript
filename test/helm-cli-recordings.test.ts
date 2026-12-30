import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import "./isolated-home.js";
import { formatCompletions, getCompletions } from "../src/cli/completion.js";

interface Recording {
  readonly environment: Readonly<Record<string, string>>;
  readonly runs: readonly RecordedRun[];
}

interface RecordedRun extends Output {
  readonly args: readonly string[];
}

interface Output {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const maxProcesses = 4;
const recordedHome = "/home/helm";

test("prints the same as Helm 4.3.3 for right and wrong command lines", async (context) => {
  const { environment, runs } = await readRecording("cli-commands.json");
  const home = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-recordings-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const temporaryEnvironment = Object.fromEntries(Object.entries(environment).map(([name, value]) => [name, value.replace(recordedHome, home)]));
  const outputs: Output[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: maxProcesses }, async () => {
    while (next < runs.length) {
      const index = next++;
      outputs[index] = await runCli(runs[index]?.args ?? [], temporaryEnvironment);
    }
  }));
  for (const [index, { args, ...expected }] of runs.entries()) {
    const actual = JSON.parse(JSON.stringify(outputs[index]).replaceAll(home, recordedHome)) as Output;
    assert.deepEqual(actual, expected, `helm ${args.join(" ")}`);
  }
});

test("suggests the same completions as Helm 4.3.3", async (context) => {
  const { environment, runs } = await readRecording("cli-completions.json");
  const previous = { ...process.env };
  context.after(() => {
    process.env = previous;
  });
  process.env = { ...environment, PATH: previous.PATH };
  for (const { args, status, stdout } of runs) {
    const [request, ...completed] = args;
    if (status !== 0 || completed.length === 0) continue;
    const { suggestions, directive } = await getCompletions(completed);
    assert.equal(formatCompletions(suggestions, directive, request === "__completeNoDesc"), stdout, `helm ${args.join(" ")}`);
  }
});

async function readRecording(name: string): Promise<Recording> {
  return JSON.parse(await readFile(path.resolve("test/fixtures/helm-v4.3.3", name), "utf8")) as Recording;
}

function runCli(args: readonly string[], environment: Readonly<Record<string, string>>): Promise<Output> {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [cliPath, ...args], { env: { ...environment, PATH: process.env.PATH } }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ status: error ? Number(error.code) : 0, stdout, stderr });
    });
    child.stdin?.end();
  });
}

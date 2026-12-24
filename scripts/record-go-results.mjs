// Records again what Helm's own code answers to the cases in test/fixtures/helm-v4.3.3/go. This needs Go.
//
// node scripts/record-go-results.mjs [area...]
//
// To add a case, write its input into the file of its area and run this script.
import { spawn } from "node:child_process";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const directory = new URL("../test/fixtures/helm-v4.3.3/go/", import.meta.url);
const tools = fileURLToPath(new URL("go-tools/", import.meta.url));
const wanted = process.argv.slice(2);
const areas = (await readdir(directory)).map((file) => file.replace(/\.json$/, "")).filter((area) => wanted.length === 0 || wanted.includes(area));
const files = await Promise.all(areas.map(async (area) => ({ area, ...JSON.parse(await readFile(new URL(`${area}.json`, directory), "utf8")) })));

const lines = files.flatMap(({ area, shared, cases }) => cases.map(({ input }) => JSON.stringify({ area, input: { ...shared, ...input } })));
const answers = await runGo(lines.join("\n"));
if (answers.length !== lines.length) throw new Error(`${lines.length} cases, but ${answers.length} answers`);
for (const { area, shared, cases } of files) {
  let changes = 0;
  const texts = cases.map(({ name, input, ...previous }) => {
    const answer = answers.shift();
    if (JSON.stringify(answer) !== JSON.stringify(previous)) changes += 1;
    return JSON.stringify({ name, input, ...answer });
  });
  await writeFile(new URL(`${area}.json`, directory), `{${shared === undefined ? "" : `"shared":${JSON.stringify(shared)},`}"cases":[\n${texts.join(",\n")}\n]}\n`);
  console.log(`${area}: ${cases.length} cases, ${changes} changed`);
}

function runGo(input) {
  return new Promise((resolve, reject) => {
    const child = spawn("go", ["run", "./run-cases"], { cwd: tools, env: { ...process.env, TZ: "UTC" }, stdio: ["pipe", "pipe", "inherit"] });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(output.trim().split("\n").map((line) => JSON.parse(line)));
      else reject(new Error(`go run ended with exit code ${code}`));
    });
    child.stdin.end(input);
  });
}

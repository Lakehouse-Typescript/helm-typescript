import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";
import { pullChart } from "../src/repositories/pull.js";
import { defaultKeyringPath, verifyChart, verifyChartBytes } from "../src/verification/provenance.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const fixtureDirectory = fileURLToPath(new URL("../../test/fixtures/provenance/", import.meta.url));
const chartPath = path.join(fixtureDirectory, "hashtest-1.2.3.tgz");
const provenancePath = `${chartPath}.prov`;
const expectedVerification = {
  signedBy: ["Helm Testing (This key should only be used for testing. DO NOT TRUST.) <helm-testing@helm.sh>"],
  fingerprint: "5E615389B53CA37F0EE60BD3843BBF981FC18762",
  fileHash: "sha256:c6841b3a895f1444a6738b5d04564a57e860ce42f8519c3be807fb6d9bee7888",
  fileName: "hashtest-1.2.3.tgz",
};

test("verifies Helm provenance with binary, armored, and GnuPG keybox keyrings", async () => {
  const keyrings = ["helm-test-key.pub", "helm-test-key.asc", "helm-mixed-keyring.asc", "helm-test-key.kbx"];
  for (const keyring of keyrings) {
    assert.deepEqual(await verifyChart(chartPath, { keyringPath: path.join(fixtureDirectory, keyring) }), expectedVerification);
  }

  const cli = await runNode([cliPath, "verify", chartPath, "--keyring", path.join(fixtureDirectory, "helm-test-key.kbx")]);
  assert.equal(cli.status, 0);
  assert.equal(cli.stdout, `Signed by: ${expectedVerification.signedBy[0]}\nUsing Key With Fingerprint: ${expectedVerification.fingerprint}\nChart Hash Verified: ${expectedVerification.fileHash}\n`);
});

test("selects the Helm-compatible default keyring from GNUPGHOME", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-keyring-default-"));
  const previousHome = process.env.GNUPGHOME;
  const legacyKeyring = path.join(root, "pubring.gpg");
  const keybox = path.join(root, "pubring.kbx");
  try {
    process.env.GNUPGHOME = root;
    assert.equal(defaultKeyringPath(), legacyKeyring);
    await writeFile(keybox, "keybox");
    assert.equal(defaultKeyringPath(), keybox);
    await writeFile(legacyKeyring, "legacy");
    assert.equal(defaultKeyringPath(), legacyKeyring);
  } finally {
    if (previousHome === undefined) delete process.env.GNUPGHOME;
    else process.env.GNUPGHOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects tampered provenance, chart hashes, and incomplete keyrings", async () => {
  const archive = await readFile(chartPath);
  const provenance = await readFile(provenancePath);
  const keyring = path.join(fixtureDirectory, "helm-test-key.pub");

  const changedArchive = Buffer.from(archive);
  changedArchive[0] = (changedArchive[0] ?? 0) ^ 0xff;
  await assert.rejects(verifyChartBytes(changedArchive, provenance, expectedVerification.fileName, keyring), /sha256 sum does not match/u);
  await assert.rejects(verifyChartBytes(archive, provenance, "other-chart.tgz", keyring), /does not contain a SHA/u);
  await assert.rejects(verifyChartBytes(archive, Buffer.from(provenance.toString("utf8").replace("Test chart versioning", "Changed chart text")), expectedVerification.fileName, keyring), /openpgp: invalid signature: RSA verification failure/u);
  await assert.rejects(verifyChart(chartPath, { keyringPath: path.join(fixtureDirectory, "missing-keyring") }), new RegExp(`failed to load keyring: open ${path.join(fixtureDirectory, "missing-keyring")}: no such file or directory`, "u"));
  await assert.rejects(verifyChart(path.join(fixtureDirectory, "missing-chart.tgz"), { keyringPath: keyring }), new RegExp(`stat ${path.join(fixtureDirectory, "missing-chart.tgz")}: no such file or directory`, "u"));
  await assert.rejects(verifyChart(provenancePath, { keyringPath: keyring }), /chart must be a tgz file/u);

  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-verify-directory-"));
  try {
    await assert.rejects(verifyChart(directory, { keyringPath: keyring }), /unpacked charts cannot be verified/u);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("pull fetches provenance, verifies charts, and reports missing signatures", async () => {
  const archive = await readFile(chartPath);
  const provenance = await readFile(provenancePath);
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-pull-provenance-"));
  const server = createServer((request, response) => {
    if (request.url === "/hashtest-1.2.3.tgz" || request.url === "/missing.tgz" || request.url === "/missing-verify.tgz" || request.url === "/bad.tgz") response.writeHead(200).end(archive);
    else if (request.url === "/hashtest-1.2.3.tgz.prov") response.writeHead(200).end(provenance);
    else if (request.url === "/bad.tgz.prov") response.writeHead(200).end(provenance.toString("utf8").replace("Test chart versioning", "Changed chart text"));
    else response.writeHead(404).end("not found");
  });
  try {
    const url = await listen(server);
    const provenanceDirectory = path.join(root, "with-provenance");
    const verifyDirectory = path.join(root, "verified");
    const untarDestination = path.join(root, "untar");
    await Promise.all([mkdir(provenanceDirectory), mkdir(verifyDirectory)]);

    const fetched = await pullChart(`${url}/hashtest-1.2.3.tgz`, {
      destination: provenanceDirectory,
      provenance: true,
    });
    assert.deepEqual(await readFile(fetched), archive);
    assert.deepEqual(await readFile(`${fetched}.prov`), provenance);

    let verificationOutput = "";
    const verified = await pullChart(`${url}/hashtest-1.2.3.tgz`, {
      destination: verifyDirectory,
      verify: true,
      keyringPath: path.join(fixtureDirectory, "helm-test-key.kbx"),
      onMessage: (message) => verificationOutput += message,
    });
    assert.deepEqual(await readFile(verified), archive);
    assert.deepEqual(await readFile(`${verified}.prov`), provenance);
    assert.equal(verificationOutput, `Signed by: ${expectedVerification.signedBy[0]}\nUsing Key With Fingerprint: ${expectedVerification.fingerprint}\nChart Hash Verified: ${expectedVerification.fileHash}\n`);

    const untarOutput: string[] = [];
    const extracted = await pullChart(`${url}/hashtest-1.2.3.tgz`, {
      destination: untarDestination,
      untar: true,
      verify: true,
      keyringPath: path.join(fixtureDirectory, "helm-test-key.pub"),
      onMessage: (message) => untarOutput.push(message),
    });
    assert.equal(extracted, path.join(untarDestination, "hashtest"));
    assert.equal(untarOutput.join(""), verificationOutput);
    await assert.rejects(readFile(path.join(untarDestination, "hashtest-1.2.3.tgz.prov")), { code: "ENOENT" });

    const warningOutput: string[] = [];
    const missingProvenance = await pullChart(`${url}/missing.tgz`, {
      destination: provenanceDirectory,
      provenance: true,
      onMessage: (message) => warningOutput.push(message),
    });
    assert.equal(missingProvenance, path.join(provenanceDirectory, "missing.tgz"));
    await assert.deepEqual(await readFile(missingProvenance), archive);
    assert.equal(warningOutput.join(""), `WARNING: Verification not found for ${url}/missing.tgz: failed to fetch ${url}/missing.tgz.prov : 404 Not Found\n`);
    await assert.rejects(
      pullChart(`${url}/missing-verify.tgz`, { destination: verifyDirectory, verify: true, keyringPath: path.join(fixtureDirectory, "helm-test-key.pub") }),
      /failed to fetch provenance/u,
    );
    assert.deepEqual(await readFile(path.join(verifyDirectory, "missing-verify.tgz")), archive);
    await assert.rejects(readFile(path.join(verifyDirectory, "missing-verify.tgz.prov")), { code: "ENOENT" });
    await assert.rejects(
      pullChart(`${url}/bad.tgz`, { destination: verifyDirectory, verify: true, keyringPath: path.join(fixtureDirectory, "helm-test-key.pub") }),
      /openpgp: invalid signature/u,
    );
    assert.deepEqual(await readFile(path.join(verifyDirectory, "bad.tgz")), archive);
    assert.match(await readFile(path.join(verifyDirectory, "bad.tgz.prov"), "utf8"), /Changed chart text/u);
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") reject(new Error("server did not bind to a TCP port"));
      else resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function runNode(arguments_: readonly string[]): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, arguments_);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr += chunk);
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

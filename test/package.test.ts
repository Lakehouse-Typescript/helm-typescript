import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstat, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as openpgp from "openpgp";
import "./isolated-home.js";
import { loadChart } from "../src/charts/chart.js";
import { readChartArchive } from "../src/charts/archive.js";
import { createHelmTarball, packageChart } from "../src/charts/package.js";
import { verifyChart } from "../src/verification/provenance.js";
import { stringifyYaml } from "../src/yaml.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("chart metadata follows Helm's timestamp and scalar quoting rules", () => {
  const cases = [
    ["2024-02-29", 'value: "2024-02-29"\n'],
    ["2023-02-29", "value: 2023-02-29\n"],
    ["2024-01-01T10:00:00", "value: 2024-01-01T10:00:00\n"],
    ["2024-01-01T10:00:00Z", 'value: "2024-01-01T10:00:00Z"\n'],
    ["<<", "value: <<\n"],
  ] as const;
  for (const [value, expected] of cases) assert.equal(stringifyYaml({ value }), expected);
});

test("chart metadata follows Helm's Unicode line break formatting", () => {
  const cases = [
    ["a\u0085b", "value: a b\n"],
    ["a\u0085\u0085b", "value: |-\n  a\n  b\n"],
    ["a\u2028b", "value: 'a\u2028  b'\n"],
    ["a\u2028 b", 'value: "a\\L b"\n'],
    ["a\n\u2028", "value: |+\n  a\n\u2028"],
  ] as const;
  for (const [value, expected] of cases) assert.equal(stringifyYaml({ value }), expected);
});

test("package writes normalized metadata and expands dependencies with repeatable timestamps", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-"));
  const chartPath = path.join(directory, "parent");
  const sourceDateEpoch = new Date("2021-01-01T00:00:00.000Z");
  try {
    await mkdir(path.join(chartPath, "templates"), { recursive: true });
    await mkdir(path.join(chartPath, "charts", "child", "templates"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.2.3\ndescription: Parent\ndependencies:\n  - name: child\n    version: \">=0.1.0\"\n    repository: file://../child\nunknownField: omit-me\n");
    await writeFile(path.join(chartPath, "Chart.lock"), "generated: 2024-03-04T05:06:07+02:00\ndigest: sha256:abc\ndependencies:\n  - name: child\n    version: 1.0.0\n    repository: file://../child\n");
    await writeFile(path.join(chartPath, "values.yaml"), "enabled: true\n");
    await writeFile(path.join(chartPath, "templates", "root.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: root\n");
    await writeFile(path.join(chartPath, "charts", "child", "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(chartPath, "charts", "child", "templates", "child.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child\n");

    const archivePath = await packageChart(chartPath, {
      destination: path.join(directory, "packages"),
      version: "2.1.0",
      appVersion: "9.2",
      sourceDateEpoch,
    });
    const chart = await loadChart(archivePath);
    assert.equal(chart.metadata.version, "2.1.0");
    assert.equal(chart.metadata.appVersion, "9.2");
    assert.equal(chart.dependencies[0]?.metadata.name, "child");
    assert.equal(chart.dependencies[0]?.templates[0]?.name, "templates/child.yaml");
    assert.equal(chart.raw.get("Chart.yaml")?.toString("utf8"), "apiVersion: v2\nappVersion: \"9.2\"\ndependencies:\n- name: child\n  repository: file://../child\n  version: '>=0.1.0'\ndescription: Parent\nname: parent\nversion: 2.1.0\n");
    assert.equal(chart.raw.get("Chart.lock")?.toString("utf8"), "dependencies:\n- name: child\n  repository: file://../child\n  version: 1.0.0\ndigest: sha256:abc\ngenerated: \"2021-01-01T00:00:00Z\"\n");

    const modTimes = new Map<string, Date>();
    const files = await readChartArchive(archivePath, { maxBytes: 300 * 1024 * 1024, maxEntries: 50_000, modTimes });
    assert.deepEqual([...files.keys()], [
      "Chart.yaml",
      "Chart.lock",
      "values.yaml",
      "templates/root.yaml",
      "charts/child/Chart.yaml",
      "charts/child/templates/child.yaml",
    ]);
    assert.ok([...modTimes.values()].every((time) => time.toISOString() === sourceDateEpoch.toISOString()));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package preserves Helm Chart.lock timestamp precision and offsets", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-lock-timestamps-"));
  const chartPath = path.join(directory, "sample");
  try {
    await mkdir(chartPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    const timestampCases = [
      { input: "2021-05-02T15:07:22.1099921+02:00", expected: "2021-05-02T15:07:22.1099921+02:00" },
      { input: "2024-03-04T05:06:07.100000000+02:00", expected: "2024-03-04T05:06:07.1+02:00" },
      { input: "2024-03-04T05:06:07.000000000Z", expected: "2024-03-04T05:06:07Z" },
      { input: "2024-03-04T05:06:07+00:00", expected: "2024-03-04T05:06:07Z" },
    ];

    for (const [index, timestamp] of timestampCases.entries()) {
      const destination = path.join(directory, `package-${index}`);
      await mkdir(destination);
      await writeFile(path.join(chartPath, "Chart.lock"), `dependencies: []\ndigest: sha256:abc\ngenerated: "${timestamp.input}"\n`);
      const archivePath = await packageChart(chartPath, { destination });
      const modTimes = new Map<string, Date>();
      const archive = await readChartArchive(archivePath, { maxBytes: 300 * 1024 * 1024, maxEntries: 50_000, modTimes });
      assert.ok(archive.get("Chart.lock")?.toString("utf8").includes(`generated: "${timestamp.expected}"\n`), timestamp.input);
      assert.equal(modTimes.get("Chart.lock")?.getTime(), Math.floor(Date.parse(timestamp.input) / 1000) * 1000, timestamp.input);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("tar entries round file timestamps to the nearest second", async () => {
  const longPath = `sample/templates/${"x".repeat(120)}.yaml`;
  const archive = createHelmTarball([
    { name: "sample/values.yaml", data: Buffer.from("rounded down\n"), modTime: new Date("2024-01-01T00:00:00.499Z") },
    { name: "sample/templates/example.yaml", data: Buffer.from("rounded up\n"), modTime: new Date("2024-01-01T00:00:00.500Z") },
    { name: "sample/Chart.yaml", data: Buffer.from("pre-epoch\n"), modTime: new Date("1969-12-31T23:59:59.400Z") },
    { name: "sample/templates/λ.yaml", data: Buffer.from("unicode path\n"), modTime: new Date("2024-01-01T00:00:00.000Z") },
    { name: "sample/templates/λ-pre-epoch.yaml", data: Buffer.from("combined PAX records\n"), modTime: new Date("1969-12-31T23:59:59.400Z") },
    { name: longPath, data: Buffer.from("long path\n"), modTime: new Date("2024-01-01T00:00:00.000Z") },
  ]);
  const modTimes = new Map<string, Date>();
  const files = await readChartArchive(archive, { maxBytes: 1024 * 1024, maxEntries: 10, modTimes });
  assert.equal(files.get("Chart.yaml")?.toString("utf8"), "pre-epoch\n");
  assert.equal(files.get("templates/λ.yaml")?.toString("utf8"), "unicode path\n");
  assert.equal(files.get("templates/λ-pre-epoch.yaml")?.toString("utf8"), "combined PAX records\n");
  assert.equal(files.get(longPath.slice("sample/".length))?.toString("utf8"), "long path\n");
  assert.equal(modTimes.get("values.yaml")?.toISOString(), "2024-01-01T00:00:00.000Z");
  assert.equal(modTimes.get("templates/example.yaml")?.toISOString(), "2024-01-01T00:00:01.000Z");
  assert.equal(modTimes.get("Chart.yaml")?.getTime(), -1000);
  assert.equal(modTimes.get("templates/λ-pre-epoch.yaml")?.getTime(), -1000);
});

test("package CLI accepts multiple charts and metadata flags", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-cli-"));
  const first = path.join(directory, "first");
  const second = path.join(directory, "second");
  const destination = path.join(directory, "archives");
  try {
    await mkdir(first);
    await mkdir(second);
    await writeFile(path.join(first, "Chart.yaml"), "apiVersion: v2\nname: first\nversion: 1.0.0\n");
    await writeFile(path.join(second, "Chart.yaml"), "apiVersion: v2\nname: second\nversion: 1.0.0\n");
    const result = spawnSync(process.execPath, [cliPath, "package", first, second, "--version=2.0.0", "--app-version", "next", "-d", destination], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, `Successfully packaged chart and saved it to: ${path.join(destination, "first-2.0.0.tgz")}\nSuccessfully packaged chart and saved it to: ${path.join(destination, "second-2.0.0.tgz")}\n`);
    assert.equal((await loadChart(path.join(destination, "first-2.0.0.tgz"))).metadata.appVersion, "next");
    assert.equal((await loadChart(path.join(destination, "second-2.0.0.tgz"))).metadata.version, "2.0.0");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package CLI creates byte-identical nested archives with SOURCE_DATE_EPOCH", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-reproducible-"));
  const chartPath = path.join(directory, "sample");
  const archives: Buffer[] = [];
  try {
    await mkdir(path.join(chartPath, "templates"), { recursive: true });
    await mkdir(path.join(chartPath, "charts", "child", "templates"), { recursive: true });
    await mkdir(path.join(chartPath, "charts", "sibling"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndependencies:\n  - name: child\n    version: 2.0.0\n    repository: file://charts/child\n  - name: sibling\n    version: 1.0.0\n    repository: file://charts/sibling\n");
    await writeFile(path.join(chartPath, "Chart.lock"), "dependencies:\n  - name: child\n    version: 2.0.0\n    repository: file://charts/child\n  - name: sibling\n    version: 1.0.0\n    repository: file://charts/sibling\ndigest: sha256:abc\ngenerated: \"2024-03-04T05:06:07Z\"\n");
    await writeFile(path.join(chartPath, "values.yaml"), "replicas: 2\n");
    await writeFile(path.join(chartPath, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\n");
    await writeFile(path.join(chartPath, "charts", "child", "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 2.0.0\n");
    await writeFile(path.join(chartPath, "charts", "child", "values.yaml"), "enabled: true\n");
    await writeFile(path.join(chartPath, "charts", "child", "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child\n");
    await writeFile(path.join(chartPath, "charts", "sibling", "Chart.yaml"), "apiVersion: v2\nname: sibling\nversion: 1.0.0\n");

    for (const outputName of ["first", "second"]) {
      const destination = path.join(directory, outputName);
      const result = spawnSync(process.execPath, [cliPath, "package", chartPath, "--destination", destination], {
        encoding: "utf8",
        env: { ...process.env, SOURCE_DATE_EPOCH: "1700000000" },
      });
      assert.equal(result.status, 0, result.stderr);
      archives.push(await readFile(path.join(destination, "sample-1.2.3.tgz")));
    }

    assert.deepEqual(archives[0], archives[1]);
    const archive = archives[0];
    assert.ok(archive);
    const entries = await readChartArchive(archive, { maxBytes: 1024 * 1024, maxEntries: 50 });
    const dependencyNames = [...entries.keys()]
      .filter((name) => name.startsWith("charts/") && name.endsWith("/Chart.yaml"))
      .map((name) => name.split("/")[1]);
    assert.deepEqual(dependencyNames, ["child", "sibling"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package matches Helm v4.3.3 archive bytes for a reproducible chart", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-helm-golden-"));
  const chartPath = path.join(directory, "sample");
  try {
    await mkdir(chartPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\n");
    await writeFile(path.join(chartPath, "values.yaml"), "replicas: 2\n");

    const archivePath = await packageChart(chartPath, {
      destination: path.join(directory, "archives"),
      sourceDateEpoch: new Date(1_700_000_000_000),
    });
    const digest = createHash("sha256").update(await readFile(archivePath)).digest("hex");
    assert.equal(digest, "2a6ddfd897a04442b496413ef0c16e097233015aa4bcc48e95de62a3dbab24a5");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package matches Helm metadata formatting for long and quoted strings", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-metadata-"));
  const chartPath = path.join(directory, "chart");
  const long = "A long value containing words of varying length which should be wrapped according to the current width and indentation of the YAML emitter to verify behavior.";
  try {
    await mkdir(chartPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), JSON.stringify({
      apiVersion: "v2", name: "chart", version: "1.0.0", description: long,
      annotations: {
        nested: long, multi: `${long}\nsecond line\n`,
        emoji: '- "chore(release): 🚀 publish traefik 40.0.0 and crds 1.18.0"\n',
        quote: "a: b", special: "# tag", yes: "yes", empty: "", tabs: "hello\tworld",
      },
      keywords: [long], maintainers: [{ name: "user", email: long, url: long }],
    }));
    const archivePath = await packageChart(chartPath, {
      destination: path.join(directory, "archives"), sourceDateEpoch: new Date(1_700_000_000_000),
    });
    const digest = createHash("sha256").update(await readFile(archivePath)).digest("hex");
    assert.equal(digest, "6bb1e73aa36fb08d78c0d55f218f2715067163c27a988e1ba2b22eec2402bda7");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package matches Helm v4.3.3 bytes for nested charts and extended paths", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-helm-rich-golden-"));
  const chartPath = path.join(directory, "sample");
  const sourceDateEpoch = new Date(1_700_000_000_000);
  try {
    await mkdir(path.join(chartPath, "templates"), { recursive: true });
    await mkdir(path.join(chartPath, "files"), { recursive: true });
    await mkdir(path.join(chartPath, "charts", "child", "templates"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.2.3\ndescription: Parity fixture\ndependencies:\n  - name: child\n    version: 2.0.0\n    repository: file://charts/child\n");
    await writeFile(path.join(chartPath, "Chart.lock"), "dependencies:\n  - name: child\n    version: 2.0.0\n    repository: file://charts/child\ndigest: sha256:0123456789abcdef\ngenerated: \"2023-11-14T22:13:20Z\"\n");
    await writeFile(path.join(chartPath, "values.yaml"), "replicas: 2\nfeature:\n  enabled: true\n");
    await writeFile(path.join(chartPath, "values.schema.json"), "{\"type\":\"object\",\"properties\":{\"replicas\":{\"type\":\"integer\"}}}\n");
    await writeFile(path.join(chartPath, "templates", "config.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: sample\ndata:\n  value: {{ .Values.replicas | quote }}\n");
    await writeFile(path.join(chartPath, "files", `${"x".repeat(106)}.txt`), "long-path payload\n");
    await writeFile(path.join(chartPath, "files", "café.txt"), "unicode path payload\n");
    const payload = Buffer.alloc(2 * 1024 * 1024);
    for (let index = 0; index < payload.length; index += 1) payload[index] = (index * 31 + (index >>> 8) * 17) & 0xff;
    await writeFile(path.join(chartPath, "files", "payload.bin"), payload);
    await writeFile(path.join(chartPath, "charts", "child", "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 2.0.0\n");
    await writeFile(path.join(chartPath, "charts", "child", "values.yaml"), "enabled: true\n");
    await writeFile(path.join(chartPath, "charts", "child", "templates", "child.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child\n");

    const archivePath = await packageChart(chartPath, {
      destination: path.join(directory, "archives"),
      sourceDateEpoch,
    });
    const digest = createHash("sha256").update(await readFile(archivePath)).digest("hex");
    assert.equal(digest, "e19baa619c034accc2736cb36924e803014524ec82938471e23d9b87ad366dc9");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package streams multi-megabyte chart files into a readable archive", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-streaming-"));
  const chartPath = path.join(directory, "sample");
  const payload = randomBytes(3 * 1024 * 1024);
  try {
    await mkdir(path.join(chartPath, "files"), { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await writeFile(path.join(chartPath, "files", "payload.bin"), payload);
    const archivePath = await packageChart(chartPath, { destination: path.join(directory, "archives") });
    const files = await readChartArchive(archivePath, { maxBytes: 5 * 1024 * 1024, maxEntries: 10 });
    assert.deepEqual(files.get("files/payload.bin"), payload);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package supports concurrent chart packaging", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-concurrent-"));
  const destination = path.join(directory, "archives");
  const chartNames = ["alpha", "beta"];
  try {
    for (const name of chartNames) {
      const chartPath = path.join(directory, name);
      await mkdir(chartPath);
      await writeFile(path.join(chartPath, "Chart.yaml"), `apiVersion: v2\nname: ${name}\nversion: 1.0.0\n`);
    }

    const archivePaths = await Promise.all(chartNames.map((name) => packageChart(path.join(directory, name), { destination })));
    const charts = await Promise.all(archivePaths.map((archivePath) => loadChart(archivePath)));
    assert.deepEqual(charts.map((chart) => chart.metadata.name).sort(), chartNames);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package follows output symlinks and preserves the symlink", { skip: process.platform === "win32" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-symlink-"));
  const chartPath = path.join(directory, "sample");
  const destination = path.join(directory, "archives");
  const archivePath = path.join(destination, "sample-1.0.0.tgz");
  const targetPath = path.join(directory, "published.tgz");
  try {
    await mkdir(chartPath);
    await mkdir(destination);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await writeFile(targetPath, "previous archive");
    await symlink(targetPath, archivePath);

    assert.equal(await packageChart(chartPath, { destination }), archivePath);
    assert.equal((await lstat(archivePath)).isSymbolicLink(), true);
    assert.equal((await loadChart(targetPath)).metadata.name, "sample");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package output permissions follow the process umask like Helm", { skip: process.platform === "win32" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-umask-"));
  const chartPath = path.join(directory, "sample");
  const destination = path.join(directory, "archives");
  const originalUmask = process.umask(0o002);
  try {
    await mkdir(chartPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    const archivePath = await packageChart(chartPath, { destination });
    assert.equal((await stat(archivePath)).mode & 0o777, 0o664);
  } finally {
    process.umask(originalUmask);
    await rm(directory, { recursive: true, force: true });
  }
});

test("package removes a failed output symlink like Helm", { skip: process.platform !== "linux" }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-symlink-error-"));
  const chartPath = path.join(directory, "sample");
  const destination = path.join(directory, "archives");
  const archivePath = path.join(destination, "sample-1.0.0.tgz");
  try {
    await mkdir(chartPath);
    await mkdir(destination);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    await symlink("/dev/full", archivePath);

    await assert.rejects(packageChart(chartPath, { destination }));
    await assert.rejects(lstat(archivePath), (error) => error instanceof Error && "code" in error && error.code === "ENOENT");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package releases the gzip writer after the archive output cannot be opened", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-output-error-"));
  const chartPath = path.join(directory, "sample");
  const destination = path.join(directory, "archives");
  const archivePath = path.join(destination, "sample-1.0.0.tgz");
  try {
    await mkdir(chartPath);
    await mkdir(archivePath, { recursive: true });
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");

    await assert.rejects(packageChart(chartPath, { destination }));
    await rm(archivePath, { recursive: true, force: true });
    const recoveredArchive = await packageChart(chartPath, { destination });
    assert.equal((await loadChart(recoveredArchive)).metadata.name, "sample");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package CLI signs archives with an encrypted key and passphrase file", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-sign-"));
  const chartPath = path.join(directory, "sample");
  const destination = path.join(directory, "archives");
  const privateKeyPath = path.join(directory, "private.asc");
  const publicKeyPath = path.join(directory, "public.asc");
  const passphrasePath = path.join(directory, "passphrase.txt");
  try {
    await mkdir(chartPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\n");
    const keys = await openpgp.generateKey({
      type: "rsa",
      rsaBits: 2048,
      userIDs: [{ name: "Package Signing Test" }],
      passphrase: "secret-passphrase",
    });
    await writeFile(privateKeyPath, keys.privateKey);
    await writeFile(publicKeyPath, keys.publicKey);
    await writeFile(passphrasePath, "secret-passphrase\r\n");

    const result = spawnSync(process.execPath, [
      cliPath,
      "package",
      chartPath,
      "--destination",
      destination,
      "--sign",
      "--key",
      "Package Signing Test",
      "--keyring",
      privateKeyPath,
      "--passphrase-file",
      passphrasePath,
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const archivePath = path.join(destination, "sample-1.0.0.tgz");
    assert.equal((await readFile(archivePath + ".prov", "utf8")).includes("BEGIN PGP SIGNED MESSAGE"), true);
    const verification = await verifyChart(archivePath, { keyringPath: publicKeyPath });
    assert.equal(verification.signedBy[0], "Package Signing Test");

    const stdinDestination = path.join(directory, "stdin-archives");
    const stdinResult = spawnSync(process.execPath, [
      cliPath,
      "package",
      chartPath,
      "--destination",
      stdinDestination,
      "--sign",
      "--key",
      "Package Signing Test",
      "--keyring",
      privateKeyPath,
      "--passphrase-file=-",
    ], { encoding: "utf8", input: "secret-passphrase\n" });
    assert.equal(stdinResult.status, 0, stdinResult.stderr);
    const stdinArchivePath = path.join(stdinDestination, "sample-1.0.0.tgz");
    assert.equal((await verifyChart(stdinArchivePath, { keyringPath: publicKeyPath })).signedBy[0], "Package Signing Test");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package CLI updates dependencies before packaging", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-dependencies-"));
  const chartPath = path.join(directory, "parent");
  const dependencyPath = path.join(directory, "dependency");
  const destination = path.join(directory, "archives");
  try {
    await mkdir(chartPath);
    await mkdir(dependencyPath);
    await writeFile(path.join(chartPath, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: ^1.0.0\n    repository: file://../dependency\n");
    await writeFile(path.join(dependencyPath, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.2.3\n");

    const result = spawnSync(process.execPath, [cliPath, "package", chartPath, "--dependency-update", "-d", destination], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const archive = await loadChart(path.join(destination, "parent-1.0.0.tgz"));
    assert.equal(archive.dependencies[0]?.metadata.name, "child");
    assert.equal((await readFile(path.join(chartPath, "Chart.lock"), "utf8")).includes("child"), true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package help lists signing and dependency flags", () => {
  const result = spawnSync(process.execPath, [cliPath, "package", "--help"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  for (const flag of ["--sign", "--key", "--keyring", "--passphrase-file", "--dependency-update", "--username", "--plain-http"]) {
    assert.match(result.stdout, new RegExp(flag, "u"));
  }
  assert.match(result.stdout, /Global Flags/u);
});

test("package preserves timestamps from an archived dependency", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-archive-dep-"));
  const childPath = path.join(directory, "child");
  const parentPath = path.join(directory, "parent");
  const expectedTime = new Date("2020-02-03T04:05:06.000Z");
  try {
    await mkdir(path.join(childPath, "templates"), { recursive: true });
    await writeFile(path.join(childPath, "Chart.yaml"), "apiVersion: v2\nname: child\nversion: 1.0.0\n");
    await writeFile(path.join(childPath, "templates", "child.yaml"), "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: child\n");
    const childArchive = await packageChart(childPath, {
      destination: path.join(directory, "child-archives"),
      sourceDateEpoch: expectedTime,
    });
    await mkdir(path.join(parentPath, "charts"), { recursive: true });
    await writeFile(path.join(parentPath, "Chart.yaml"), "apiVersion: v2\nname: parent\nversion: 1.0.0\ndependencies:\n  - name: child\n    version: 1.0.0\n    repository: file://../child\n");
    await writeFile(path.join(parentPath, "charts", path.basename(childArchive)), await readFile(childArchive));

    const parentArchive = await packageChart(parentPath, { destination: path.join(directory, "parent-archives") });
    const modTimes = new Map<string, Date>();
    await readChartArchive(parentArchive, { maxBytes: 300 * 1024 * 1024, maxEntries: 50_000, modTimes });
    assert.equal(modTimes.get("charts/child/templates/child.yaml")?.toISOString(), expectedTime.toISOString());
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("package reports missing dependencies, invalid versions, and missing paths", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-package-errors-"));
  try {
    const missingDependency = path.join(directory, "missing-dependency");
    await mkdir(missingDependency);
    await writeFile(path.join(missingDependency, "Chart.yaml"), "apiVersion: v2\nname: sample\nversion: 1.0.0\ndependencies:\n  - name: absent\n    version: 1.0.0\n    repository: https://charts.example.test\n");
    await assert.rejects(packageChart(missingDependency), /found in Chart\.yaml, but missing in charts\/ directory: absent/u);
    await assert.rejects(packageChart(missingDependency, { version: "invalid" }), { message: "invalid semantic version" });

    const versionOverride = path.join(directory, "version-override");
    const versionOutput = path.join(directory, "version-output");
    await mkdir(versionOverride);
    await writeFile(path.join(versionOverride, "Chart.yaml"), "apiVersion: v2\nname: override\nversion: 1.0.0\n");
    const versionArchive = await packageChart(versionOverride, { destination: versionOutput, version: "1.2" });
    assert.equal(path.basename(versionArchive), "override-1.2.tgz");
    assert.equal((await loadChart(versionArchive)).metadata.version, "1.2");

    const noArguments = spawnSync(process.execPath, [cliPath, "package"], { encoding: "utf8" });
    assert.equal(noArguments.status, 1);
    assert.equal(noArguments.stderr, "Error: need at least one argument, the path to the chart\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

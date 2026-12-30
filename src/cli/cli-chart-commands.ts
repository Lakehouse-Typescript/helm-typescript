import { writeFile } from "node:fs/promises";
import path from "node:path";
import { locateChart } from "../charts/chart-locator.js";
import { goChartMetadata } from "../charts/chart-metadata.js";
import { loadChart, type HelmChart } from "../charts/chart.js";
import { commandOutput, logWarning, printOutput, printWarning, type CommandInput, type CommandRunners } from "./cli-context.js";
import { promptForPassword, readPassphraseFile } from "./cli-input.js";
import { readInputValues } from "./cli-values.js";
import { createChart } from "../charts/create.js";
import { formatChartDependencyList, listChartDependencies } from "../charts/dependencies.js";
import { buildChartDependencies, updateChartDependencies } from "../charts/dependency-management.js";
import { errorMessage, getFileStatus, readFile } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { parseKubeVersion } from "../kubernetes/kube-version.js";
import { renderJsonPathTemplateBytes } from "../schema/jsonpath.js";
import { defaultKeyringPath } from "../verification/keyring-path.js";
import { formatLintResult, formatLintSummary, lintCharts } from "../charts/lint.js";
import { packageChart, resolveSourceDateEpoch } from "../charts/package.js";
import { signProvenanceBytes, verifyChart } from "../verification/provenance.js";
import { pullChart } from "../repositories/pull.js";
import { checkTlsFiles } from "../network/tls-options.js";
import { stringifyYaml } from "../yaml.js";

type ShowCommand = "show all" | "show chart" | "show crds" | "show readme" | "show values";
type ChartCommand =
  | "create" | "dependency list" | "dependency update" | "dependency build" | "lint" | "package" | "pull" | "verify" | ShowCommand;

const defaultMaxColumnWidth = 80;

const ignoredCredentialsWarning = "--username/--password are ignored for chart dependencies. " +
  "In order to prevent credential disclosure to chart supplied registies. " +
  "Authenticate to specific registries with `helm registry login <host>`. " +
  "--pass-credentials-all overrides this behavior (use with caution; unsafe with untrusted charts).";
const passedCredentialsWarning = "--pass-credentials-all sends --username/--password credentials to every registry named by the chart's dependencies. " +
  "Only use --pass-credentials-all with trusted charts: a malicious chart may direct credentials to an attacker controlled registry. " +
  "Prefer authenticating to registries via configuration (`helm registry login <host>`, `helm repo add <name> <url>`).";

export const chartCommands: CommandRunners<ChartCommand> = {
  async create({ options: { starter, chartApiVersion = "v2" }, positionals: [chartPath = ""] }) {
    printOutput(`Creating ${chartPath}\n`);
    const apiVersion = chartApiVersion === "" ? "v2" : chartApiVersion;
    if (apiVersion !== "v2" && apiVersion !== "v3") {
      throw new Error(`unsupported chart API version: ${apiVersion} (supported: v2, v3)`);
    }
    await createChart(chartPath, {
      chartApiVersion: apiVersion,
      ...(starter ? { starter } : {}),
      onOverwrite: (filePath) => printOutput(`WARNING: File ${quoteGoString(filePath)} already exists. Overwriting.\n`),
    });
  },

  async "dependency list"({ options: { maxColumnWidth = defaultMaxColumnWidth }, positionals: [chartPath = "."] }) {
    printOutput(formatChartDependencyList(chartPath, await listChartDependencies(chartPath), { maxColumnWidth }));
  },
  "dependency update": (input) => runDependencyOperation(updateChartDependencies, input),
  "dependency build": (input) => runDependencyOperation(buildChartDependencies, input),

  async lint({ options, positionals }) {
    const { strict = false, skipSchemaValidation = false, withSubcharts = false, quiet = false, kubeVersion } = options;
    if (kubeVersion) assertKubeVersion(kubeVersion);
    const { findNamespace } = await import("./environment.js");
    const result = await lintCharts(positionals, {
      strict,
      skipSchemaValidation,
      withSubcharts,
      namespace: findNamespace(),
      values: await readInputValues(options),
      ...(kubeVersion ? { kubeVersion } : {}),
    });
    printOutput(formatLintResult(result, { quiet }));
    if (result.totalChartsFailed > 0) throw new Error(formatLintSummary(result));
  },

  package: runPackage,

  async pull({ options, positionals }) {
    for (const chartReference of positionals) await pullChart(chartReference, { ...options, ...commandOutput });
  },

  async "show all"(input) {
    printOutput(formatShowAll(await loadShownChart(input)));
  },
  async "show chart"(input) {
    printOutput(formatChartMetadata(await loadShownChart(input)));
  },
  async "show crds"(input) {
    printOutput(formatChartCrds(await loadShownChart(input)));
  },
  async "show readme"(input) {
    const readme = findChartReadme(await loadShownChart(input));
    if (readme) printOutput(`${readme.data.toString("utf8")}\n`);
  },
  async "show values"(input) {
    const chart = await loadShownChart(input);
    const values = chart.raw.get("values.yaml");
    if (values === undefined) return;
    if (input.options.jsonPath) printOutput(renderJsonPathTemplateBytes(input.options.jsonPath, chart.values));
    else printOutput(Buffer.concat([values, Buffer.from("\n")]));
  },

  async verify({ options: { keyringPath = defaultKeyringPath() }, positionals: [chartPath = ""] }) {
    const { signedBy, fingerprint, fileHash } = await verifyChart(chartPath, { keyringPath });
    for (const identity of signedBy) printOutput(`Signed by: ${identity}\n`);
    printOutput(`Using Key With Fingerprint: ${fingerprint}\nChart Hash Verified: ${fileHash}\n`);
  },
};

export function assertKubeVersion(kubeVersion: string): void {
  try {
    parseKubeVersion(kubeVersion);
  } catch (error) {
    throw new Error(`invalid kube version '${kubeVersion}': ${errorMessage(error)}`, { cause: error });
  }
}

async function runDependencyOperation(
  operation: typeof buildChartDependencies,
  { options, positionals: [chartPath = "."], context }: CommandInput<"dependency build" | "dependency update">,
): Promise<void> {
  warnAboutDependencyCredentials(options);
  await operation(chartPath, { ...options, ...commandOutput, debug: context.debug });
}

function warnAboutDependencyCredentials(options: {
  readonly username?: string;
  readonly password?: string;
  readonly passCredentialsAll?: boolean;
}): void {
  if (!options.username && !options.password) return;
  logWarning(options.passCredentialsAll ? passedCredentialsWarning : ignoredCredentialsWarning);
}

async function runPackage({ options, positionals }: CommandInput<"package">): Promise<void> {
  if (positionals.length === 0) throw new Error("need at least one argument, the path to the chart");
  const sourceDateEpoch = resolveSourceDateEpoch();
  const packageOptions = { ...options, ...(sourceDateEpoch === undefined ? {} : { sourceDateEpoch }) };
  const { sign = false, key = "", keyringPath = defaultKeyringPath(), dependencyUpdate = false } = options;
  if (sign && key === "") throw new Error("--key is required for signing a package");
  if (sign && keyringPath === "") throw new Error("--keyring is required for signing a package");
  if (dependencyUpdate) warnAboutDependencyCredentials(options);
  // Helm reads these files even when it does not need them.
  await checkTlsFiles(options);

  const getPassphrase = createPassphraseReader(options.passphraseFile);
  for (const chartPath of positionals) {
    await getFileStatus(chartPath);
    if (dependencyUpdate) await updateChartDependencies(chartPath, { ...packageOptions, onWarning: printWarning });
    const archivePath = await packageChart(chartPath, packageOptions);
    if (sign) {
      const chart = await loadChart(archivePath);
      const metadata = chart.raw.get("Chart.yaml")?.toString("utf8") ?? "";
      const provenance = await signProvenanceBytes(await readFile(archivePath), path.basename(archivePath), metadata, {
        keyringPath,
        key,
        passphraseFetcher: getPassphrase,
      });
      await writeFile(`${archivePath}.prov`, provenance, { mode: 0o644 });
    }
    printOutput(`Successfully packaged chart and saved it to: ${archivePath}\n`);
  }
}

/** Asks for the passphrase of a key at most once. */
function createPassphraseReader(passphraseFile = ""): (keyName: string) => Promise<string> {
  let passphrase: Promise<string> | undefined;
  const readFirstLine = async (): Promise<string> =>
    ((await readPassphraseFile(passphraseFile)).split("\n", 1)[0] ?? "").replace(/\r$/u, "");
  return (keyName) => passphrase ??= passphraseFile === ""
    ? promptForPassword(`Password for key ${quoteGoString(keyName)} >  `)
    : readFirstLine();
}

async function loadShownChart({ options, positionals: [chartPath = ""] }: CommandInput<ShowCommand>): Promise<HelmChart> {
  // The output of the command must only hold the chart, so progress messages go to standard error.
  const location = await locateChart({ ...options, chartPath, onMessage: printWarning, onWarning: printWarning });
  return loadChart(location, { anyApiVersion: true });
}

function formatChartMetadata(chart: HelmChart): string {
  return `${stringifyYaml(goChartMetadata(chart.metadata))}\n`;
}

function findChartReadme(chart: HelmChart): { readonly data: Buffer } | undefined {
  return chart.files.find((file) => ["readme.md", "readme.txt", "readme"].includes(file.name.toLowerCase()));
}

function formatChartCrds(chart: HelmChart): string {
  const crds = chart.files.filter(({ name }) => name.startsWith("crds/") && /\.(?:yaml|yml|json)$/iu.test(name));
  const output = crds.map(({ data }) => {
    const text = data.toString("utf8");
    return `${text.startsWith("---") ? "" : "---\n"}${text}\n`;
  });
  return [...output, ...chart.dependencies.map(formatChartCrds)].join("");
}

function formatShowAll(chart: HelmChart): string {
  const values = chart.raw.get("values.yaml");
  const readme = findChartReadme(chart);
  return [
    formatChartMetadata(chart),
    ...(values ? [`---\n${values.toString("utf8")}\n`] : []),
    ...(readme ? [`---\n${readme.data.toString("utf8")}\n`] : []),
    formatChartCrds(chart),
  ].join("");
}

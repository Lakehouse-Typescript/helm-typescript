import path from "node:path";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { isMissingChartMetadataError, loadChart, type HelmChart } from "./chart.js";
import { HELM_CREATE_SCAFFOLDS } from "./create-scaffold.js";
import { helmDataHome } from "./helm-paths.js";
import { createChartArchive } from "./package.js";

export interface CreateChartOptions {
  readonly chartApiVersion?: "v2" | "v3";
  readonly starter?: string;
  readonly onOverwrite?: (absolutePath: string) => void;
}

export async function createChart(chartPath: string, options: CreateChartOptions = {}): Promise<string> {
  const chartName = path.basename(chartPath);
  validateChartName(chartName);
  const chartDirectory = path.resolve(chartPath);
  const parentDirectory = path.dirname(chartDirectory);
  const apiVersion = options.chartApiVersion ?? "v2";
  const isStarter = options.starter !== undefined && options.starter !== "";

  if (apiVersion === "v3" && !process.env.HELM_EXPERIMENTAL_CHART_V3) {
    throw new Error("this feature has been marked as experimental and is not enabled by default. Please set HELM_EXPERIMENTAL_CHART_V3=1 in your environment to use this feature");
  }

  if (!isStarter) {
    let parentStats;
    try {
      parentStats = await stat(parentDirectory);
    } catch (error) {
      if (isMissingFile(error)) throw new Error(`stat ${parentDirectory}: no such file or directory`, { cause: error });
      throw error;
    }
    if (!parentStats.isDirectory()) throw new Error(`no such directory ${parentDirectory}`);
  }
  try {
    const chartStats = await stat(chartDirectory);
    if (!chartStats.isDirectory()) throw new Error(`file ${chartDirectory} already exists and is not a directory`);
  } catch (error) {
    if (!isMissingFile(error)) throw error;
  }

  const outputFiles = isStarter
    ? await readStarterFiles(resolveStarterPath(options.starter), chartName, apiVersion)
    : new Map([...HELM_CREATE_SCAFFOLDS[apiVersion]].map(([fileName, content]) => [fileName, replaceChartPlaceholder(Buffer.from(content), chartName)]));

  const defaultFileOrder = [
    "Chart.yaml",
    "values.yaml",
    ".helmignore",
    "templates/ingress.yaml",
    "templates/httproute.yaml",
    "templates/deployment.yaml",
    "templates/service.yaml",
    "templates/serviceaccount.yaml",
    "templates/hpa.yaml",
    "templates/NOTES.txt",
    "templates/_helpers.tpl",
    "templates/tests/test-connection.yaml",
  ];
  const fileEntries = isStarter
    ? [...outputFiles]
    : defaultFileOrder.flatMap((fileName) => {
      const content = outputFiles.get(fileName);
      return content === undefined ? [] : [[fileName, content] as const];
    });

  await mkdir(chartDirectory, { recursive: true, mode: 0o755 });
  for (const [fileName, content] of fileEntries) {
    const absolutePath = path.join(chartDirectory, ...fileName.split("/"));
    await mkdir(path.dirname(absolutePath), { recursive: true, mode: 0o755 });
    try {
      await stat(absolutePath);
      if (!isStarter) options.onOverwrite?.(absolutePath);
    } catch (error) {
      if (!isMissingFile(error)) throw error;
    }
    await writeFile(absolutePath, content, { mode: 0o644 });
  }

  if (!isStarter) await mkdir(path.join(chartDirectory, "charts"), { recursive: true, mode: 0o755 });
  return chartDirectory;
}

function validateChartName(chartName: string): void {
  if (chartName.length === 0 || chartName.length > 250) throw new Error("chart name must be between 1 and 250 characters");
  if (!/^[a-zA-Z0-9._-]+$/u.test(chartName)) throw new Error('chart name must match the regular expression "^[a-zA-Z0-9._-]+$"');
}

async function readStarterFiles(starterPath: string, chartName: string, apiVersion: "v2" | "v3"): Promise<Map<string, Buffer>> {
  let chart: HelmChart;
  try {
    chart = await loadChart(starterPath);
  } catch (error) {
    const detail = isMissingFile(error)
      ? `stat ${starterPath}: no such file or directory`
      : isMissingChartMetadataError(error)
        ? "Chart.yaml file is missing"
        : error instanceof Error ? error.message : String(error);
    throw new Error(`could not load ${starterPath}: ${detail}`, { cause: error });
  }

  const outputFiles = new Map<string, Buffer>([
    ["Chart.yaml", Buffer.from(formatCreatedChartMetadata(chartName, apiVersion))],
  ]);
  const values = chart.raw.get("values.yaml");
  if (values !== undefined) outputFiles.set("values.yaml", replaceChartPlaceholder(values, chartName));
  const schema = chart.raw.get("values.schema.json");
  if (schema !== undefined) outputFiles.set("values.schema.json", schema);

  for (const template of chart.templates) {
    outputFiles.set(template.name, replaceChartPlaceholder(template.data, chartName));
  }
  for (const file of chart.files) {
    if (file.name === "Chart.lock" || file.name === "values.schema.json") continue;
    outputFiles.set(file.name, file.data);
  }
  for (const dependency of chart.dependencies) {
    const fileName = `${dependency.metadata.name}-${dependency.metadata.version}.tgz`;
    outputFiles.set(path.posix.join("charts", fileName), createChartArchive(dependency));
  }

  return outputFiles;
}

function resolveStarterPath(starter: string): string {
  if (path.isAbsolute(starter)) return starter;
  return path.join(helmDataHome(), "starters", starter);
}

function formatCreatedChartMetadata(chartName: string, apiVersion: "v2" | "v3"): string {
  return `apiVersion: ${apiVersion}\nappVersion: 0.1.0\ndescription: A Helm chart for Kubernetes\nname: ${chartName}\ntype: application\nversion: 0.1.0\n`;
}

function replaceChartPlaceholder(content: Buffer, chartName: string): Buffer {
  const placeholder = Buffer.from("<CHARTNAME>");
  const replacement = Buffer.from(chartName);
  const chunks: Buffer[] = [];
  let offset = 0;
  while (true) {
    const index = content.indexOf(placeholder, offset);
    if (index < 0) {
      chunks.push(content.subarray(offset));
      return Buffer.concat(chunks);
    }
    chunks.push(content.subarray(offset, index), replacement);
    offset = index + placeholder.length;
  }
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

import { errorMessage } from "../compat/go-errors.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { readChartArchive, type ArchiveLimits } from "./archive.js";
import { MAX_CHART_BYTES, MAX_CHART_FILES, metadataType } from "./chart.js";
import { decodeHelmYaml } from "../compat/encoding/go-decode.js";
import { quoteGoString } from "../compat/go-quote.js";

/**
 * Unpacks a chart archive into a directory named after the chart, and returns that directory. Only
 * plain files are written, and only inside it.
 */
export async function expandChartArchive(
  source: string | Buffer,
  destination: string,
  limits: ArchiveLimits = { maxBytes: MAX_CHART_BYTES, maxEntries: MAX_CHART_FILES },
): Promise<string> {
  const files = await readChartArchive(source, limits);
  const directory = path.join(destination, chartName(files.get("Chart.yaml")));
  for (const [name, data] of files) {
    const filePath = path.join(directory, ...name.split("/"));
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, data, { mode: 0o644 });
  }
  return directory;
}

function chartName(chartYaml: Buffer | undefined): string {
  let name = "";
  if (chartYaml !== undefined) {
    try {
      const metadata = decodeHelmYaml(chartYaml.toString("utf8"), metadataType) as { readonly name?: string } | undefined;
      name = metadata?.name ?? "";
    } catch (error) {
      throw new Error(`cannot load Chart.yaml: ${errorMessage(error)}`, { cause: error });
    }
  }
  if (name === "") throw new Error("chart name not specified");
  if (name === "." || name === "..") throw new Error(`chart name ${quoteGoString(name)} is not allowed`);
  if (name.includes("/") || path.basename(name) !== name) throw new Error(`chart name ${quoteGoString(name)} must not contain path separators`);
  return name;
}

import { bytesToGoString } from "../compat/go-string.js";
import { readStandardInput } from "./cli-input.js";
import { canFetchScheme, fetchContent } from "../repositories/getter.js";
import { errorMessage, readFile, withErrorPrefix } from "../compat/go-errors.js";
import { parseGoUrl } from "../compat/encoding/go-url.js";
import { parseStrvalsInto, type StrvalsMode } from "../charts/strvals.js";
import { mergeUserValues } from "../charts/values.js";
import { parseHelmValues, type Values } from "../yaml.js";

export interface ValueOptions {
  readonly valueFiles?: readonly string[];
  readonly setValues?: readonly string[];
  readonly setStringValues?: readonly string[];
  readonly setFileValues?: readonly string[];
  readonly setJsonValues?: readonly string[];
  readonly setLiteralValues?: readonly string[];
}

/** Combines the values of --values and the --set flags. Later kinds win over earlier ones. */
export async function readInputValues(options: ValueOptions): Promise<Values> {
  let values: Values = {};
  for (const filePath of options.valueFiles ?? []) {
    const source = await readValuesSource(filePath);
    values = mergeUserValues(values, await withErrorPrefix(`failed to parse ${filePath}`, () => parseHelmValues(source)));
  }

  const assignments: readonly (readonly [StrvalsMode, string, readonly string[] | undefined])[] = [
    ["json", "--set-json", options.setJsonValues],
    ["typed", "--set", options.setValues],
    ["string", "--set-string", options.setStringValues],
    ["file", "--set-file", options.setFileValues],
    ["literal", "--set-literal", options.setLiteralValues],
  ];
  for (const [mode, flagName, sources = []] of assignments) {
    for (const source of sources) {
      try {
        await parseStrvalsInto(values, source, mode, readValuesSource);
      } catch (error) {
        if (mode !== "json") throw new Error(`failed parsing ${flagName} data: ${errorMessage(error)}`, { cause: error });
        const isObject = source.trim().startsWith("{");
        throw new Error(`failed parsing --set-json data${isObject ? " JSON:" : ""} ${source}`, { cause: error });
      }
    }
  }
  return values;
}

/** Reads a file, a URL, or standard input for "-". */
async function readValuesSource(filePath: string): Promise<string> {
  if (filePath.trim() === "-") return bytesToGoString(await readStandardInput());
  const { scheme } = parseGoUrl(filePath);
  const content = scheme !== "" && await canFetchScheme(scheme) ? await fetchContent(filePath, { url: filePath }) : await readFile(filePath);
  return bytesToGoString(content);
}

import { load, Schema, timestampTag, YAML11_SCHEMA } from "js-yaml";
import { parseYamlDocument } from "./yaml.js";

const repositorySchema = new Schema(YAML11_SCHEMA.tags.filter((tag) => tag !== timestampTag));

export function parseRepositoryYaml(source: string, sourceName: string): unknown {
  // Keep aliases, tags and ambiguous scalars on the shared Helm YAML path.
  const needsSharedParser = /(?:^|[\s[{,])(?:[&*!][^\s,}\]]|<<\s*:|[-+]?\d[\d_]*:\d)/mu.test(source) ||
    /(?:^|[\s[{,])[-+]?(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?\d+(?=$|[\s\]}#,])/mu.test(source) ||
    /(?:^|[\s[{,])[-+]?0[0-9_]*[89][0-9_]*(?=$|[\s\]}#,])/mu.test(source) ||
    /(?:^|\n)\s*[%?]|__proto__/u.test(source);
  if (!needsSharedParser) {
    try {
      return load(source.replace(/^\uFEFF/u, ""), {
        filename: sourceName, schema: repositorySchema, json: true, maxAliases: 0, maxTotalMergeKeys: 0,
      });
    } catch {
      // Preserve the shared parser's error messages and handling of unusual YAML.
    }
  }
  return parseYamlDocument(source, sourceName);
}

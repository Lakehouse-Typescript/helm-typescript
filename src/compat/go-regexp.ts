import { createRequire } from "node:module";
import { errorMessage } from "./go-errors.js";

export type GoRegexp = ReturnType<typeof import("re2js").RE2JS.compile>;

const require = createRequire(import.meta.url);
const cacheLimit = 200;
const patterns = new Map<string, GoRegexp>();

/** Compiles a regular expression with the syntax and the error messages of Go. */
export function compileGoRegexp(source: string): GoRegexp {
  let pattern = patterns.get(source);
  if (!pattern) {
    const { RE2JS } = require("re2js") as typeof import("re2js");
    try {
      pattern = RE2JS.compile(source);
    } catch (error) {
      const message = errorMessage(error);
      // Go always shows the part that is wrong, even if it is empty.
      throw new Error(message.endsWith("`") ? message : `${message}: \`\``, { cause: error });
    }
    if (patterns.size >= cacheLimit) patterns.clear();
    patterns.set(source, pattern);
  }
  return pattern;
}

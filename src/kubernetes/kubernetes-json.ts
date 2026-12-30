import { parseGoJson } from "../compat/encoding/go-json.js";

/** Reads JSON. Whole numbers that are too large for a JavaScript number become a bigint. */
export function parseKubernetesJson(source: string): unknown {
  const parse = JSON.parse as (source: string, reviver: (key: string, value: unknown, context: { source?: string }) => unknown) => unknown;
  try {
    return parse(source, (_key, value, context) => {
      if (typeof value === "number" && !Number.isSafeInteger(value) && context.source && /^-?\d+$/u.test(context.source)) {
        return BigInt(context.source);
      }
      return value;
    });
  } catch {
    // Describes the problem in Go's words.
    return parseGoJson(source);
  }
}

export function kubernetesValidationValue(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(kubernetesValidationValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, kubernetesValidationValue(item)]));
}

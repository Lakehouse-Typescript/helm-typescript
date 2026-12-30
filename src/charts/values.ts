import type { Values } from "../yaml.js";

export { mergeChartValues } from "./chart-values.js";

export function mergeUserValues(previous: Values, overrides: Values): Values {
  const result = structuredClone(previous);
  for (const [key, value] of Object.entries(overrides)) {
    const existing = Object.hasOwn(result, key) ? result[key] : undefined;
    setOwnValue(result, key, isValues(existing) && isValues(value) ? mergeUserValues(existing, value) : structuredClone(value));
  }
  return result;
}

function setOwnValue(target: Values, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function isValues(value: unknown): value is Values {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Number);
}

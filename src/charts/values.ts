import type { Values } from "../yaml.js";

export function mergeChartValues(defaults: Values, overrides: Values = {}): Values {
  return mergeMaps(defaults, overrides);
}

export function mergeUserValues(previous: Values, overrides: Values): Values {
  const result = structuredClone(previous);
  for (const [key, value] of Object.entries(overrides)) {
    const existing = Object.hasOwn(result, key) ? result[key] : undefined;
    setOwnValue(result, key, isValues(existing) && isValues(value) ? mergeUserValues(existing, value) : structuredClone(value));
  }
  return result;
}

function mergeMaps(defaults: Values, overrides: Values): Values {
  const result: Values = {};

  for (const [key, value] of Object.entries(defaults)) {
    if (value === null) continue;
    setOwnValue(result, key, cloneValue(value));
  }

  for (const [key, override] of Object.entries(overrides)) {
    if (override === null && Object.hasOwn(defaults, key)) {
      delete result[key];
      continue;
    }

    const defaultValue = Object.hasOwn(defaults, key) ? defaults[key] : undefined;
    if (isValues(defaultValue) && isValues(override)) {
      setOwnValue(result, key, mergeMaps(defaultValue, override));
    } else {
      setOwnValue(result, key, cloneValue(override));
    }
  }

  return result;
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  if (isValues(value)) {
    const copy: Values = {};
    for (const [key, child] of Object.entries(value)) setOwnValue(copy, key, cloneValue(child));
    return copy as T;
  }
  return value;
}

function setOwnValue(target: Values, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function isValues(value: unknown): value is Values {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Number);
}

import type { Values } from "./yaml.js";

export function mergeChartValues(defaults: Values, overrides: Values = {}): Values {
  return mergeMaps(defaults, overrides);
}

export function mergeUserValues(previous: Values, overrides: Values): Values {
  const result = structuredClone(previous);
  for (const [key, value] of Object.entries(overrides)) {
    const existing = result[key];
    Object.defineProperty(result, key, {
      value: isValues(existing) && isValues(value) ? mergeUserValues(existing, value) : structuredClone(value),
      writable: true, enumerable: true, configurable: true,
    });
  }
  return result;
}

function mergeMaps(defaults: Values, overrides: Values): Values {
  const result: Values = {};

  for (const [key, value] of Object.entries(defaults)) {
    if (value === null) continue;
    result[key] = cloneValue(value);
  }

  for (const [key, override] of Object.entries(overrides)) {
    if (override === null && Object.hasOwn(defaults, key)) {
      delete result[key];
      continue;
    }

    const defaultValue = defaults[key];
    if (isValues(defaultValue) && isValues(override)) {
      result[key] = mergeMaps(defaultValue, override);
    } else {
      result[key] = cloneValue(override);
    }
  }

  return result;
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  if (isValues(value)) {
    const copy: Values = {};
    for (const [key, child] of Object.entries(value)) copy[key] = cloneValue(child);
    return copy as T;
  }
  return value;
}

function isValues(value: unknown): value is Values {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Number);
}

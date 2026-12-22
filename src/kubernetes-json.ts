export function parseKubernetesJson(source: string): unknown {
  const parse = JSON.parse as (source: string, reviver: (key: string, value: unknown, context: { source?: string }) => unknown) => unknown;
  return parse(source, (_key, value, context) => {
    if (typeof value === "number" && !Number.isSafeInteger(value) && context.source && /^-?\d+$/u.test(context.source)) {
      return BigInt(context.source);
    }
    return value;
  });
}

export function stringifyKubernetesJson(value: unknown): string {
  const rawJson = (JSON as unknown as { rawJSON(source: string): unknown }).rawJSON;
  return JSON.stringify(value, (_key, item: unknown) => typeof item === "bigint" ? rawJson(item.toString()) : item);
}

export function kubernetesValidationValue(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(kubernetesValidationValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, kubernetesValidationValue(item)]));
}

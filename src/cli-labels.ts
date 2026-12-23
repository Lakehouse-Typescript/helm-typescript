export function parseReleaseLabels(value: string): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const entry of value.split(",")) {
    const separator = entry.indexOf("=");
    if (separator <= 0) throw new Error(`invalid label value: ${JSON.stringify(entry)}`);
    Object.defineProperty(labels, entry.slice(0, separator), {
      value: entry.slice(separator + 1),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return labels;
}

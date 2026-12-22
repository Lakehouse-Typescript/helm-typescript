export async function runWithReleaseSignals<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const interrupt = (): void => controller.abort(new Error("release operation interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    return await operation(controller.signal);
  } finally {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  }
}

export function withoutReleaseSignal<T extends { readonly signal?: AbortSignal }>(options: T): Omit<T, "signal"> {
  const { signal: _signal, ...remaining } = options;
  return remaining;
}

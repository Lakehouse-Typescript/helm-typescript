/** Runs an operation that stops when the process receives SIGINT or SIGTERM. A second signal ends the process. */
export async function runWithReleaseSignals<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  onCancel: () => void = () => undefined,
): Promise<T> {
  const controller = new AbortController();
  const stopListening = (): void => {
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", interrupt);
  };
  const interrupt = (): void => {
    stopListening();
    onCancel();
    controller.abort(new Error("context canceled"));
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    return await operation(controller.signal);
  } finally {
    stopListening();
  }
}

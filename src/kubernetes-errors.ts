export function kubernetesErrorMessage(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "number" && "body" in error) {
    const body: unknown = error.body;
    const detail = typeof body === "object" && body !== null && "kind" in body && body.kind === "Status" &&
      "message" in body && typeof body.message === "string" ? body.message.replace(/[\r\n\u0000-\u001f]/gu, " ").slice(0, 1024) : "";
    return `Kubernetes API request failed (HTTP ${error.code})${detail === "" ? "" : `: ${detail}`}`;
  }
  return error instanceof Error ? error.message : String(error);
}

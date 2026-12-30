import type { HelmStoredRelease } from "./releases/release-storage.js";
import type { ReleaseTestResult } from "./releases/release-testing.js";

export type HelmReleaseOperation = "install" | "upgrade" | "rollback" | "uninstall" | "test";

export class HelmOperationError extends Error {
  constructor(readonly operation: HelmReleaseOperation, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "HelmOperationError";
  }
}

export async function runHelmReleaseOperation<T>(
  operation: HelmReleaseOperation,
  signal: AbortSignal | undefined,
  action: () => Promise<T>,
): Promise<T> {
  try {
    signal?.throwIfAborted();
    return await action();
  } catch (error) {
    if (signal?.aborted && !(error instanceof ReleaseCleanupError)) throw signal.reason;
    if (error instanceof HelmOperationError || error instanceof TemplateParseError || error instanceof TemplateExecutionError) throw error;
    throw new HelmOperationError(operation, error);
  }
}

/** An action failed, or was cancelled, and was then undone. The message says how that went, and the cause is the first problem. */
export class ReleaseCleanupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReleaseCleanupError";
  }
}

/** No release has the wanted name or revision. */
export class ReleaseNotFoundError extends Error {
  constructor() {
    super("release: not found");
    this.name = "ReleaseNotFoundError";
  }
}

/** A test of a release failed. The output says which one, and contains the logs. */
export class ReleaseTestError extends Error implements ReleaseTestResult {
  readonly release: HelmStoredRelease;
  readonly output: string;

  constructor(message: string, { release, output }: ReleaseTestResult, options?: ErrorOptions) {
    super(message, options);
    this.name = "ReleaseTestError";
    this.release = release;
    this.output = output;
  }
}

export interface KubernetesStatus {
  readonly message: string;
  readonly reason: string;
  readonly code: number;
  readonly details?: unknown;
}

/** An answer of the server that says that a request failed. */
export class KubernetesApiError extends Error {
  readonly code: number;
  readonly reason: string;

  constructor(readonly status: KubernetesStatus) {
    super(status.message);
    this.name = "KubernetesApiError";
    this.code = status.code;
    this.reason = status.reason;
  }
}

/** A template that can't be read. The message is the one that Helm prints. */
export class TemplateParseError extends Error {
  constructor(readonly templateName: string, readonly line: number, readonly detail: string, options?: ErrorOptions) {
    super(`parse error at (${templateName}:${line}): ${detail}`, options);
    this.name = "TemplateParseError";
  }
}

export interface TemplateExecutionErrorOptions extends ErrorOptions {
  /** Helm's text for the error, which also names the templates that led to it. */
  readonly message?: string;
}

/** A template that fails while it is rendered. The properties describe the innermost place that failed. */
export class TemplateExecutionError extends Error {
  constructor(
    readonly templateName: string,
    readonly line: number,
    readonly column: number,
    /** The part of the template that failed. */
    readonly operation: string,
    readonly detail: string,
    { message = detail, ...options }: TemplateExecutionErrorOptions = {},
  ) {
    super(message, options);
    this.name = "TemplateExecutionError";
  }
}

/** Match KubernetesApiError and optionally narrow its code. */
export function isKubernetesApiError<
  Value extends KubernetesApiError["code"],
>(
  error: unknown, code: Value, ...others: Value[]
): error is KubernetesApiError & { readonly code: Value };
export function isKubernetesApiError(
  error: unknown, ...codes: KubernetesApiError["code"][]
): error is KubernetesApiError;
export function isKubernetesApiError(
  error: unknown, ...codes: KubernetesApiError["code"][]
): error is KubernetesApiError {
  return error instanceof KubernetesApiError &&
    (codes.length === 0 || codes.includes(error.code));
}

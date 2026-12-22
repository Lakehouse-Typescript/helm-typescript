export interface TemplateExecutionFrame {
  readonly templateName: string;
  readonly executionName: string;
  readonly line: number;
  readonly column: number;
  readonly operation: string;
  readonly functionName: string;
}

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
    if (signal?.aborted) throw signal.reason;
    if (error instanceof HelmOperationError || error instanceof TemplateParseError || error instanceof TemplateExecutionError) throw error;
    throw new HelmOperationError(operation, error);
  }
}

export class TemplateParseError extends Error {
  constructor(readonly templateName: string, readonly line: number, readonly detail: string, options?: ErrorOptions) {
    super(detail, options);
    this.name = "TemplateParseError";
  }
}

export class TemplateExecutionError extends Error {
  readonly templateFrames: TemplateExecutionFrame[] = [];

  constructor(
    readonly templateName: string,
    readonly line: number,
    readonly column: number,
    readonly operation: string,
    readonly detail: string,
    options?: ErrorOptions,
    readonly functionName?: string,
    readonly cliDetail?: string,
    readonly executionName?: string,
  ) {
    super(detail, options);
    this.name = 'TemplateExecutionError';
  }

  addOuterTemplateFrame(frame: TemplateExecutionFrame): void {
    this.templateFrames.unshift(frame);
  }
}

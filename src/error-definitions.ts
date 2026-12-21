export interface TemplateExecutionFrame {
  readonly templateName: string;
  readonly executionName: string;
  readonly line: number;
  readonly column: number;
  readonly operation: string;
  readonly functionName: string;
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

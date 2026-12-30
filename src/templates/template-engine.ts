import { createPlainFunction, toTemplateValue } from "./template-values.js";
import type { TemplateFunction } from "./template-exec.js";
import { createHelmFunctions, type FunctionTable } from "./template-functions.js";
import { TemplateRenderer } from "./template-renderer.js";

export { TemplateExecutionError, TemplateParseError } from "../error-definitions.js";

export type AsyncTemplateFunction = (...args: unknown[]) => unknown | Promise<unknown>;

export interface TemplateEngineOptions {
  /** Makes it an error to read a key that a map doesn't have. */
  readonly strict?: boolean;
  /** Refuses templates with unknown functions as soon as they are added, as Helm does. */
  readonly strictFunctionValidation?: boolean;
  /** Lets "fail" and "required" return an empty text and warn, as "helm lint" does. */
  readonly lintMode?: boolean;
  /** Functions of your own. They get and return plain JavaScript values. */
  readonly functions?: Readonly<Record<string, (...args: unknown[]) => unknown>>;
  /** How often a template may include itself. The default is Helm's 1000. */
  readonly maxRecursion?: number;
  readonly maxRangeIterations?: number;
  /** Receives lines for the log. They go to stderr by default. */
  readonly onWarning?: (line: string) => void;
}

export interface AsyncTemplateRenderOptions {
  /** Functions for this call, which may return promises. */
  readonly functions?: Readonly<Record<string, AsyncTemplateFunction>>;
}

export function createFunctionTable(functions: Readonly<Record<string, AsyncTemplateFunction>> = {}): FunctionTable {
  return new Map(Object.entries(functions).map(([name, call]): [string, TemplateFunction] => [name, createPlainFunction(call)]));
}

/** Renders templates with the language and the functions of Helm. They never change the data that they get. */
export class TemplateEngine {
  private readonly renderer: TemplateRenderer;
  private readonly names = new Set<string>();

  constructor(options: TemplateEngineOptions = {}) {
    const { strict = false, strictFunctionValidation = false, lintMode = false, functions, maxRecursion, maxRangeIterations, onWarning } = options;
    this.renderer = new TemplateRenderer({
      functions: new Map([...createHelmFunctions({ isLinting: lintMode, ...(onWarning ? { onWarning } : {}) }), ...createFunctionTable(functions)]),
      missingKey: strict ? "error" : "zero",
      allowsUnknownFunctions: !strictFunctionValidation,
      ...(maxRecursion === undefined ? {} : { maxRecursion }),
      ...(maxRangeIterations === undefined ? {} : { maxRangeIterations }),
    });
  }

  add(name: string, source: string): void {
    this.renderer.add(name, source);
    this.names.add(name);
  }

  render(name: string, data: unknown): string {
    return this.renderer.render(name, toTemplateValue(data));
  }

  /** Renders all templates except those whose file name begins with an underscore. */
  renderAll(data: unknown): Map<string, string> {
    const values = toTemplateValue(data);
    return new Map(this.listOutputNames().map((name) => [name, this.renderer.render(name, values)]));
  }

  async renderAsync(name: string, data: unknown, options: AsyncTemplateRenderOptions = {}): Promise<string> {
    return this.renderer.renderAsync(name, toTemplateValue(data), createFunctionTable(options.functions));
  }

  async renderAllAsync(data: unknown, options: AsyncTemplateRenderOptions = {}): Promise<Map<string, string>> {
    const values = toTemplateValue(data);
    const functions = createFunctionTable(options.functions);
    const output = new Map<string, string>();
    for (const name of this.listOutputNames()) output.set(name, await this.renderer.renderAsync(name, values, functions));
    return output;
  }

  private listOutputNames(): string[] {
    return Array.from(this.names).filter((name) => !name.split("/").at(-1)?.startsWith("_"));
  }
}

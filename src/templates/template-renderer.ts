import { TemplateExecutionError, TemplateParseError } from "../error-definitions.js";
import { joinBytes, toValidText } from "../compat/go-string.js";
import { getLocation, TemplateFailure, TemplateRun, TemplateSet, type ExecutionOptions } from "./template-exec.js";
import { findFailureMessage, type FunctionTable } from "./template-functions.js";
import { parseTemplate, TemplateSyntaxError, type TemplateTree } from "./template-parser.js";

export const defaultMaxRecursion = 1000;

export interface TemplateRendererOptions extends Partial<Omit<ExecutionOptions, "functions">> {
  readonly functions: FunctionTable;
  /** Accepts functions that don't exist until a template calls them. */
  readonly allowsUnknownFunctions?: boolean;
}

/** Words that only are functions if there is one with that name. */
const loopWords = new Set(["break", "continue"]);

/** Renders templates like Helm's engine. The data has to consist of template values. */
export class TemplateRenderer {
  private readonly templates = new TemplateSet();
  private readonly parsedTexts = new Map<string, Map<string, TemplateTree>>();

  constructor(private readonly options: TemplateRendererOptions) {}

  add(name: string, source: string): void {
    const { functions, allowsUnknownFunctions = false } = this.options;
    try {
      this.templates.add(parseTemplate(name, source, (functionName) =>
        functions.has(functionName) || allowsUnknownFunctions && !loopWords.has(functionName)).values());
    } catch (error) {
      if (!(error instanceof TemplateSyntaxError)) throw error;
      // Helm only shows the last part of a message with several.
      throw new TemplateParseError(error.fileName, error.line, error.detail.split(": ").at(-1) ?? "", { cause: error });
    }
  }

  render(name: string, data: unknown): string {
    try {
      return joinBytes(this.createRun(this.options.functions).execute(this.templates, name, data));
    } catch (error) {
      throw toExecutionError(name, error);
    }
  }

  /** Renders a template whose functions may return promises. */
  async renderAsync(name: string, data: unknown, additionalFunctions?: FunctionTable): Promise<string> {
    const hasMore = additionalFunctions !== undefined && additionalFunctions.size > 0;
    const functions = hasMore ? new Map([...this.options.functions, ...additionalFunctions]) : this.options.functions;
    try {
      return joinBytes(await this.createRun(functions).executeAsync(hasMore ? this.templates.copy() : this.templates, name, data));
    } catch (error) {
      throw toExecutionError(name, error);
    }
  }

  private createRun(functions: FunctionTable): TemplateRun {
    const { missingKey = "zero", maxRecursion = defaultMaxRecursion, maxRangeIterations = Infinity } = this.options;
    return new TemplateRun({ functions, missingKey, maxRecursion, maxRangeIterations }, this.parsedTexts);
  }
}

/** Renders one template with nothing of Helm, and leaves the messages of errors as they are in Go. */
export function renderGoTemplate(name: string, source: string, data: unknown, functions: FunctionTable): string {
  const { run, templates } = prepareGoTemplate(name, source, functions);
  return joinBytes(run.execute(templates, name, data));
}

/** The same, for functions that may return promises. */
export async function renderGoTemplateAsync(name: string, source: string, data: unknown, functions: FunctionTable): Promise<string> {
  const { run, templates } = prepareGoTemplate(name, source, functions);
  return joinBytes(await run.executeAsync(templates, name, data));
}

function prepareGoTemplate(name: string, source: string, functions: FunctionTable): { readonly run: TemplateRun; readonly templates: TemplateSet } {
  const templates = new TemplateSet();
  templates.add(parseTemplate(name, source, (functionName) => functions.has(functionName)).values());
  return { run: new TemplateRun({ functions, missingKey: "invalid", maxRecursion: defaultMaxRecursion, maxRangeIterations: Infinity }), templates };
}

function toExecutionError(name: string, error: unknown): unknown {
  if (!(error instanceof TemplateFailure)) return error;
  let innermost = error;
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) if (cause instanceof TemplateFailure) innermost = cause;
  const { line, column } = getLocation(innermost.tree, innermost.position);
  const message = toValidText(describeFailure(name, error));
  return new TemplateExecutionError(
    innermost.tree.fileName, line, column, innermost.operation, toValidText(findFailureMessage(innermost.detail) ?? innermost.detail), { cause: error, message },
  );
}

/** Finds the text after the nth ": ", counting from 1. */
function cutTokens(text: string, count: number): string[] {
  const tokens: string[] = [];
  let start = 0;
  while (tokens.length < count - 1) {
    const end = text.indexOf(": ", start);
    if (end < 0) break;
    tokens.push(text.slice(start, end));
    start = end + 2;
  }
  return [...tokens, text.slice(start)];
}

/** A port of how Helm turns the message of Go into a list of the places that led to an error. */
function describeFailure(name: string, error: TemplateFailure): string {
  const [, location, rest] = cutTokens(error.message, 3);
  if (location === undefined || rest === undefined) return `execution error in (${name}): ${error.message}`;
  const failureMessage = findFailureMessage(rest);
  if (failureMessage !== undefined) return `execution error at (${location}): ${failureMessage}`;

  const steps: string[] = [];
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    const step = describeStep(cause.message);
    if (step === undefined) return error.message;
    if (steps.at(-1) !== step) steps.push(step);
  }
  return steps.join("").trim();
}

/** Splits one message into the place, the action and the problem. Returns undefined if it has another form. */
function describeStep(message: string): string | undefined {
  const prefix = "template: ";
  if (!message.startsWith(prefix)) return undefined;
  const text = message.slice(prefix.length);
  if (text.startsWith("no template ")) return `${message}\n`;

  const executing = /^(.*?): executing "([^"]*)" at <(.*?)>: (.*)$/su.exec(text);
  if (executing) {
    const [, location = "", name = "", operation = "", detail = ""] = executing;
    return formatStep(location, `executing "${name}" at <${operation}>:`, detail);
  }
  const end = text.lastIndexOf(": ");
  return end < 0 ? undefined : formatStep(text.slice(0, end), "", text.slice(end + 2));
}

function formatStep(location: string, action: string, detail: string): string {
  // The message of the next template has a step of its own.
  const ownDetail = detail.split(" template:", 1)[0] ?? "";
  return `${location === "" ? "" : `${location}\n  `}${action === "" ? "" : `${action}\n    `}${ownDetail === "" ? "" : `${ownDetail}\n`}`;
}

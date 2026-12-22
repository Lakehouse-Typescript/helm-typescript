import { satisfiesHelmVersion, validHelmConstraint } from "./helm-constraints.js";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomInt,
  scryptSync,
  sign,
  X509Certificate,
} from "node:crypto";
import { isIP } from "node:net";
import nodePath from "node:path";
import bcrypt from "bcryptjs";
import forge from "node-forge";
import { RE2JS } from "re2js";
import semver from "semver";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { Scalar, stringify as stringifyYaml } from "yaml";
import { parseHelmVersion } from "./helm-version.js";
import { addGoDateDuration, formatGoDate, getGoTimeFields, goDateUTC, parseGoDate } from "./go-time.js";
import { parseYamlDocument } from "./yaml.js";
import { compareUtf8 } from "./string-order.js";
import { formatGoFloatValue, formatGoPrintf } from "./go-format.js";
import {
  isGoUnicode17Decimal,
  isGoUnicode17Letter,
  isGoUnicode17Lowercase,
  isGoUnicode17Mark,
  isGoUnicode17Number,
  isGoUnicode17Printable,
  isGoUnicode17Punctuation,
  isGoUnicode17Space,
  isGoUnicode17Symbol,
  isGoUnicode17Titlecase,
  isGoUnicode17Uppercase,
  lowerGoUnicode17,
  upperGoUnicode17,
} from "./go-unicode.js";
import { GoStringLiteralValue } from "./go-literals.js";
import { parseTemplate, readTemplateVariable, TemplateSyntaxError, type Expression, type TemplateNode, type Term, type VariableDeclaration } from "./template-syntax.js";
import { TemplateExecutionError, TemplateParseError } from './error-definitions.js';


export interface TemplateEngineOptions {
  readonly strict?: boolean;
  readonly strictFunctionValidation?: boolean;
  readonly lintMode?: boolean;
  readonly functions?: Readonly<Record<string, (...args: unknown[]) => unknown>>;
  readonly maxRecursion?: number;
  readonly maxRangeIterations?: number;
}

export type AsyncTemplateFunction = (...args: unknown[]) => unknown | Promise<unknown>;

const goStructFields: unique symbol = Symbol("goStructFields");
const goStructDisplay: unique symbol = Symbol("goStructDisplay");
const goSemverNormalized: unique symbol = Symbol("goSemverNormalized");
type GoSemverValue = Record<string, unknown> & { readonly [goSemverNormalized]: string };
type GoStructFieldMapping = readonly [sourceField: string, jsonField: string, yamlField: string, jsonOmitEmpty?: boolean];
type GoStructSerializable = Record<string, unknown> & { readonly [goStructFields]?: readonly GoStructFieldMapping[]; readonly [goStructDisplay]?: string };

export function markGoStruct<T extends Record<string, unknown>>(
  value: T,
  fields: readonly GoStructFieldMapping[],
  display?: string,
): T {
  Object.defineProperty(value, goStructFields, { value: fields });
  if (display !== undefined) Object.defineProperty(value, goStructDisplay, { value: display });
  return value;
}

export interface AsyncTemplateRenderOptions {
  readonly functions?: Readonly<Record<string, AsyncTemplateFunction>>;
}

export { TemplateExecutionError, TemplateParseError } from './error-definitions.js';

export function formatTemplateExecutionError(error: TemplateExecutionError): string {
  if (error.functionName === "include" && error.detail.startsWith("rendering template has a nested reference name:")) {
    const frames = [
      ...error.templateFrames,
      {
        templateName: error.templateName,
        executionName: error.executionName ?? error.templateName,
        line: error.line,
        column: error.column,
        operation: error.operation,
        functionName: error.functionName,
      },
    ];
    return `${frames.map((frame) =>
      `template: ${frame.templateName}:${frame.line}:${frame.column}: executing "${frame.executionName}" at <${frame.operation}>: error calling ${frame.functionName}: `,
    ).join("")}${error.detail}`;
  }

  const outerFrames = error.templateFrames.map((frame) =>
    `${frame.templateName}:${frame.line}:${frame.column}\n  executing "${frame.executionName}" at <${frame.operation}>:\n    error calling ${frame.functionName}:`,
  );
  return [...outerFrames, `${error.templateName}:${error.line}:${error.column}\n  executing "${error.executionName ?? error.templateName}" at <${error.operation}>:\n    ${error.detail}`].join("\n");
}

interface Scope {
  readonly values: Map<string, unknown>;
  readonly parent?: Scope;
}

interface Context {
  readonly root: unknown;
  readonly filename: string;
  readonly depth: number;
  readonly renderState: TemplateRenderState;
  dot: unknown;
  scope: Scope;
}

interface BranchContextResult {
  readonly context: Context;
  readonly expressionEvaluated: boolean;
  readonly expressionValue?: unknown;
}

interface TemplateRenderState {
  readonly functions: ReadonlyMap<string, Callable>;
  readonly programOverrides: Map<string, TemplateNode[]>;
  readonly sourceOverrides: Map<string, string>;
  readonly templateSourceFileOverrides: Map<string, string>;
  readonly activeTemplates: Map<string, number>;
  readonly activeIncludes: Map<string, number>;
}

type SyncTemplateTask = Generator<unknown, unknown, unknown>;

function createTemplateRenderState(functions: ReadonlyMap<string, Callable>): TemplateRenderState {
  return {
    functions,
    programOverrides: new Map(),
    sourceOverrides: new Map(),
    templateSourceFileOverrides: new Map(),
    activeTemplates: new Map(),
    activeIncludes: new Map(),
  };
}

function isSyncTemplateTask(value: unknown): value is SyncTemplateTask {
  return value !== null && typeof value === "object" && typeof (value as { next?: unknown }).next === "function";
}

const templateInvocation: unique symbol = Symbol("templateInvocation");
interface TemplateInvocation {
  readonly [templateInvocation]: true;
  readonly name?: string;
  readonly invoke: () => unknown;
}

function isTemplateInvocation(value: unknown): value is TemplateInvocation {
  return value !== null && typeof value === "object" && templateInvocation in value;
}

function runSyncTemplateTask<Result>(rootTask: SyncTemplateTask): Result {
  const tasks: SyncTemplateTask[] = [rootTask];
  let input: unknown;
  let pendingError: unknown;
  let shouldThrow = false;

  while (tasks.length > 0) {
    const current = tasks[tasks.length - 1];
    if (!current) throw new Error("template execution ended without a result");

    let result: IteratorResult<unknown, unknown>;
    try {
      result = shouldThrow ? current.throw(pendingError) : current.next(input);
    } catch (error) {
      tasks.pop();
      if (tasks.length === 0) throw error;
      pendingError = error;
      shouldThrow = true;
      input = undefined;
      continue;
    }

    pendingError = undefined;
    shouldThrow = false;
    input = undefined;
    if (result.done) {
      tasks.pop();
      if (tasks.length === 0) return result.value as Result;
      input = result.value;
      continue;
    }

    if (isTemplateInvocation(result.value)) {
      try {
        input = result.value.name === undefined ? result.value.invoke() : invokeTemplateFunction(result.value.name, result.value.invoke);
      } catch (error) {
        pendingError = error;
        shouldThrow = true;
      }
      continue;
    }
    if (!isSyncTemplateTask(result.value)) throw new Error("template execution yielded an invalid task");
    tasks.push(result.value);
  }

  throw new Error("template execution ended without a result");
}

async function runAsyncTemplateTask<Result>(rootTask: SyncTemplateTask): Promise<Result> {
  const tasks: SyncTemplateTask[] = [rootTask];
  let input: unknown;
  let pendingError: unknown;
  let shouldThrow = false;
  while (tasks.length > 0) {
    const current = tasks[tasks.length - 1];
    if (!current) throw new Error("template execution ended without a result");
    let result: IteratorResult<unknown, unknown>;
    try {
      result = shouldThrow ? current.throw(pendingError) : current.next(input);
    } catch (error) {
      tasks.pop();
      if (tasks.length === 0) throw error;
      pendingError = error;
      shouldThrow = true;
      input = undefined;
      continue;
    }
    pendingError = undefined;
    shouldThrow = false;
    input = undefined;
    if (result.done) {
      tasks.pop();
      if (tasks.length === 0) return result.value as Result;
      input = result.value;
    } else if (isTemplateInvocation(result.value)) {
      try {
        input = result.value.name === undefined ? await result.value.invoke() : await invokeTemplateFunctionAsync(result.value.name, result.value.invoke);
      } catch (error) {
        pendingError = error;
        shouldThrow = true;
      }
    } else {
      if (!isSyncTemplateTask(result.value)) throw new Error("template execution yielded an invalid task");
      tasks.push(result.value);
    }
  }
  throw new Error("template execution ended without a result");
}

const maximumTemplateIncludeDepth = 1_000;

class TemplateFunctionExecutionError extends Error {
  pipelineCommandIndex: number | undefined;

  constructor(readonly functionName: string, error: unknown, readonly callOffset?: number, readonly callOperation?: string) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

class TemplateArgumentTypeError extends Error {
  functionName: string | undefined;
  pipelineCommandIndex: number | undefined;
  argumentStart: number | undefined;
  argumentEnd: number | undefined;

  constructor(readonly expectedType: string, readonly value: unknown, message: string, readonly cliDetail: string) {
    super(message);
  }
}

type Callable = (args: unknown[], context: Context) => unknown;

class TemplateLoopControl {
  output = "";
  constructor(readonly kind: "break" | "continue") {}
}

export class TemplateEngine {
  private readonly programs = new Map<string, TemplateNode[]>();
  private readonly sources = new Map<string, string>();
  private readonly templateSourceFiles = new Map<string, string>();
  private readonly fileNames = new Set<string>();
  private readonly functions: Map<string, Callable>;
  private readonly strict: boolean;
  private readonly strictFunctionValidation: boolean;
  private readonly lintMode: boolean;
  private readonly maxRecursion: number;
  private readonly maxRangeIterations: number;
  private inlineTemplateId = 0;

  constructor(options: TemplateEngineOptions = {}) {
    this.strict = options.strict ?? false;
    this.strictFunctionValidation = options.strictFunctionValidation ?? false;
    this.lintMode = options.lintMode ?? false;
    this.maxRecursion = options.maxRecursion ?? 100_000;
    this.maxRangeIterations = options.maxRangeIterations ?? Number.POSITIVE_INFINITY;
    this.functions = createFunctionMap(this.lintMode);
    for (const [name, fn] of Object.entries(options.functions ?? {})) this.functions.set(name, (args) => fn(...args));
  }

  add(name: string, source: string): void {
    let nodes: TemplateNode[];
    try {
      nodes = parseTemplate(source);
      if (this.strictFunctionValidation) validateTemplateFunctionNames(nodes, this.functions);
    } catch (error) {
      if (!(error instanceof TemplateSyntaxError)) throw error;
      const sourceOffset = Math.max(0, Math.min(error.offset, source.length));
      const line = source.slice(0, sourceOffset).split("\n").length;
      throw new TemplateParseError(name, line, error.message, { cause: error });
    }
    this.programs.set(name, nodes);
    this.sources.set(name, source);
    this.fileNames.add(name);
    this.registerDefinitions(nodes, name);
  }

  render(name: string, data: unknown): string {
    return runSyncTemplateTask<string>(this.renderNamed(name, data, 0, this.createTemplateRenderState()));
  }

  renderAll(data: unknown): Map<string, string> {
    const output = new Map<string, string>();
    for (const name of this.fileNames) {
      if (name.split("/").at(-1)?.startsWith("_")) continue;
      output.set(name, runSyncTemplateTask<string>(this.renderNamed(name, data, 0, this.createTemplateRenderState())));
    }
    return output;
  }

  async renderAsync(name: string, data: unknown, options: AsyncTemplateRenderOptions = {}): Promise<string> {
    const functions = this.makeAsyncFunctionMap(options.functions);
    return runAsyncTemplateTask<string>(this.renderNamed(name, data, 0, createTemplateRenderState(functions)));
  }

  async renderAllAsync(data: unknown, options: AsyncTemplateRenderOptions = {}): Promise<Map<string, string>> {
    const functions = this.makeAsyncFunctionMap(options.functions);
    const output = new Map<string, string>();
    for (const name of this.fileNames) {
      if (name.split("/").at(-1)?.startsWith("_")) continue;
      output.set(name, await runAsyncTemplateTask<string>(this.renderNamed(name, data, 0, createTemplateRenderState(functions))));
    }
    return output;
  }

  private createTemplateRenderState(): TemplateRenderState {
    return createTemplateRenderState(this.functions);
  }

  private getProgram(name: string, renderState: TemplateRenderState): TemplateNode[] | undefined {
    return renderState.programOverrides.get(name) ?? this.programs.get(name);
  }

  private hasProgram(name: string, renderState: TemplateRenderState): boolean {
    return this.getProgram(name, renderState) !== undefined;
  }

  private getTemplateSourceFile(name: string, renderState: TemplateRenderState): string {
    return renderState.templateSourceFileOverrides.get(name) ?? this.templateSourceFiles.get(name) ?? name;
  }

  private getTemplateSource(name: string, renderState: TemplateRenderState): string {
    return renderState.sourceOverrides.get(name) ?? this.sources.get(name) ?? "";
  }

  private registerDefinitions(
    nodes: TemplateNode[],
    sourceFileName: string,
    programs = this.programs,
    templateSourceFiles = this.templateSourceFiles,
  ): void {
    for (const node of nodes) {
      if (node.kind === "define" || node.kind === "block") {
        programs.set(node.name, node.body);
        templateSourceFiles.set(node.name, sourceFileName);
        this.registerDefinitions(node.body, sourceFileName, programs, templateSourceFiles);
      } else if (node.kind === "if" || node.kind === "with" || node.kind === "range") {
        this.registerDefinitions(node.body, sourceFileName, programs, templateSourceFiles);
        this.registerDefinitions(node.otherwise, sourceFileName, programs, templateSourceFiles);
      }
    }
  }

  private *renderNamed(name: string, data: unknown, depth: number, renderState: TemplateRenderState): SyncTemplateTask {
    if (depth > this.maxRecursion) throw new Error(`template recursion limit exceeded for ${JSON.stringify(name)}`);
    const nodes = this.getProgram(name, renderState);
    if (!nodes) throw new Error(`no template ${JSON.stringify(name)} associated with this template`);
    const active = renderState.activeTemplates.get(name) ?? 0;
    if (active > this.maxRecursion) throw new Error(`template recursion limit exceeded for ${JSON.stringify(name)}`);
    renderState.activeTemplates.set(name, active + 1);
    try {
      const scope: Scope = { values: new Map([["$", data]]) };
      const context: Context = { root: data, dot: data, scope, filename: name, depth, renderState };
      return yield this.renderNodes(nodes, context, depth);
    } finally {
      renderState.activeTemplates.set(name, active);
    }
  }

  private *renderNodes(nodes: TemplateNode[], context: Context, depth: number): SyncTemplateTask {
    if (depth > this.maxRecursion) throw new Error(`template nesting limit exceeded in ${JSON.stringify(context.filename)}`);
    let output = "";
    for (const node of nodes) {
      try {
        switch (node.kind) {
          case "text":
            output += node.value;
            break;
          case "output":
            output += formatTemplateOutput((yield this.evaluate(node.expression, context)) as unknown);
            break;
          case "assignment": {
            const value = (yield this.evaluate(node.expression, context)) as unknown;
            assignVariable(context.scope, node.name, value, node.operator);
            break;
          }
          case "if": {
            const branch = (yield this.branchContext(context, node.declaration, node.expression)) as BranchContextResult;
            const conditionValue = branch.expressionEvaluated ? branch.expressionValue : (yield this.evaluate(node.expression, branch.context)) as unknown;
            const selected = isTruthy(conditionValue) ? node.body : node.otherwise;
            output += (yield this.renderNodes(selected, branch.context, depth + 1)) as string;
            break;
          }
          case "with": {
            const branch = (yield this.branchContext(context, node.declaration, node.expression)) as BranchContextResult;
            const value = branch.expressionEvaluated ? branch.expressionValue : (yield this.evaluate(node.expression, branch.context)) as unknown;
            if (isTruthy(value)) {
              branch.context.dot = value;
              output += (yield this.renderNodes(node.body, branch.context, depth + 1)) as string;
            } else {
              output += (yield this.renderNodes(node.otherwise, branch.context, depth + 1)) as string;
            }
            break;
          }
          case "range":
            output += (yield this.renderRange(node, context, depth)) as string;
            break;
          case "template": {
            if (!this.hasProgram(node.name, context.renderState)) throw new Error(`template ${JSON.stringify(node.name)} not defined`);
            const value = node.expression ? (yield this.evaluate(node.expression, context)) as unknown : undefined;
            output += (yield this.renderNamed(node.name, value, depth + 1, context.renderState)) as string;
            break;
          }
          case "define":
            break;
          case "block": {
            context.renderState.programOverrides.set(node.name, node.body);
            const value = node.expression ? (yield this.evaluate(node.expression, context)) as unknown : context.dot;
            output += (yield this.renderNamed(node.name, value, depth + 1, context.renderState)) as string;
            break;
          }
          case "break":
            throw new TemplateLoopControl("break");
          case "continue":
            throw new TemplateLoopControl("continue");
        }
      } catch (error) {
        if (error instanceof TemplateLoopControl) {
          error.output = output + error.output;
          throw error;
        }
        if (error instanceof TemplateExecutionError || node.action === undefined || node.offset === undefined) {
          throw error;
        }
        const sourceFileName = this.getTemplateSourceFile(context.filename, context.renderState);
        throw wrapTemplateExecutionError(error, sourceFileName, context.filename, node.action, node.offset, this.getTemplateSource(sourceFileName, context.renderState));
      }
    }
    return output;
  }

  private *branchContext(
    context: Context,
    declaration: VariableDeclaration | undefined,
    expression: Expression,
  ): SyncTemplateTask {
    const childScope: Scope = { values: new Map(), parent: context.scope };
    const branch: Context = { root: context.root, filename: context.filename, dot: context.dot, scope: childScope, depth: context.depth + 1, renderState: context.renderState };
    if (declaration) {
      const value = (yield this.evaluate(declaration.initializer ?? expression, branch)) as unknown;
      assignDeclaration(branch.scope, declaration, [value]);
      return { context: branch, expressionEvaluated: declaration.initializer === undefined, expressionValue: value };
    }
    return { context: branch, expressionEvaluated: false };
  }

  private *renderRange(node: Extract<TemplateNode, { kind: "range" }>, context: Context, depth: number): SyncTemplateTask {
    const rangeContext = ((yield this.branchContext(context, undefined, node.expression)) as BranchContextResult).context;
    const value = (yield this.evaluate(node.expression, rangeContext)) as unknown;
    initializeRangeDeclaration(rangeContext.scope, node.declaration, value);
    const entries = rangeEntries(value, this.maxRangeIterations, node.declaration?.names.length ?? 0);
    if (entries.length === 0) return yield this.renderNodes(node.otherwise, rangeContext, depth + 1);
    if (entries.length > this.maxRangeIterations) throw new Error(`template range exceeds ${this.maxRangeIterations} iterations`);

    let output = "";
    for (const [key, item] of entries) {
      const scope: Scope = { values: new Map(), parent: rangeContext.scope };
      if (node.declaration) assignDeclaration(scope, node.declaration, node.declaration.names.length > 1 ? [key, item] : [item]);
      const itemContext: Context = { root: context.root, filename: context.filename, dot: item, scope, depth: context.depth + 1, renderState: context.renderState };
      try {
        output += (yield this.renderNodes(node.body, itemContext, depth + 1)) as string;
      } catch (error) {
        if (error instanceof TemplateLoopControl) {
          output += error.output;
          if (error.kind === "break") break;
          continue;
        }
        throw error;
      }
    }
    return output;
  }

  private *evaluate(expression: Expression, context: Context): SyncTemplateTask {
    let value: unknown;
    for (let index = 0; index < expression.commands.length; index += 1) {
      const command = expression.commands[index];
      if (!command) continue;
      try {
        value = (yield this.evaluateCommand(command.terms, context, index > 0 ? value : undefined, index > 0)) as unknown;
      } catch (error) {
        if (error instanceof TemplateFunctionExecutionError || error instanceof TemplateArgumentTypeError) error.pipelineCommandIndex = index;
        throw error;
      }
    }
    return value;
  }

  private *evaluateCommand(terms: Term[], context: Context, pipedValue: unknown, hasPipe: boolean): SyncTemplateTask {
    const first = terms[0];
    if (!first) return undefined;
    const args = terms.slice(1);
    if (first.kind === "literal" && first.value === null && first.numericType === undefined) {
      throw new Error("nil is not a command");
    }

    if (first.kind === "identifier") {
      if (first.name === "and" || first.name === "or") {
        const inputs = hasPipe ? [...args, { kind: "literal", value: pipedValue } satisfies Term] : args;
        if (inputs.length === 0) throw new Error(`${first.name} requires at least one argument`);
        let last: unknown;
        for (const term of inputs) {
          last = (yield this.evaluateTerm(term, context)) as unknown;
          if (first.name === "and" && !isTruthy(last)) return last;
          if (first.name === "or" && isTruthy(last)) return last;
        }
        return last;
      }

      if (first.name === "include") {
        validateTemplateFunctionArityAtCall("include", args.length + (hasPipe ? 1 : 0), first.start);
        const values: unknown[] = [];
        for (const term of args) values.push((yield this.evaluateTerm(term, context)) as unknown);
        if (hasPipe) values.push(pipedValue);
        try {
          return yield this.renderIncludedTemplate(String(values[0]), values[1], context.depth + 1, context.renderState);
        } catch (error) {
          return invokeTemplateFunction("include", () => { throw error; });
        }
      }
      if (first.name === "tpl") {
        validateTemplateFunctionArityAtCall("tpl", args.length + (hasPipe ? 1 : 0), first.start);
        const values: unknown[] = [];
        for (const term of args) values.push((yield this.evaluateTerm(term, context)) as unknown);
        if (hasPipe) values.push(pipedValue);
        try {
          return yield this.renderInline(String(values[0]), values[1], context.depth + 1, context.renderState);
        } catch (error) {
          return invokeTemplateFunction("tpl", () => { throw error; });
        }
      }

      const functionValue = context.renderState.functions.get(first.name);
      if (!functionValue) throw new Error(`function ${JSON.stringify(first.name)} not defined`);
      validateTemplateFunctionArityAtCall(first.name, args.length + (hasPipe ? 1 : 0), first.start);
      const values: unknown[] = [];
      for (const term of args) values.push((yield this.evaluateTerm(term, context)) as unknown);
      coerceTemplateIntegerLiteralArguments(first.name, args, values);
      coerceTemplateFloatLiteralArguments(first.name, args, values);
      if (hasPipe) values.push(pipedValue);
      try {
        return yield { [templateInvocation]: true, name: first.name, invoke: () => functionValue(values, context) } satisfies TemplateInvocation;
      } catch (error) {
        annotateTemplateArgumentError(error, args, values);
        throw error;
      }
    }

    const value = (yield this.evaluateTerm(first, context)) as unknown;
    if (args.length === 0 && !hasPipe && typeof value !== "function") return value;
    const values: unknown[] = [];
    for (const term of args) values.push((yield this.evaluateTerm(term, context)) as unknown);
    if (hasPipe) values.push(pipedValue);
    if (typeof value === "function") return yield { [templateInvocation]: true, invoke: () => (value as Callable)(values, context) } satisfies TemplateInvocation;
    throw new Error("template expression has arguments after a non-function value");
  }

  private *renderIncludedTemplate(name: string, data: unknown, depth: number, renderState: TemplateRenderState): SyncTemplateTask {
    const active = renderState.activeIncludes.get(name) ?? 0;
    if (active > maximumTemplateIncludeDepth) {
      throw new Error(`rendering template has a nested reference name: ${name}: unable to execute template`);
    }
    renderState.activeIncludes.set(name, active + 1);
    try {
      return yield this.renderNamed(name, data, depth, renderState);
    } finally {
      renderState.activeIncludes.set(name, active);
    }
  }

  private *renderInline(source: string, data: unknown, depth: number, renderState: TemplateRenderState): SyncTemplateTask {
    const name = `__inline_${this.inlineTemplateId++}`;
    const nodes = parseInlineTemplate(source, renderState.functions, this.strictFunctionValidation);
    const previousPrograms = new Map(renderState.programOverrides);
    const previousSources = new Map(renderState.sourceOverrides);
    const previousTemplateSourceFiles = new Map(renderState.templateSourceFileOverrides);
    renderState.programOverrides.set(name, nodes);
    renderState.sourceOverrides.set(name, source);
    this.registerDefinitions(nodes, name, renderState.programOverrides, renderState.templateSourceFileOverrides);
    try {
      const scope: Scope = { values: new Map([["$", data]]) };
      const context: Context = { root: data, dot: data, scope, filename: name, depth, renderState };
      return yield this.renderNodes(nodes, context, depth);
    } finally {
      restoreTemplateMap(renderState.programOverrides, previousPrograms);
      restoreTemplateMap(renderState.sourceOverrides, previousSources);
      restoreTemplateMap(renderState.templateSourceFileOverrides, previousTemplateSourceFiles);
    }
  }

  private *evaluateTerm(term: Term, context: Context): SyncTemplateTask {
    switch (term.kind) {
      case "literal":
        return evaluateLiteralValue(term);
      case "identifier":
        return yield this.evaluateCommand([term], context, undefined, false);
      case "path":
        if (term.value === ".") return context.dot;
        return this.selectPath(context.dot, term.value.slice(1).split("."), context);
      case "variable":
        return this.evaluateVariable(term.value, context);
      case "pipeline":
        return yield this.evaluate(term.expression, context);
      case "field": {
        const target = (yield this.evaluateTerm(term.target, context)) as unknown;
        return target === null || target === undefined ? undefined : selectField(target, term.name, context, this.strict);
      }
    }
  }

  private evaluateVariable(source: string, context: Context): unknown {
    const match = readTemplateVariable(source);
    if (!match) throw new Error(`invalid template variable ${JSON.stringify(source)}`);
    const variable = match.name;
    let value = findVariable(context.scope, variable);
    if (value === missingVariable) throw new Error(`undefined variable ${JSON.stringify(variable)}`);
    const remainder = source.slice(match.end);
    if (remainder.startsWith(".")) {
      for (const field of remainder.slice(1).split(".")) value = selectField(value, field, context, this.strict);
    }
    return value;
  }

  private selectPath(start: unknown, fields: string[], context: Context): unknown {
    let value = start;
    for (const field of fields) value = selectField(value, field, context, this.strict);
    return value;
  }

  private makeAsyncFunctionMap(functions: AsyncTemplateRenderOptions["functions"]): Map<string, Callable> {
    const result = new Map(this.functions);
    for (const [name, fn] of Object.entries(functions ?? {})) result.set(name, (args) => fn(...args));
    return result;
  }


}

const missingVariable = Symbol("missing-variable");

class GoFloatValue {
  constructor(readonly value: number) {}

  toString(): string {
    return formatGoFloatValue(this.value);
  }

  valueOf(): number {
    return this.value;
  }
}

class GoComplexValue {
  constructor(readonly real: number, readonly imaginary: number) {}

  toString(): string {
    const negativeImaginary = this.imaginary < 0 || Object.is(this.imaginary, -0);
    return `(${formatGoFloatValue(this.real)}${negativeImaginary ? "-" : "+"}${formatGoFloatValue(Math.abs(this.imaginary))}i)`;
  }
}

class GoDurationValue {
  constructor(readonly nanoseconds: bigint) {}

  toString(): string {
    return formatGoDurationNanoseconds(this.nanoseconds);
  }

  valueOf(): number {
    return Number(this.nanoseconds);
  }
}

class GoIntValue {
  constructor(readonly value: bigint) {}

  toString(): string {
    return this.value.toString();
  }

  valueOf(): number {
    return Number(this.value);
  }
}

class GoInt64Value {
  constructor(readonly value: bigint) {}

  toString(): string {
    return this.value.toString();
  }

  valueOf(): number {
    return Number(this.value);
  }
}

class GoUint8Value {
  constructor(readonly value: number) {}

  toString(): string {
    return String(this.value);
  }

  valueOf(): number {
    return this.value;
  }
}

class GoUint32ArgumentValue {
  constructor(readonly value: number) {}
}

class GoSprigCertificateValue {
  constructor(readonly Cert: string, readonly Key: string) {}
}

function evaluateLiteralValue(term: Extract<Term, { kind: "literal" }>): unknown {
  if (term.numericType === "float64" && typeof term.value === "number") return new GoFloatValue(term.value);
  if (term.numericType === "int" && typeof term.value === "bigint") return new GoIntValue(term.value);
  if (term.numericType === "uint64") throw new Error(`${term.numericText ?? term.value} overflows int`);
  if (term.numericType === "complex128" && isRecord(term.value)) {
    return new GoComplexValue(Number(term.value.real), Number(term.value.imaginary));
  }
  return term.value;
}

function createFunctionMap(lintMode: boolean): Map<string, Callable> {
  const functions = new Map<string, Callable>();
  const add = (name: string, fn: (...args: unknown[]) => unknown): void => {
    functions.set(name, (args) => fn(...args));
  };

  add("call", (target, ...args) => {
    if (typeof target !== "function") throw new Error(`cannot call a value of type ${templateTypeOf(target)}`);
    return Reflect.apply(target, undefined, args);
  });
  add("not", (value) => !isTruthy(value));
  add("eq", (...values) => {
    if (values.length < 2) throw new Error("missing argument for comparison");
    return values.slice(1).some((value) => goTemplateEqual(values[0], value));
  });
  add("ne", (left, right) => !goTemplateEqual(left, right));
  add("lt", (left, right) => compare(left, right) < 0);
  add("le", (left, right) => compare(left, right) <= 0);
  add("gt", (left, right) => compare(left, right) > 0);
  add("ge", (left, right) => compare(left, right) >= 0);
  add("index", (value, ...keys) => {
    if (value === null || value === undefined) throw new Error("index of untyped nil");
    let result: unknown = value;
    for (const key of keys) result = indexValue(result, key);
    return result;
  });
  add("len", (value) => {
    if (value === null || value === undefined) throw new Error("len of nil pointer");
    if (value instanceof GoStringLiteralValue) return value.bytes.length;
    if (typeof value === "string") return Buffer.byteLength(value, "utf8");
    if (Array.isArray(value) || Buffer.isBuffer(value)) return value.length;
    if (value instanceof Map || value instanceof Set) return value.size;
    if (isRecord(value)) return Object.keys(value).length;
    throw new Error(`len of type ${templateTypeOf(value)}`);
  });
  add("print", (...values) => goSprint(values));
  add("println", (...values) => `${values.map(formatGoPrintValue).join(" ")}\n`);
  add("printf", (pattern, ...values) => formatGoPrintf(String(formatRequiredTemplateString(pattern)), values, {
    formatValue: formatTemplateValue,
    complexParts: (value) => value instanceof GoComplexValue ? { real: value.real, imaginary: value.imaginary } : undefined,
    stringBytes: (value) => value instanceof GoStringLiteralValue ? value.bytes : undefined,
    typeOf: templateTypeOf,
  }));
  add("hello", () => "Hello!");
  add("quote", (...values) => values.filter((value) => value !== null && value !== undefined).map((value) => JSON.stringify(sprigStringValue(value))).join(" "));
  add("squote", (...values) => values.filter((value) => value !== null && value !== undefined).map((value) => `'${formatTemplateValue(value)}'`).join(" "));
  add("cat", (...values) => values.filter((value) => value !== null && value !== undefined).map(formatTemplateValue).join(" "));
  add("html", (...values) => escapeHtml(goSprint(values)));
  add("js", (...values) => escapeJavaScriptString(goSprint(values)));
  add("urlquery", (...values) => escapeUrlQuery(goSprint(values)));
  add("default", (fallback, value) => isEmpty(value) ? fallback : value);
  add("required", (message, value) => {
    if ((value === null || value === undefined || value === "") && !lintMode) throw new Error(formatTemplateValue(message));
    return value ?? "";
  });
  add("fail", (message) => {
    if (lintMode) return "";
    throw new Error(formatTemplateValue(message));
  });

  add("toYaml", (value) => stringifyHelmYaml(value, false, false));
  add("mustToYaml", (value) => stringifyHelmYaml(value, false, true));
  add("toYamlPretty", (value) => stringifyHelmYaml(value, true, false));
  add("toToml", (value) => stringifyHelmToml(value, false));
  add("mustToToml", (value) => stringifyHelmToml(value, true));
  add("fromToml", (value) => {
    const source = formatRequiredTemplateString(value);
    try {
      return wrapTomlFloat64Numbers(parseToml(source, { integersAsBigInt: true }), source);
    }
    catch (error) { return { Error: error instanceof Error ? error.message : String(error) }; }
  });
  add("fromYaml", (value) => {
    const source = formatRequiredTemplateString(value);
    try {
      const parsed = parseYamlDocument(source, "template YAML", { preserveFloat64Numbers: true });
      if (parsed === null) return {};
      if (!isRecord(parsed)) throw new Error(goYamlUnmarshalTypeError(parsed, "map[string]interface {}"));
      return parsed;
    }
    catch (error) { return { Error: error instanceof Error ? error.message : String(error) }; }
  });
  add("fromYamlArray", (value) => {
    const source = formatRequiredTemplateString(value);
    try {
      const parsed = parseYamlDocument(source, "template YAML", { preserveFloat64Numbers: true });
      if (parsed === null) return [];
      if (!Array.isArray(parsed)) throw new Error(goYamlUnmarshalTypeError(parsed, "[]interface {}"));
      return parsed;
    } catch (error) { return [error instanceof Error ? error.message : String(error)]; }
  });
  add("toJson", (value) => serializeJson(value, false, true, false));
  add("mustToJson", (value) => serializeJson(value, false, true, true));
  add("toPrettyJson", (value) => serializeJson(value, true, true, false));
  add("mustToPrettyJson", (value) => serializeJson(value, true, true, true));
  add("toRawJson", (value) => serializeJson(value, false, false, true));
  add("mustToRawJson", (value) => serializeJson(value, false, false, true));
  add("fromJson", (value) => parseJsonOrError(formatRequiredTemplateString(value), false));
  add("mustFromJson", (value) => wrapJsonFloat64Numbers(JSON.parse(formatRequiredTemplateString(value)) as unknown));
  add("fromJsonArray", (value) => parseJsonOrError(formatRequiredTemplateString(value), true));

  add("indent", (width, value) => indent(requireTemplateIntegerArgument(width), formatRequiredTemplateString(value), false));
  add("nindent", (width, value) => indent(requireTemplateIntegerArgument(width), formatRequiredTemplateString(value), true));
  add("trim", (value) => trimUnicodeSpace(formatRequiredTemplateString(value)));
  add("trimAll", (cutset, value) => trimCharacters(formatRequiredTemplateString(value), formatRequiredTemplateString(cutset)));
  add("trimPrefix", (prefix, value) => formatRequiredTemplateString(value).startsWith(formatRequiredTemplateString(prefix))
    ? formatRequiredTemplateString(value).slice(formatRequiredTemplateString(prefix).length) : formatRequiredTemplateString(value));
  add("trimSuffix", (suffix, value) => formatRequiredTemplateString(suffix).length > 0 && formatRequiredTemplateString(value).endsWith(formatRequiredTemplateString(suffix))
    ? formatRequiredTemplateString(value).slice(0, -formatRequiredTemplateString(suffix).length) : formatRequiredTemplateString(value));
  add("upper", (value) => goUnicodeCase(formatRequiredTemplateString(value), "upper"));
  add("lower", (value) => goUnicodeCase(formatRequiredTemplateString(value), "lower"));
  add("title", (value) => sprigTitle(formatRequiredTemplateString(value)));
  add("untitle", (value) => sprigUntitle(formatRequiredTemplateString(value)));
  add("repeat", (count, value) => {
    const repeatCount = requireTemplateIntegerArgument(count);
    if (repeatCount < 0) throw new Error("strings: negative Repeat count");
    return formatRequiredTemplateString(value).repeat(repeatCount);
  });
  add("replace", (oldValue, newValue, value) => replaceSprigString(requireTemplateStringArgument(oldValue), requireTemplateStringArgument(newValue), requireTemplateStringArgument(value)));
  add("contains", (needle, value) => formatRequiredTemplateString(value).includes(formatRequiredTemplateString(needle)));
  add("nospace", (value) => deleteSprigWhitespace(formatRequiredTemplateString(value)));
  add("hasPrefix", (prefix, value) => formatRequiredTemplateString(value).startsWith(formatRequiredTemplateString(prefix)));
  add("hasSuffix", (suffix, value) => formatRequiredTemplateString(value).endsWith(formatRequiredTemplateString(suffix)));
  add("trunc", (length, value) => truncate(requireTemplateIntegerArgument(length), requireTemplateStringArgument(value)));
  add("substr", (start, end, value) => substring(requireTemplateIntegerArgument(start), requireTemplateIntegerArgument(end), requireTemplateStringArgument(value)));
  add("abbrev", (width, value) => abbreviate(requireTemplateIntegerArgument(width), requireTemplateStringArgument(value)));
  add("abbrevboth", (offset, width, value) => abbreviateBoth(requireTemplateIntegerArgument(offset), requireTemplateIntegerArgument(width), requireTemplateStringArgument(value)));
  add("snakecase", (value) => wordCase(formatRequiredTemplateString(value), "_"));
  add("kebabcase", (value) => wordCase(formatRequiredTemplateString(value), "-"));
  add("camelcase", (value) => sprigCamelCase(formatRequiredTemplateString(value), true));
  add("swapcase", (value) => sprigSwapCase(formatRequiredTemplateString(value)));
  add("initials", (value) => sprigInitials(formatRequiredTemplateString(value)));
  add("wrap", (width, value) => wrapText(requireTemplateIntegerArgument(width), requireTemplateStringArgument(value), "\n", false));
  add("wrapWith", (width, separator, value) => wrapText(requireTemplateIntegerArgument(width), requireTemplateStringArgument(value), requireTemplateStringArgument(separator), true));
  add("plural", (singular, plural, count) => requireTemplateIntegerArgument(count) === 1 ? requireTemplateStringArgument(singular) : requireTemplateStringArgument(plural));

  add("list", (...values) => values);
  add("tuple", (...values) => values);
  add("trimall", (cutset, value) => trimCharacters(formatRequiredTemplateString(value), formatRequiredTemplateString(cutset)));
  add("join", (separator, value) => {
    if (value === null || value === undefined) return "";
    const values = Array.isArray(value) ? value : [value];
    return values.filter((item) => item !== null && item !== undefined).map(formatTemplateValue).join(formatRequiredTemplateString(separator));
  });
  add("splitList", (separator, value) => splitString(formatRequiredTemplateString(value), formatRequiredTemplateString(separator)));
  add("split", (separator, value) => splitPartsMap(formatRequiredTemplateString(value), formatRequiredTemplateString(separator)));
  add("splitn", (separator, count, value) => splitPartsMap(formatRequiredTemplateString(value), formatRequiredTemplateString(separator), requireTemplateIntegerArgument(count)));
  add("first", (value) => requireList(value, "first")[0] ?? null);
  add("mustFirst", (value) => requireList(value, "mustFirst")[0] ?? null);
  add("last", (value) => requireList(value, "last").at(-1) ?? null);
  add("mustLast", (value) => requireList(value, "mustLast").at(-1) ?? null);
  add("rest", (value) => {
    const values = requireList(value, "rest");
    return values.length === 0 ? null : values.slice(1);
  });
  add("mustRest", (value) => {
    const values = requireList(value, "mustRest");
    return values.length === 0 ? null : values.slice(1);
  });
  add("initial", (value) => {
    const values = requireList(value, "initial");
    return values.length === 0 ? null : values.slice(0, -1);
  });
  add("mustInitial", (value) => {
    const values = requireList(value, "mustInitial");
    return values.length === 0 ? null : values.slice(0, -1);
  });
  add("append", (value, ...items) => [...requireList(value, "append"), ...items]);
  add("mustAppend", (value, ...items) => [...requireList(value, "mustAppend"), ...items]);
  add("push", (value, item) => [...requireList(value, "push"), item]);
  add("mustPush", (value, item) => [...requireList(value, "mustPush"), item]);
  add("prepend", (value, ...items) => [...items, ...requireList(value, "prepend")]);
  add("mustPrepend", (value, ...items) => [...items, ...requireList(value, "mustPrepend")]);
  add("concat", (...values) => values.flatMap((value) => requireList(value, "concat")));
  add("reverse", (value) => [...requireList(value, "reverse")].reverse());
  add("mustReverse", (value) => requireList(value, "mustReverse").reverse());
  add("uniq", (value) => uniqueList(value, "uniq"));
  add("mustUniq", (value) => uniqueList(value, "mustUniq"));
  add("compact", (value) => compactList(value, "compact"));
  add("mustCompact", (value) => compactList(value, "mustCompact"));
  add("without", (value, ...excluded) => requireList(value, "without").filter((item) => !excluded.some((candidate) => deepEqual(item, candidate))));
  add("mustWithout", (value, ...excluded) => requireList(value, "mustWithout").filter((item) => !excluded.some((candidate) => deepEqual(item, candidate))));
  add("chunk", (size, value) => {
    const width = requireTemplateIntegerArgument(size);
    if (width <= 0) throw new Error("chunk size must be greater than zero");
    const values = requireList(value, "chunk");
    const chunks: unknown[][] = [];
    for (let index = 0; index < values.length; index += width) chunks.push(values.slice(index, index + width));
    return chunks;
  });
  add("mustChunk", (size, value) => {
    const width = requireTemplateIntegerArgument(size);
    if (width <= 0) throw new Error("mustChunk size must be greater than zero");
    const values = requireList(value, "mustChunk");
    const chunks: unknown[][] = [];
    for (let index = 0; index < values.length; index += width) chunks.push(values.slice(index, index + width));
    return chunks;
  });
  add("slice", (value, ...indices) => {
    return sprigSlice(value, indices);
  });
  add("mustSlice", (value, ...indices) => {
    return sprigSlice(value, indices);
  });
  add("sortAlpha", (value) => sprigStringList(value));
  add("has", (needle, value) => value === null || value === undefined ? false : requireList(value, "has").some((item) => deepEqual(item, needle)));
  add("mustHas", (needle, value) => value === null || value === undefined ? false : requireList(value, "mustHas").some((item) => deepEqual(item, needle)));
  add("until", (count) => {
    const end = requireTemplateIntegerArgument(count);
    const length = checkedNonnegativeInteger(Math.abs(end), "until count");
    const step = end < 0 ? -1 : 1;
    return Array.from({ length }, (_value, index) => index * step);
  });
  add("untilStep", (start, stop, step) => {
    const result: number[] = [];
    const from = requireTemplateIntegerArgument(start);
    const end = requireTemplateIntegerArgument(stop);
    const increment = requireTemplateIntegerArgument(step);
    if (increment === 0) return result;
    for (let value = from; increment > 0 ? value < end : value > end; value += increment) {
      result.push(value);
    }
    return result;
  });
  add("seq", (...values) => sequenceRange(values.map(requireTemplateIntegerArgument)).join(" "));
  add("randInt", (minimum, maximum) => randomInt(requireTemplateIntegerArgument(minimum), requireTemplateIntegerArgument(maximum)));
  add("randAlphaNum", (length) => randomString(length, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"));
  add("randAlpha", (length) => randomString(length, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"));
  add("randNumeric", (length) => randomString(length, "0123456789"));
  add("randAscii", (length) => randomString(length, " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~"));
  add("shuffle", (value) => shuffleString(formatRequiredTemplateString(value)));

  add("dict", (...values) => makeDictionary(values));
  add("get", (value, key) => {
    const mapping = requireTemplateMapArgument(value);
    const field = formatRequiredTemplateString(key);
    return mapping && Object.hasOwn(mapping, field) ? mapping[field] : "";
  });
  add("dig", (...values) => digValue(values));
  add("hasKey", (value, key) => {
    const mapping = requireTemplateMapArgument(value);
    return mapping !== undefined && Object.hasOwn(mapping, formatRequiredTemplateString(key));
  });
  add("keys", (...values) => values.flatMap((value) => {
    const mapping = requireTemplateMapArgument(value);
    return mapping === undefined ? [] : Object.keys(mapping);
  }).sort(compareUtf8));
  add("values", (value) => {
    const mapping = requireTemplateMapArgument(value);
    return mapping === undefined ? [] : Object.keys(mapping).sort(compareUtf8).map((key) => mapping[key]);
  });
  add("pluck", (key, ...values) => {
    const field = formatRequiredTemplateString(key);
    return values.flatMap((value) => {
      const mapping = requireTemplateMapArgument(value);
      return mapping !== undefined && Object.hasOwn(mapping, field) ? [mapping[field]] : [];
    });
  });
  add("set", (value, key, item) => {
    const mapping = requireTemplateMapArgument(value);
    if (mapping === undefined) throw new Error("assignment to entry in nil map");
    mapping[formatRequiredTemplateString(key)] = item;
    return mapping;
  });
  add("unset", (value, key) => {
    const mapping = requireTemplateMapArgument(value);
    if (mapping === undefined) return {};
    delete mapping[formatRequiredTemplateString(key)];
    return mapping;
  });
  add("pick", (value, ...keys) => {
    const mapping = requireTemplateMapArgument(value);
    if (mapping === undefined) return {};
    const selected = keys.map(formatRequiredTemplateString).filter((key) => Object.hasOwn(mapping, key));
    return Object.fromEntries(selected.map((key) => [key, mapping[key]]));
  });
  add("omit", (value, ...keys) => {
    const mapping = requireTemplateMapArgument(value);
    if (mapping === undefined) return {};
    const omitted = new Set(keys.map(formatRequiredTemplateString));
    return Object.fromEntries(Object.entries(mapping).filter(([key]) => !omitted.has(key)));
  });
  add("merge", (...values) => mergeMaps(values, false));
  add("mergeOverwrite", (...values) => mergeMaps(values, true));
  add("mustMerge", (...values) => mergeMaps(values, false));
  add("mustMergeOverwrite", (...values) => mergeMaps(values, true));
  add("deepCopy", (value) => cloneTemplateValue(value));
  add("mustDeepCopy", (value) => cloneTemplateValue(value));
  add("deepEqual", (left, right) => deepEqual(left, right));

  add("add", (...values) => BigInt.asIntN(64, values.reduce<bigint>((total, value) => total + sprigInt64(value), 0n)));
  add("add1", (value) => BigInt.asIntN(64, sprigInt64(value) + 1n));
  add("sub", (left, right) => BigInt.asIntN(64, sprigInt64(left) - sprigInt64(right)));
  add("mul", (left, ...values) => BigInt.asIntN(64, values.reduce<bigint>((total, value) => total * sprigInt64(value), sprigInt64(left))));
  add("div", (left, right) => BigInt.asIntN(64, sprigInt64(left) / sprigInt64(right)));
  add("mod", (left, right) => BigInt.asIntN(64, sprigInt64(left) % sprigInt64(right)));
  add("max", (...values) => values.map(sprigInt64).reduce((maximum, value) => value > maximum ? value : maximum));
  add("min", (...values) => values.map(sprigInt64).reduce((minimum, value) => value < minimum ? value : minimum));
  add("biggest", (...values) => values.map(sprigInt64).reduce((maximum, value) => value > maximum ? value : maximum));
  add("add1f", (value) => decimalResult(decimalAdd(decimalFromNumber(sprigFloat64(value)), decimalFromNumber(1))));
  add("addf", (...values) => decimalResult(values.reduce<SprigDecimal>((total, value) => decimalAdd(total, decimalFromNumber(sprigFloat64(value))), decimalFromNumber(0))));
  add("subf", (left, ...values) => decimalResult(values.reduce<SprigDecimal>((total, value) => decimalSubtract(total, decimalFromNumber(sprigFloat64(value))), decimalFromNumber(sprigFloat64(left)))));
  add("mulf", (...values) => decimalResult(values.reduce<SprigDecimal>((total, value) => decimalMultiply(total, decimalFromNumber(sprigFloat64(value))), decimalFromNumber(1))));
  add("divf", (left, ...values) => decimalResult(values.reduce<SprigDecimal>((total, value) => decimalDivide(total, decimalFromNumber(sprigFloat64(value))), decimalFromNumber(sprigFloat64(left)))));
  add("maxf", (...values) => new GoFloatValue(Math.max(...values.map(sprigFloat64))));
  add("minf", (...values) => new GoFloatValue(Math.min(...values.map(sprigFloat64))));
  add("ceil", (value) => new GoFloatValue(Math.ceil(sprigFloat64(value))));
  add("floor", (value) => new GoFloatValue(Math.floor(sprigFloat64(value))));
  add("round", (value, precision, ...roundOptions) => {
    const exponent = requireTemplateIntegerArgument(precision);
    const roundOn = roundOptions.length > 0 ? requireTemplateFloat64Argument(roundOptions[0]) : 0.5;
    for (const option of roundOptions.slice(1)) requireTemplateFloat64Argument(option);
    const power = 10 ** exponent;
    const scaled = sprigFloat64(value) * power;
    const fraction = scaled - Math.trunc(scaled);
    return new GoFloatValue((fraction >= Number(roundOn) ? Math.ceil(scaled) : Math.floor(scaled)) / power);
  });
  add("float64", (value) => new GoFloatValue(sprigFloat64(value)));
  add("int", (value) => new GoIntValue(sprigInt64(value)));
  add("int64", (value) => sprigInt64(value));
  add("atoi", (value) => new GoIntValue(parseSprigInteger(formatRequiredTemplateString(value), 10) ?? 0n));
  add("toString", (value) => formatTemplateValue(value));
  add("toStrings", (value) => sequence(value).map(formatTemplateValue));
  add("toDecimal", (value) => parseSprigInteger(formatTemplateValue(value), 8) ?? 0n);
  add("ternary", (truthyValue, falseyValue, condition) => requireTemplateBooleanArgument(condition) ? truthyValue : falseyValue);
  add("coalesce", (...values) => values.find((value) => !isEmpty(value)) ?? "");
  add("all", (...values) => values.every(isTruthy));
  add("any", (...values) => values.some(isTruthy));
  add("empty", (value) => isEmpty(value));
  add("typeOf", (value) => templateTypeOf(value));
  add("kindOf", (value) => templateKindOf(value));
  add("typeIs", (type, value) => formatRequiredTemplateString(type) === templateTypeOf(value));
  add("kindIs", (kind, value) => formatRequiredTemplateString(kind) === templateKindOf(value));
  add("typeIsLike", (type, value) => templateTypeOf(value) === formatRequiredTemplateString(type) || templateTypeOf(value) === `*${formatRequiredTemplateString(type)}`);

  add("b64enc", (value) => templateStringBytes(requireTemplateStringArgument(value)).toString("base64"));
  add("b64dec", (value) => decodeSprigBase64(templateStringBytes(requireTemplateStringArgument(value))));
  add("b32enc", (value) => encodeBase32(formatRequiredTemplateString(value)));
  add("b32dec", (value) => decodeBase32(formatRequiredTemplateString(value)));
  add("sha256sum", (value) => createHash("sha256").update(formatRequiredTemplateString(value)).digest("hex"));
  add("sha1sum", (value) => createHash("sha1").update(formatRequiredTemplateString(value)).digest("hex"));
  add("sha512sum", (value) => createHash("sha512").update(formatRequiredTemplateString(value)).digest("hex"));
  add("adler32sum", (value) => adler32(formatRequiredTemplateString(value)));
  add("bcrypt", (value) => bcryptTemplate(formatRequiredTemplateString(value)));
  add("htpasswd", (username, password) => htpasswdTemplate(formatRequiredTemplateString(username), formatRequiredTemplateString(password)));
  add("derivePassword", (counter, passwordType, password, user, site) => deriveSprigPassword(
    requireTemplateUint32Argument(counter),
    formatRequiredTemplateString(passwordType),
    formatRequiredTemplateString(password),
    formatRequiredTemplateString(user),
    formatRequiredTemplateString(site),
  ));
  add("randBytes", (count) => randomBytesTemplate(requireTemplateIntegerArgument(count)));
  add("encryptAES", (password, plaintext) => encryptTemplateAes(formatRequiredTemplateString(password), formatRequiredTemplateString(plaintext)));
  add("decryptAES", (password, ciphertext) => decryptTemplateAes(formatRequiredTemplateString(password), formatRequiredTemplateString(ciphertext)));
  add("genPrivateKey", (type = "") => generateHelmPrivateKey(formatRequiredTemplateString(type)));
  add("genCA", (commonName, daysValid) => generateTemplateCertificate(
    formatRequiredTemplateString(commonName), [], [], requireTemplateIntegerArgument(daysValid), true,
  ));
  add("genCAWithKey", (commonName, daysValid, privateKey) => generateTemplateCertificate(
    formatRequiredTemplateString(commonName), [], [], requireTemplateIntegerArgument(daysValid), true, formatRequiredTemplateString(privateKey),
  ));
  add("genSelfSignedCert", (commonName, ipAddresses, dnsNames, daysValid) => generateTemplateCertificate(
    formatRequiredTemplateString(commonName), ipAddresses, dnsNames, requireTemplateIntegerArgument(daysValid), false,
  ));
  add("genSelfSignedCertWithKey", (commonName, ipAddresses, dnsNames, daysValid, privateKey) => generateTemplateCertificate(
    formatRequiredTemplateString(commonName), ipAddresses, dnsNames, requireTemplateIntegerArgument(daysValid), false, formatRequiredTemplateString(privateKey),
  ));
  add("genSignedCert", (commonName, ipAddresses, dnsNames, daysValid, ca) => generateTemplateCertificate(
    formatRequiredTemplateString(commonName), ipAddresses, dnsNames, requireTemplateIntegerArgument(daysValid), false, undefined, requireTemplateCertificate(ca),
  ));
  add("genSignedCertWithKey", (commonName, ipAddresses, dnsNames, daysValid, ca, privateKey) => generateTemplateCertificate(
    formatRequiredTemplateString(commonName), ipAddresses, dnsNames, requireTemplateIntegerArgument(daysValid), false, formatRequiredTemplateString(privateKey), requireTemplateCertificate(ca),
  ));
  add("buildCustomCert", (certificate, privateKey) => buildCustomTemplateCertificate(formatRequiredTemplateString(certificate), formatRequiredTemplateString(privateKey)));
  add("uuidv4", () => globalThis.crypto.randomUUID());
  add("regexMatch", (pattern, value) => {
    const source = formatRequiredTemplateString(pattern);
    const input = formatRequiredTemplateString(value);
    try { return RE2JS.compile(source).test(input); }
    catch { return false; }
  });
  add("mustRegexMatch", (pattern, value) => RE2JS.compile(formatRequiredTemplateString(pattern)).test(formatRequiredTemplateString(value)));
  add("regexFindAll", (pattern, value, count) => regexFindAll(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value), requireTemplateIntegerArgument(count)));
  add("mustRegexFindAll", (pattern, value, count) => regexFindAll(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value), requireTemplateIntegerArgument(count)));
  add("regexFind", (pattern, value) => regexFind(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value)));
  add("mustRegexFind", (pattern, value) => regexFind(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value)));
  add("regexReplaceAll", (pattern, value, replacement) => regexReplaceAll(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value), formatRequiredTemplateString(replacement), false));
  add("mustRegexReplaceAll", (pattern, value, replacement) => regexReplaceAll(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value), formatRequiredTemplateString(replacement), false));
  add("regexReplaceAllLiteral", (pattern, value, replacement) => regexReplaceAll(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value), formatRequiredTemplateString(replacement), true));
  add("mustRegexReplaceAllLiteral", (pattern, value, replacement) => regexReplaceAll(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value), formatRequiredTemplateString(replacement), true));
  add("regexSplit", (pattern, value, count) => regexSplit(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value), requireTemplateIntegerArgument(count)));
  add("mustRegexSplit", (pattern, value, count) => regexSplit(formatRequiredTemplateString(pattern), formatRequiredTemplateString(value), requireTemplateIntegerArgument(count)));
  add("regexQuoteMeta", (value) => quoteRegexMeta(formatRequiredTemplateString(value)));

  add("semver", (value) => {
    const source = formatRequiredTemplateString(value);
    return createGoSemver(source);
  });
  add("semverCompare", (constraint, version) => {
    const range = formatRequiredTemplateString(constraint);
    if (!validHelmConstraint(range)) throw new Error(`improper constraint: ${JSON.stringify(range)}`);
    const normalizedVersion = parseHelmVersion(formatRequiredTemplateString(version));
    if (normalizedVersion === undefined) throw new Error("invalid semantic version");
    return satisfiesHelmVersion(normalizedVersion, range);
  });
  add("now", () => new Date());
  add("toDate", (layout, value) => parseGoDate(formatRequiredTemplateString(layout), formatRequiredTemplateString(value), false));
  add("mustToDate", (layout, value) => parseGoDate(formatRequiredTemplateString(layout), formatRequiredTemplateString(value), true));
  add("date", (layout, value) => formatGoDate(formatRequiredTemplateString(layout), value));
  add("dateInZone", (layout, value, zone) => formatGoDate(formatRequiredTemplateString(layout), value, formatRequiredTemplateString(zone)));
  add("date_in_zone", (layout, value, zone) => formatGoDate(formatRequiredTemplateString(layout), value, formatRequiredTemplateString(zone)));
  add("dateModify", (duration, value) => modifyDate(formatRequiredTemplateString(duration), value, false));
  add("mustDateModify", (duration, value) => modifyDate(formatRequiredTemplateString(duration), value, true));
  add("date_modify", (duration, value) => modifyDate(formatRequiredTemplateString(duration), value, false));
  add("must_date_modify", (duration, value) => modifyDate(formatRequiredTemplateString(duration), value, true));
  add("htmlDate", (value) => formatGoDate("2006-01-02", value));
  add("htmlDateInZone", (value, zone) => formatGoDate("2006-01-02", value, formatRequiredTemplateString(zone)));
  add("duration", (value) => formatGoDurationNanoseconds(sprigDurationSeconds(value)));
  add("durationRound", (value) => formatSprigDurationRound(value));
  add("mustToDuration", (value) => new GoDurationValue(requireGoDurationNanoseconds(value)));
  add("durationSeconds", (value) => durationSeconds(value));
  add("durationMilliseconds", (value) => durationIntegerResult(requireGoDurationNanoseconds(value, false) / 1_000_000n));
  add("durationMicroseconds", (value) => durationIntegerResult(requireGoDurationNanoseconds(value, false) / 1_000n));
  add("durationNanoseconds", (value) => durationIntegerResult(requireGoDurationNanoseconds(value, false)));
  add("durationMinutes", (value) => durationSeconds(value) / 60);
  add("durationHours", (value) => durationSeconds(value) / 3600);
  add("durationDays", (value) => durationSeconds(value) / 86400);
  add("durationWeeks", (value) => durationSeconds(value) / 604800);
  add("durationRoundTo", (value, multiplier) => new GoDurationValue(roundGoDuration(
    requireGoDurationNanoseconds(value, false),
    requireGoDurationNanoseconds(multiplier, false),
  )));
  add("durationTruncateTo", (value, multiplier) => new GoDurationValue(truncateGoDuration(
    requireGoDurationNanoseconds(value, false),
    requireGoDurationNanoseconds(multiplier, false),
  )));
  add("unixEpoch", (value) => Math.floor(requireTemplateTimeArgument(value).getTime() / 1000).toString());
  add("ago", (value) => formatAgo(toJsDate(value)));
  add("getHostByName", (host) => {
    formatRequiredTemplateString(host);
    return "";
  });
  add("lookup", (...args) => {
    if (args.length !== 4) throw new Error(`wrong number of args for lookup: want 4 got ${args.length}`);
    return {};
  });
  add("urlParse", (value) => parseTemplateUrl(formatRequiredTemplateString(value)));
  add("urlJoin", (value) => joinTemplateUrl(value));

  add("base", (value) => pathBase(formatRequiredTemplateString(value)));
  add("dir", (value) => nodePath.posix.dirname(formatRequiredTemplateString(value)));
  add("clean", (value) => cleanPath(formatRequiredTemplateString(value), nodePath.posix));
  add("ext", (value) => pathExtension(formatRequiredTemplateString(value)));
  add("isAbs", (value) => nodePath.posix.isAbsolute(formatRequiredTemplateString(value)));
  add("osBase", (value) => nodePath.basename(formatRequiredTemplateString(value)) || ".");
  add("osDir", (value) => nodePath.dirname(formatRequiredTemplateString(value)));
  add("osClean", (value) => cleanPath(formatRequiredTemplateString(value), nodePath));
  add("osExt", (value) => nodePath.extname(formatRequiredTemplateString(value)));
  add("osIsAbs", (value) => nodePath.isAbsolute(formatRequiredTemplateString(value)));

  return functions;
}

export function stringifyHelmYaml(value: unknown, pretty = false, must = true): string {
  try {
    const cycleType = findTemplateSerializationCycle(value);
    if (cycleType !== undefined) throw new Error(`error marshaling into JSON: json: unsupported value: encountered a cycle via ${cycleType}`);
    const normalized = normalizeTemplateYamlValue(value === undefined ? null : value, pretty);
    if (typeof normalized === "string" && normalized.includes("\n") &&
      !/[ \t](?:\n|$)|[\u0000-\u0009\u000b-\u001f\u007f]/u.test(normalized)) {
      const chomp = normalized.endsWith("\n\n") || /^\n+$/u.test(normalized)
        ? "+"
        : normalized.endsWith("\n")
          ? ""
          : "-";
      const indent = /^[ \t]/u.test(normalized) || normalized.startsWith("\n") ? "2" : "";
      const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
      return `|${indent}${chomp}\n${body.split("\n").map((line) => line === "" ? "" : `  ${line}`).join("\n")}`;
    }
    const serialized = stringifyYaml(prepareHelmYamlScalars(normalized), {
      version: "1.1",
      sortMapEntries: !pretty,
      indentSeq: pretty,
      lineWidth: 0,
    }).replace(/\n$/u, "");
    return restoreHelmYamlLiteralSpaces(serialized);
  } catch (error) {
    if (must) throw error;
    return "";
  }
}

function prepareHelmYamlScalars(value: unknown): unknown {
  if (typeof value === "string") {
    if (value.includes("\n") && /[ \t](?:\n|$)|[\u0000-\u0009\u000b-\u001f\u007f]/u.test(value)) {
      const scalar = new Scalar(value);
      scalar.type = Scalar.QUOTE_DOUBLE;
      return scalar;
    }
    if (/[\u0000-\u0009\u000b-\u001f]/u.test(value)) {
      const scalar = new Scalar(value);
      scalar.type = Scalar.QUOTE_DOUBLE;
      return scalar;
    }
    if (value.startsWith(" ") || value.endsWith(" ")) {
      const scalar = new Scalar(value);
      scalar.type = Scalar.QUOTE_SINGLE;
      return scalar;
    }
    const needsQuotes = /^(?:[-?:](?:\s|$)|[\[\]{},#&*!|>'"%@`]|---(?:\s|$)|\.\.\.(?:\s|$))|:\s|:$|\s#/u.test(value);
    if (needsQuotes && !/[\u0000-\u001f\u007f]/u.test(value)) {
      const scalar = new Scalar(value);
      scalar.type = Scalar.QUOTE_SINGLE;
      return scalar;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(prepareHelmYamlScalars);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, prepareHelmYamlScalars(item)]));
  return value;
}

function restoreHelmYamlLiteralSpaces(source: string): string {
  let result = "";
  let insideSingleQuoted = false;
  let insideDoubleQuoted = false;
  for (let index = 0; index < source.length;) {
    const character = source[index];
    if (character === "\\" && insideDoubleQuoted) {
      let end = index;
      while (source[end] === "\\") end += 1;
      const slashCount = end - index;
      const nextCharacter = source[end];
      if (nextCharacter === " " && slashCount % 2 === 1) {
        result += "\\".repeat(slashCount - 1) + " ";
        index = end + 1;
        continue;
      }
      result += "\\".repeat(slashCount);
      if (nextCharacter === "x" && slashCount % 2 === 1 && /^[\da-f]{2}$/iu.test(source.slice(end + 1, end + 3))) {
        result += `x${source.slice(end + 1, end + 3).toUpperCase()}`;
        index = end + 3;
        continue;
      }
      if (nextCharacter === "\"" && slashCount % 2 === 1) {
        result += "\"";
        index = end + 1;
        continue;
      }
      index = end;
      continue;
    }
    if (insideSingleQuoted && character === "'") {
      if (source[index + 1] === "'") {
        result += "''";
        index += 2;
        continue;
      }
      insideSingleQuoted = false;
    } else if (!insideSingleQuoted && character === "\"") {
      insideDoubleQuoted = !insideDoubleQuoted;
    } else if (!insideDoubleQuoted && character === "'") {
      const previousCharacter = source[index - 1];
      if (index === 0 || (previousCharacter !== undefined && /[\s:,\[\]{}]/u.test(previousCharacter))) {
        insideSingleQuoted = true;
      }
    }
    result += character;
    index += 1;
  }
  return result;
}

function stringifyHelmToml(value: unknown, must: boolean): string {
  try {
    const cycleType = findTemplateSerializationCycle(value);
    if (cycleType !== undefined) throw new Error(`TOML cannot serialize a cyclic value of type ${cycleType}`);
    return formatHelmToml(stringifyToml(sortTomlValue(value)));
  } catch (error) {
    if (must) throw error;
    return error instanceof Error ? error.message : String(error);
  }
}

function sortTomlValue(value: unknown): unknown {
  if (value instanceof GoStringLiteralValue) return value.toString();
  if (value instanceof GoUint8Value) return value.value;
  if (value instanceof GoFloatValue) return value.value;
  if (value instanceof Number) return value.valueOf();
  if (value instanceof GoIntValue) return value.value;
  if (value instanceof GoDurationValue) return value.nanoseconds;
  if (value instanceof GoInt64Value) return value.value;
  if (Array.isArray(value)) return value.map(sortTomlValue);
  if (!isRecord(value) || value instanceof Date || Buffer.isBuffer(value) || value instanceof Map || value instanceof Set) return value;
  return Object.fromEntries(Object.keys(value).sort(compareUtf8).map((key) => [key, sortTomlValue(value[key])]));
}

function formatHelmToml(value: string): string {
  const lines = compactTomlArraySpacing(value).split("\n");
  let inTable = false;
  return lines.map((line) => {
    if (/^\s*\[{1,2}.*\]{1,2}\s*$/u.test(line)) {
      inTable = true;
      return line;
    }
    if (inTable && line.trim() !== "" && !line.trimStart().startsWith("#")) return `  ${line}`;
    return line;
  }).join("\n");
}

function compactTomlArraySpacing(value: string): string {
  const lines = value.split("\n");
  let quote: "basic" | "literal" | undefined;
  let multilineQuote = false;
  let escaped = false;
  return lines.map((line) => {
    const isTableHeader = quote === undefined && /^\s*\[{1,2}.*\]{1,2}\s*$/u.test(line);
    let output = "";
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index] ?? "";
      if (quote !== undefined) {
        output += character;
        if (quote === "basic" && escaped) {
          escaped = false;
          continue;
        }
        if (quote === "basic" && character === "\\") {
          escaped = true;
          continue;
        }
        if (multilineQuote) {
          if (character === (quote === "basic" ? "\"" : "'") && line.slice(index, index + 3) === character.repeat(3)) {
            output += line.slice(index + 1, index + 3);
            index += 2;
            quote = undefined;
            multilineQuote = false;
          }
        } else if (character === (quote === "basic" ? "\"" : "'")) quote = undefined;
        continue;
      }
      if (character === "\"" || character === "'") {
        const basic = character === "\"";
        const isMultiline = line.slice(index, index + 3) === character.repeat(3);
        output += isMultiline ? character.repeat(3) : character;
        if (isMultiline) index += 2;
        quote = basic ? "basic" : "literal";
        multilineQuote = isMultiline;
        continue;
      }
      if (!isTableHeader && character === "[") {
        output += character;
        while (line[index + 1] === " " || line[index + 1] === "\t") index += 1;
        continue;
      }
      if (!isTableHeader && character === "]") output = output.replace(/[ \t]+$/u, "");
      output += character;
    }
    return output;
  }).join("\n");
}

function normalizeTemplateYamlValue(value: unknown, pretty = false): unknown {
  if (isGoSemver(value)) return value[goSemverNormalized];
  if (value instanceof GoSprigCertificateValue) return { Cert: value.Cert, Key: value.Key };
  if (value instanceof GoStringLiteralValue) return value.toString();
  if (value instanceof GoUint8Value) return value.value;
  if (value instanceof GoFloatValue) return value.value;
  if (value instanceof Number) return value.valueOf();
  if (value instanceof GoIntValue) return value.value;
  if (value instanceof GoDurationValue) return value.nanoseconds;
  if (value instanceof GoInt64Value) return value.value;
  if (Buffer.isBuffer(value)) return value.toString("base64");
  if (Array.isArray(value)) return value.map((item) => normalizeTemplateYamlValue(item, pretty));
  if (isRecord(value)) {
    const fields = (value as GoStructSerializable)[goStructFields];
    if (fields !== undefined) {
      return Object.fromEntries(fields.flatMap(([sourceField, jsonField, yamlField, jsonOmitEmpty]) => {
        if (!Object.hasOwn(value, sourceField)) return [];
        const fieldValue = value[sourceField];
        if (!pretty && jsonOmitEmpty && isEmpty(fieldValue)) return [];
        return [[pretty ? yamlField : jsonField, normalizeTemplateYamlValue(fieldValue, pretty)]];
      }));
    }
    return Object.fromEntries(Object.keys(value).sort(compareUtf8).map((key) => [key, normalizeTemplateYamlValue(value[key], pretty)]));
  }
  return value;
}

function createGoSemver(source: string): GoSemverValue {
  const normalized = parseHelmVersion(source);
  const parsed = normalized === undefined ? null : semver.parse(normalized);
  if (!parsed) throw new Error("invalid semantic version");
  const value = {
    Major: parsed.major, Minor: parsed.minor, Patch: parsed.patch,
    Prerelease: parsed.prerelease.join("."), Metadata: parsed.build.join("."), Original: source,
    [goSemverNormalized]: parsed.version + (parsed.build.length ? `+${parsed.build.join(".")}` : ""),
  };
  Object.defineProperty(value, goSemverNormalized, { enumerable: false });
  return value;
}

function isGoSemver(value: unknown): value is GoSemverValue {
  return isRecord(value) && typeof (value as GoSemverValue)[goSemverNormalized] === "string";
}

function selectGoSemverField(value: GoSemverValue, field: string): unknown {
  if (Object.hasOwn(value, field)) return value[field];
  const version = value[goSemverNormalized];
  if (field === "String") return version;
  const comparisons: Record<string, (comparison: number) => unknown> = {
    Compare: (comparison) => comparison, Equal: (comparison) => comparison === 0,
    LessThan: (comparison) => comparison < 0, LessThanEqual: (comparison) => comparison <= 0,
    GreaterThan: (comparison) => comparison > 0, GreaterThanEqual: (comparison) => comparison >= 0,
  };
  if (Object.hasOwn(comparisons, field)) return ((args: unknown[]) => {
    const other = args[0];
    if (args.length !== 1 || !isGoSemver(other)) throw new Error("expected a semantic version");
    return comparisons[field]!(semver.compare(version, other[goSemverNormalized]));
  }) satisfies Callable;
  return undefined;
}

function selectGoDateField(value: Date, field: string): unknown {
  if (!Number.isFinite(value.getTime())) return undefined;
  const fields = getGoTimeFields(value);
  const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const simple: Record<string, unknown> = {
    Year: fields.year, Month: months[fields.month - 1], Day: fields.day, Weekday: weekdays[fields.weekday],
    Hour: fields.hour, Minute: fields.minute, Second: fields.second, Nanosecond: fields.nanosecond,
    Unix: Math.floor(value.getTime() / 1000), UnixMilli: value.getTime(),
    IsZero: fields.year === 1 && fields.month === 1 && fields.day === 1 && fields.hour === 0 && fields.minute === 0 && fields.second === 0,
    UTC: goDateUTC(value), Local: new Date(value.getTime()),
    String: formatGoDate("2006-01-02 15:04:05.999999999 -0700 MST", value),
  };
  if (Object.hasOwn(simple, field)) return simple[field];
  if (field === "Format") return ((args: unknown[]) => {
    if (args.length !== 1) throw new Error("wrong number of args for Format");
    return formatGoDate(formatRequiredTemplateString(args[0]), value);
  }) satisfies Callable;
  return undefined;
}

function selectField(value: unknown, field: string, context: Context, strict: boolean): unknown {
  if (value === null || value === undefined) {
    if (context.root === null || context.root === undefined) return undefined;
    if (strict) throw new Error(`cannot evaluate field ${JSON.stringify(field)} on an empty value`);
    throw new Error(`nil pointer evaluating interface {}.${field}`);
  }
  if (value instanceof GoSprigCertificateValue) {
    if (field === "Cert" || field === "Key") return value[field];
    if (strict) throw new Error(`can't evaluate field ${JSON.stringify(field)} in type sprig.certificate`);
    return undefined;
  }
  if (value instanceof Date) {
    const result = selectGoDateField(value, field);
    if (result !== undefined || !strict) return result;
    throw new Error(`can't evaluate field ${JSON.stringify(field)} in type time.Time`);
  }
  if (isGoSemver(value)) return selectGoSemverField(value, field);
  if (isRecord(value)) {
    if (Object.hasOwn(value, field)) return value[field];
    const method = getObjectMethod(value, field, context);
    if (method) return method;
    if (strict) throw new Error(`map has no entry for key ${JSON.stringify(field)}`);
    return undefined;
  }
  if (Array.isArray(value)) {
    if (field === "length") return value.length;
    const method = getObjectMethod(value, field, context);
    if (method) return method;
  }
  if (typeof value === "string" && field === "length") return Buffer.byteLength(value, "utf8");
  if (value instanceof GoStringLiteralValue && field === "length") return value.bytes.length;
  if (strict) throw new Error(`cannot evaluate field ${JSON.stringify(field)} on ${describeType(value)}`);
  return undefined;
}

function getObjectMethod(value: unknown, field: string, context: Context): Callable | undefined {
  if (!isRecord(value) && !Array.isArray(value)) return undefined;
  const methods = (value as Record<string, unknown>).__templateMethods;
  if (!isRecord(methods)) return undefined;
  const method = Object.hasOwn(methods, field) ? methods[field] : undefined;
  return typeof method === "function"
    ? (args, currentContext) => (method as (args: unknown[], context: Context) => unknown)(args, currentContext)
    : undefined;
}

function findVariable(scope: Scope, name: string): unknown | typeof missingVariable {
  if (scope.values.has(name)) return scope.values.get(name);
  return scope.parent ? findVariable(scope.parent, name) : missingVariable;
}

function assignVariable(scope: Scope, name: string, value: unknown, operator: ":=" | "="): void {
  if (operator === ":=") {
    scope.values.set(name, value);
    return;
  }
  let current: Scope | undefined = scope;
  while (current) {
    if (current.values.has(name)) {
      current.values.set(name, value);
      return;
    }
    current = current.parent;
  }
  throw new Error(`undefined variable ${JSON.stringify(name)}`);
}

function assignDeclaration(scope: Scope, declaration: VariableDeclaration, values: unknown[]): void {
  declaration.names.forEach((name, index) => assignVariable(scope, name, values[index], declaration.operator));
}

function initializeRangeDeclaration(scope: Scope, declaration: VariableDeclaration | undefined, value: unknown): void {
  if (!declaration) return;
  for (const name of declaration.names) {
    if (declaration.operator === ":=") scope.values.set(name, value);
    else assignVariable(scope, name, value, "=");
  }
}

function rangeEntries(value: unknown, maxRangeIterations: number, variableCount: number): Iterable<[unknown, unknown]> & { readonly length: number } {
  if (Array.isArray(value)) return value.map((item, index) => [index, item]);
  if (value instanceof Map) return [...value.entries()].sort(([left], [right]) => compareUtf8(String(left), String(right)));
  if (isRecord(value)) return Object.keys(value).sort(compareUtf8).map((key) => [key, value[key]]);
  const integer = rangeIntegerValue(value);
  if (integer !== undefined) {
    if (variableCount > 1) throw new Error(`can't use ${formatTemplateValue(value)} to iterate over more than one variable`);
    if (integer <= 0n) return [];
    if (Number.isFinite(maxRangeIterations) && integer > BigInt(maxRangeIterations)) throw new Error(`template range exceeds ${maxRangeIterations} iterations`);
    return {
      length: Number(integer),
      *[Symbol.iterator](): Iterator<[unknown, unknown]> {
        for (let index = 0n; index < integer; index += 1n) {
          const item = value instanceof GoInt64Value || value instanceof GoDurationValue || typeof value === "bigint"
            ? new GoInt64Value(index)
            : value instanceof GoUint8Value ? new GoUint8Value(Number(index)) : new GoIntValue(index);
          yield [item, item];
        }
      },
    };
  }
  if (value === null || value === undefined) return [];
  throw new Error(`range can't iterate over ${formatTemplateValue(value)}`);
}

function rangeIntegerValue(value: unknown): bigint | undefined {
  if (value instanceof GoUint8Value) return BigInt(value.value);
  if (value instanceof GoIntValue) return value.value;
  if (value instanceof GoInt64Value) return value.value;
  if (value instanceof GoDurationValue) return value.nanoseconds;
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  return undefined;
}

const exactTemplateFunctionArity: Readonly<Record<string, number>> = arityMapFromGroups({
  0: "hello now uuidv4",
  1: `add1 add1f adler32sum ago atoi b32dec b32enc b64dec b64enc base bcrypt camelcase ceil clean compact deepCopy dir duration durationRound empty ext fail first float64 floor fromJson fromJsonArray fromToml fromYaml fromYamlArray genPrivateKey getHostByName htmlDate initial initials int int64 isAbs kebabcase kindOf last len lower mustCompact mustDeepCopy mustFirst mustFromJson mustInitial mustLast mustRest mustReverse mustToJson mustToPrettyJson mustToRawJson mustToToml mustToYaml mustUniq nospace not osBase osClean osDir osExt osIsAbs randAlpha randAlphaNum randAscii randBytes randNumeric regexQuoteMeta rest reverse semver sha1sum sha256sum sha512sum shuffle snakecase sortAlpha swapcase title toDecimal toJson toPrettyJson toRawJson toString toStrings toToml toYaml toYamlPretty trim typeOf uniq unixEpoch until untitle upper urlJoin urlParse values durationSeconds durationMilliseconds durationMicroseconds durationNanoseconds durationMinutes durationHours durationDays durationWeeks mustToDuration`,
  2: `abbrev append buildCustomCert chunk contains date dateModify date_modify decryptAES deepEqual div encryptAES genCA get has hasKey hasPrefix hasSuffix htmlDateInZone htpasswd include indent join kindIs lt le gt ge ne mod mustAppend mustChunk mustDateModify mustHas mustPrepend mustPush mustRegexFind mustRegexMatch mustToDate must_date_modify nindent prepend push randInt regexFind regexMatch repeat semverCompare split splitList sub toDate trimAll trimPrefix trimSuffix trimall trunc typeIs typeIsLike unset wrap required durationRoundTo durationTruncateTo tpl`,
  3: `abbrevboth dateInZone date_in_zone genCAWithKey mustRegexFindAll mustRegexReplaceAll mustRegexReplaceAllLiteral mustRegexSplit plural regexFindAll regexReplaceAll regexReplaceAllLiteral regexSplit replace set splitn substr ternary untilStep wrapWith`,
  4: "genSelfSignedCert lookup",
  5: "derivePassword genSelfSignedCertWithKey genSignedCert",
  6: "genSignedCertWithKey",
});
const minimumTemplateFunctionArity: Readonly<Record<string, number>> = arityMapFromGroups({
  0: "add addf all any cat coalesce concat dict dig keys list quote seq squote tuple",
  1: "biggest call default divf max maxf merge mergeOverwrite min minf mul mulf mustMerge mustMergeOverwrite mustSlice mustWithout omit pick pluck printf slice subf without",
  2: "index round",
});

function validateTemplateFunctionArity(name: string, argumentCount: number): void {
  if (Object.hasOwn(exactTemplateFunctionArity, name)) {
    const exactCount = exactTemplateFunctionArity[name] ?? 0;
    if (argumentCount !== exactCount) throw new Error(`wrong number of args for ${name}: want ${exactCount} got ${argumentCount}`);
    return;
  }
  const minimum = Object.hasOwn(minimumTemplateFunctionArity, name) ? minimumTemplateFunctionArity[name] : undefined;
  if (minimum !== undefined && argumentCount < minimum) {
    throw new Error(`wrong number of args for ${name}: want at least ${minimum} got ${argumentCount}`);
  }
}

function validateTemplateFunctionArityAtCall(name: string, argumentCount: number, callOffset?: number): void {
  try {
    validateTemplateFunctionArity(name, argumentCount);
  } catch (error) {
    throw new TemplateFunctionExecutionError(name, error, callOffset, name);
  }
}

function arityMapFromGroups(groups: Readonly<Record<number, string>>): Readonly<Record<string, number>> {
  return Object.fromEntries(Object.entries(groups).flatMap(([count, names]) =>
    names.split(/\s+/u).filter(Boolean).map((name) => [name, Number(count)] as const)));
}

function sequence(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") return [...value];
  if (value instanceof Map) return [...value.values()];
  if (isRecord(value)) return Object.keys(value).sort(compareUtf8).map((key) => value[key]);
  return [];
}

function requireList(value: unknown, name: string): unknown[] {
  if (value === null || value === undefined) {
    throw new Error("runtime error: invalid memory address or nil pointer dereference");
  }
  if (Array.isArray(value)) return value;
  if (Buffer.isBuffer(value)) return [...value];

  const kind = templateKindOf(value);
  const message = name === "append" || name === "mustAppend" || name === "push" || name === "mustPush"
    ? `Cannot push on type ${kind}`
    : name === "prepend" || name === "mustPrepend"
      ? `Cannot prepend on type ${kind}`
      : name === "chunk" || name === "mustChunk"
        ? `Cannot chunk type ${kind}`
        : name === "compact" || name === "mustCompact"
          ? `Cannot compact on type ${kind}`
        : name === "concat"
          ? `Cannot concat type ${kind} as list`
          : name === "has" || name === "mustHas"
            ? `Cannot find has on type ${kind}`
            : `Cannot find ${name.replace(/^must/u, "").toLowerCase()} on type ${kind}`;
  throw new Error(message);
}

function sprigStringList(value: unknown): string[] {
  if (Array.isArray(value) || Buffer.isBuffer(value)) {
    return [...value]
      .filter((item) => item !== null && item !== undefined)
      .map(sprigStringValue)
      .sort(compareUtf8);
  }
  return [sprigStringValue(value)];
}

function sprigStringValue(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (Buffer.isBuffer(value)) return formatTemplateValue(templateStringFromBytes(value));
  return formatTemplateValue(value);
}

function sprigSlice(value: unknown, indices: unknown[]): unknown {
  if (value === null || value === undefined) throw new Error("runtime error: invalid memory address or nil pointer dereference");
  if (!Array.isArray(value) && !Buffer.isBuffer(value)) {
    throw new Error(`list should be type of slice or array but ${templateKindOf(value)}`);
  }
  const length = value.length;
  if (length === 0) return undefined;
  const start = indices.length > 0 ? sprigInt64(indices[0]) : 0n;
  const end = indices.length > 1 ? sprigInt64(indices[1]) : BigInt(length);
  if (start < 0n || start > BigInt(length) || end < start || end > BigInt(length)) {
    throw new Error("reflect.Value.Slice: slice index out of bounds");
  }
  if (Buffer.isBuffer(value)) return value.subarray(Number(start), Number(end));
  return value.slice(Number(start), Number(end));
}

function uniqueList(value: unknown, name: string): unknown[] {
  const result: unknown[] = [];
  for (const item of requireList(value, name)) {
    if (!result.some((existing) => deepEqual(existing, item))) result.push(item);
  }
  return result;
}

function compactList(value: unknown, name: string): unknown[] {
  return requireList(value, name).filter((item) => !isEmpty(item));
}

function requireInteger(value: unknown, name: string): number {
  const numeric = numericTemplateValue(value);
  if (numeric === undefined || !Number.isSafeInteger(numeric)) throw new Error(`${name} must be an integer`);
  return numeric;
}

function numericTemplateValue(value: unknown): number | undefined {
  if (typeof value === "number") return value;
  if (value instanceof Number) return value.valueOf();
  if (value instanceof GoUint8Value) return value.value;
  if (value instanceof GoFloatValue) return value.value;
  if (value instanceof GoInt64Value) return Number(value.value);
  if (value instanceof GoIntValue) return Number(value.value);
  if (typeof value === "bigint") return Number(value);
  return undefined;
}

function sprigInt64(value: unknown): bigint {
  if (typeof value === "bigint") return BigInt.asIntN(64, value);
  if (value instanceof GoUint8Value) return BigInt(value.value);
  if (value instanceof GoIntValue) return BigInt.asIntN(64, value.value);
  if (value instanceof GoInt64Value) return BigInt.asIntN(64, value.value);
  if (value instanceof GoDurationValue) return BigInt.asIntN(64, value.nanoseconds);
  if (typeof value === "boolean") return value ? 1n : 0n;
  if (value === null || value === undefined) return 0n;
  if (typeof value === "string") return BigInt.asIntN(64, parseSprigInteger(value, 0) ?? 0n);
  const numeric = numericTemplateValue(value);
  return numeric !== undefined && Number.isFinite(numeric)
    ? BigInt.asIntN(64, BigInt(Math.trunc(numeric)))
    : 0n;
}

function sprigFloat64(value: unknown): number {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") {
    if (value !== value.trim()) return 0;
    if (!/^[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|NaN|Inf(?:inity)?)$/iu.test(value)) return 0;
    if (/^[+-]?Inf$/iu.test(value)) return value.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    return Number(value);
  }
  return numericTemplateValue(value) ?? 0;
}

function parseSprigInteger(value: string, radix: 0 | 8 | 10): bigint | undefined {
  let source = value.trim().replace(/\.0+$/u, "");
  let sign = 1n;
  if (source.startsWith("+") || source.startsWith("-")) {
    if (source.startsWith("-")) sign = -1n;
    source = source.slice(1);
  }
  if (source === "") return undefined;

  let base: number = radix;
  if (base === 0) {
    if (/^0[xX]/u.test(source)) {
      base = 16;
      source = source.slice(2);
    } else if (/^0[bB]/u.test(source)) {
      base = 2;
      source = source.slice(2);
    } else if (/^0[oO]/u.test(source)) {
      base = 8;
      source = source.slice(2);
    } else if (source.length > 1 && source.startsWith("0")) {
      base = 8;
      source = source.slice(1);
    } else {
      base = 10;
    }
  }
  const validDigits = base === 2 ? /^[01]+$/u
    : base === 8 ? /^[0-7]+$/u
      : base === 10 ? /^\d+$/u
        : /^[\da-fA-F]+$/u;
  if (!validDigits.test(source)) return undefined;
  let parsed: bigint;
  try {
    parsed = BigInt(base === 2 ? `0b${source}` : base === 8 ? `0o${source}` : base === 16 ? `0x${source}` : source) * sign;
  } catch {
    return undefined;
  }
  return parsed < -(1n << 63n) || parsed > (1n << 63n) - 1n ? undefined : parsed;
}

interface SprigDecimal {
  readonly coefficient: bigint;
  readonly scale: number;
}

function decimalFromNumber(value: number): SprigDecimal {
  if (!Number.isFinite(value)) throw new Error(`Cannot create a Decimal from ${String(value)}`);
  if (value === 0) return { coefficient: 0n, scale: 0 };
  const source = value.toString().toLowerCase();
  const match = /^(-?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/u.exec(source);
  if (!match) throw new Error(`Cannot create a Decimal from ${String(value)}`);
  const fraction = match[3] ?? "";
  const exponent = Number(match[4] ?? 0);
  const sign = match[1] === "-" ? -1n : 1n;
  return normalizeSprigDecimal({
    coefficient: BigInt(`${match[2]}${fraction}`) * sign,
    scale: fraction.length - exponent,
  });
}

function decimalAdd(left: SprigDecimal, right: SprigDecimal): SprigDecimal {
  const scale = Math.max(left.scale, right.scale);
  return normalizeSprigDecimal({
    coefficient: left.coefficient * 10n ** BigInt(scale - left.scale) + right.coefficient * 10n ** BigInt(scale - right.scale),
    scale,
  });
}

function decimalSubtract(left: SprigDecimal, right: SprigDecimal): SprigDecimal {
  return decimalAdd(left, { coefficient: -right.coefficient, scale: right.scale });
}

function decimalMultiply(left: SprigDecimal, right: SprigDecimal): SprigDecimal {
  return normalizeSprigDecimal({ coefficient: left.coefficient * right.coefficient, scale: left.scale + right.scale });
}

function decimalDivide(left: SprigDecimal, right: SprigDecimal): SprigDecimal {
  if (right.coefficient === 0n) throw new Error("decimal division by 0");
  const precision = 16;
  const shift = precision + right.scale - left.scale;
  const numerator = shift >= 0 ? left.coefficient * 10n ** BigInt(shift) : left.coefficient;
  const denominator = shift >= 0 ? right.coefficient : right.coefficient * 10n ** BigInt(-shift);
  let coefficient = numerator / denominator;
  const remainder = numerator % denominator;
  if (remainder < 0n ? -remainder * 2n >= (denominator < 0n ? -denominator : denominator) : remainder * 2n >= (denominator < 0n ? -denominator : denominator)) {
    coefficient += (numerator < 0n) !== (denominator < 0n) ? -1n : 1n;
  }
  return normalizeSprigDecimal({ coefficient, scale: precision });
}

function normalizeSprigDecimal(value: SprigDecimal): SprigDecimal {
  if (value.coefficient === 0n) return { coefficient: 0n, scale: 0 };
  let coefficient = value.coefficient;
  let scale = value.scale;
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale -= 1;
  }
  return { coefficient, scale };
}

function decimalResult(value: SprigDecimal): GoFloatValue {
  const negative = value.coefficient < 0n;
  const digits = (negative ? -value.coefficient : value.coefficient).toString();
  let formatted: string;
  if (value.scale <= 0) formatted = digits + "0".repeat(-value.scale);
  else if (digits.length > value.scale) formatted = `${digits.slice(0, digits.length - value.scale)}.${digits.slice(digits.length - value.scale)}`;
  else formatted = `0.${"0".repeat(value.scale - digits.length)}${digits}`;
  return new GoFloatValue(Number(`${negative ? "-" : ""}${formatted}`));
}

function splitString(value: string, separator: string): string[] {
  if (separator !== "") return value.split(separator);
  return [...value];
}

function splitPartsMap(value: string, separator: string, count = -1): Record<string, string> {
  if (count === 0) return {};
  let parts: string[];
  if (count < 0) parts = splitString(value, separator);
  else if (count === 1) parts = [value];
  else if (separator === "") {
    const characters = [...value];
    parts = [...characters.slice(0, count - 1), characters.slice(count - 1).join("")];
  } else {
    parts = [];
    let remaining = value;
    while (parts.length < count - 1) {
      const separatorIndex = remaining.indexOf(separator);
      if (separatorIndex < 0) break;
      parts.push(remaining.slice(0, separatorIndex));
      remaining = remaining.slice(separatorIndex + separator.length);
    }
    parts.push(remaining);
  }
  return Object.fromEntries(parts.map((part, index) => [`_${index}`, part]));
}

function sequenceRange(values: number[]): number[] {
  if (values.length === 0 || values.length > 3) return [];
  let start: number;
  let end: number;
  let step: number;
  if (values.length === 1) {
    start = 1;
    end = values[0] ?? 0;
    step = end < start ? -1 : 1;
  } else if (values.length === 2) {
    start = values[0] ?? 0;
    end = values[1] ?? 0;
    step = end < start ? -1 : 1;
  } else {
    start = values[0] ?? 0;
    step = values[1] ?? 0;
    end = values[2] ?? 0;
  }
  if (step === 0 || (end > start && step < 0) || (end < start && step > 0)) return [];
  const result: number[] = [];
  for (let current = start; step > 0 ? current <= end : current >= end; current += step) {
    result.push(current);
  }
  return result;
}

function randomString(lengthValue: unknown, alphabet: string): string {
  const requestedLength = requireTemplateIntegerArgument(lengthValue);
  if (requestedLength < 0) return "";
  const length = checkedNonnegativeInteger(requestedLength, "random string length");
  return Array.from({ length }, () => alphabet[randomInt(alphabet.length)] ?? "").join("");
}

function shuffleString(value: string): string {
  const characters = [...value];
  for (let index = characters.length - 1; index > 0; index -= 1) {
    const other = randomInt(index + 1);
    [characters[index], characters[other]] = [characters[other] ?? "", characters[index] ?? ""];
  }
  return characters.join("");
}

function wrapText(widthValue: number, value: unknown, separator: unknown, wrapLongWords: boolean): string | GoStringLiteralValue {
  const bytes = templateStringBytes(value);
  if (bytes.length === 0) return "";
  const width = Math.max(1, Math.trunc(widthValue));
  const separatorBytes = templateStringBytes(separator);
  const actualSeparator = separatorBytes.length === 0 ? Buffer.from("\n") : separatorBytes;
  const output: Buffer[] = [];
  let offset = 0;
  while (bytes.length - offset > width) {
    if (bytes[offset] === 0x20) {
      offset += 1;
      continue;
    }
    const end = width + offset + 1;
    const spaceInRange = bytes.subarray(offset, end).lastIndexOf(0x20);
    const space = offset + spaceInRange;
    if (space >= offset) {
      output.push(bytes.subarray(offset, space), actualSeparator);
      offset = space + 1;
    } else if (!wrapLongWords) {
      const nextSpace = bytes.indexOf(0x20, offset + width);
      if (nextSpace < 0) {
        output.push(bytes.subarray(offset));
        offset = bytes.length;
      } else {
        output.push(bytes.subarray(offset, nextSpace), actualSeparator);
        offset = nextSpace + 1;
      }
    } else {
      output.push(bytes.subarray(offset, offset + width), actualSeparator);
      offset += width;
    }
  }
  output.push(bytes.subarray(offset));
  return templateStringFromBytes(Buffer.concat(output));
}

function encodeBase32(value: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bytes = Buffer.from(value);
  let bits = 0;
  let buffer = 0;
  let encoded = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      encoded += alphabet[(buffer >>> (bits - 5)) & 31] ?? "";
      bits -= 5;
    }
  }
  if (bits > 0) encoded += alphabet[(buffer << (5 - bits)) & 31] ?? "";
  while (encoded.length % 8 !== 0) encoded += "=";
  return encoded;
}

function decodeBase32(value: string): string {
  try {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const normalized = value.toUpperCase().replace(/=+$/u, "");
    let bits = 0;
    let buffer = 0;
    const bytes: number[] = [];
    for (const character of normalized) {
      const digit = alphabet.indexOf(character);
      if (digit < 0) throw new Error(`illegal base32 data at input byte ${bytes.length}`);
      buffer = (buffer << 5) | digit;
      bits += 5;
      if (bits >= 8) {
        bytes.push((buffer >>> (bits - 8)) & 255);
        bits -= 8;
      }
    }
    return Buffer.from(bytes).toString("utf8");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function adler32(value: string): string {
  let a = 1;
  let b = 0;
  for (const byte of Buffer.from(value)) {
    a = (a + byte) % 65_521;
    b = (b + a) % 65_521;
  }
  return String(((b << 16) | a) >>> 0);
}

function pathBase(value: string): string {
  const normalized = nodePath.posix.normalize(value);
  return normalized === "/" ? "/" : nodePath.posix.basename(normalized) || ".";
}

function cleanPath(value: string, pathApi: { normalize(path: string): string }): string {
  const normalized = pathApi.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/u, "") : normalized;
}

function pathExtension(value: string): string {
  const base = pathBase(value);
  const index = base.lastIndexOf(".");
  return index < 0 ? "" : base.slice(index);
}

function toJsDate(value: unknown): Date {
  const numeric = numericTemplateValue(value);
  const date = value instanceof Date ? value : new Date(numeric === undefined ? String(value ?? "") : numeric * 1000);
  if (!Number.isFinite(date.getTime())) throw new Error(`invalid date ${JSON.stringify(value)}`);
  return date;
}

function formatAgo(date: Date): string {
  let seconds = Math.round((Date.now() - date.getTime()) / 1000);
  const sign = seconds < 0 ? "-" : "";
  seconds = Math.abs(seconds);
  const hours = Math.trunc(seconds / 3600);
  const minutes = Math.trunc((seconds % 3600) / 60);
  const remainder = seconds % 60;
  if (hours > 0) return `${sign}${hours}h${minutes}m${remainder}s`;
  if (minutes > 0) return `${sign}${minutes}m${remainder}s`;
  return `${sign}${remainder}s`;
}

function digValue(values: unknown[]): unknown {
  if (values.length < 3) throw new Error("dig needs at least three arguments");
  const fallback = values.at(-2);
  let current: unknown = values.at(-1);
  if (!isRecord(current)) throw new Error("dig expects the last argument to be a mapping");
  for (const keyValue of values.slice(0, -2)) {
    const key = String(keyValue);
    if (!isRecord(current)) throw new Error("dig encountered a non-mapping value");
    if (!Object.hasOwn(current, key)) return fallback;
    current = current[key];
  }
  return current;
}

function templateTypeOf(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (value instanceof GoSprigCertificateValue) return "sprig.certificate";
  if (value instanceof GoFloatValue) return "float64";
  if (value instanceof GoComplexValue) return "complex128";
  if (value instanceof GoUint8Value) return "uint8";
  if (value instanceof GoStringLiteralValue) return "string";
  if (value instanceof Number) return "float64";
  if (value instanceof GoIntValue) return "int";
  if (value instanceof GoDurationValue) return "time.Duration";
  if (value instanceof GoInt64Value) return "int64";
  if (typeof value === "bigint") return "int64";
  if (Array.isArray(value)) return "[]interface {}";
  if (Buffer.isBuffer(value)) return "[]uint8";
  if (value instanceof Date) return "time.Time";
  if (isRecord(value)) return "map[string]interface {}";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "string") return "string";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float64";
  return typeof value;
}

function templateKindOf(value: unknown): string {
  if (value === null || value === undefined) return "invalid";
  if (value instanceof GoSprigCertificateValue) return "struct";
  if (value instanceof GoFloatValue) return "float64";
  if (value instanceof GoComplexValue) return "complex128";
  if (value instanceof GoUint8Value) return "uint8";
  if (value instanceof GoStringLiteralValue) return "string";
  if (value instanceof Number) return "float64";
  if (value instanceof GoIntValue) return "int";
  if (value instanceof GoDurationValue) return "int64";
  if (value instanceof GoInt64Value) return "int64";
  if (typeof value === "bigint") return "int64";
  if (Array.isArray(value) || Buffer.isBuffer(value)) return "slice";
  if (value instanceof Date) return "struct";
  if (value instanceof Map || isRecord(value)) return "map";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float64";
  return typeof value;
}

function isTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (value instanceof GoFloatValue) return value.value !== 0;
  if (value instanceof GoComplexValue) return value.real !== 0 || value.imaginary !== 0;
  if (value instanceof GoUint8Value) return value.value !== 0;
  if (value instanceof Number) return value.valueOf() !== 0;
  if (value instanceof GoIntValue) return value.value !== 0n;
  if (value instanceof GoDurationValue) return value.nanoseconds !== 0n;
  if (value instanceof GoInt64Value) return value.value !== 0n;
  if (value instanceof GoStringLiteralValue) return value.bytes.length > 0;
  if (typeof value === "bigint") return value !== 0n;
  if (typeof value === "number") return value !== 0;
  if (Buffer.isBuffer(value)) return value.length > 0;
  if (typeof value === "string" || Array.isArray(value)) return value.length > 0;
  if (value instanceof Map || value instanceof Set) return value.size > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return true;
  if (value instanceof GoFloatValue) return value.value === 0;
  if (value instanceof GoComplexValue) return value.real === 0 && value.imaginary === 0;
  if (value instanceof GoUint8Value) return value.value === 0;
  if (value instanceof Number) return value.valueOf() === 0;
  if (value instanceof GoIntValue) return value.value === 0n;
  if (value instanceof GoDurationValue) return value.nanoseconds === 0n;
  if (value instanceof GoInt64Value) return value.value === 0n;
  if (value instanceof GoStringLiteralValue) return value.bytes.length === 0;
  if (typeof value === "bigint") return value === 0n;
  if (Buffer.isBuffer(value)) return value.length === 0;
  if (typeof value === "number") return value === 0;
  if (typeof value === "string" || Array.isArray(value)) return value.length === 0;
  if (value instanceof Map || value instanceof Set) return value.size === 0;
  if (isRecord(value)) return Object.keys(value).length === 0;
  return false;
}

function formatGoPrintValue(value: unknown): string {
  return value === null || value === undefined ? "<nil>" : formatTemplateValue(value);
}

function goSprint(values: unknown[]): string {
  let output = "";
  let previousIsString = false;
  values.forEach((value, index) => {
    const isString = typeof value === "string" || value instanceof GoStringLiteralValue;
    if (index > 0 && !previousIsString && !isString) output += " ";
    output += formatGoPrintValue(value);
    previousIsString = isString;
  });
  return output;
}

function validateTemplateFunctionNames(nodes: readonly TemplateNode[], functions: ReadonlyMap<string, Callable>): void {
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
      case "break":
      case "continue":
        break;
      case "output":
        validateExpressionFunctionNames(node.expression, functions);
        break;
      case "assignment":
        validateExpressionFunctionNames(node.expression, functions);
        break;
      case "if":
      case "with":
      case "range":
        validateExpressionFunctionNames(node.expression, functions);
        validateTemplateFunctionNames(node.body, functions);
        validateTemplateFunctionNames(node.otherwise, functions);
        break;
      case "template":
        if (node.expression) validateExpressionFunctionNames(node.expression, functions);
        break;
      case "define":
      case "block":
        if (node.kind === "block" && node.expression) validateExpressionFunctionNames(node.expression, functions);
        validateTemplateFunctionNames(node.body, functions);
        break;
    }
  }
}

function parseInlineTemplate(source: string, functions: ReadonlyMap<string, Callable>, strictFunctionValidation: boolean): TemplateNode[] {
  try {
    const nodes = parseTemplate(source);
    if (strictFunctionValidation) validateTemplateFunctionNames(nodes, functions);
    return nodes;
  } catch (error) {
    const rawDetail = error instanceof Error ? error.message : String(error);
    const detail = rawDetail === "unclosed template action"
      ? "unclosed action"
      : /missing \{\{\s*end\s*\}\}/u.test(rawDetail)
        ? "unexpected EOF"
        : rawDetail;
    const offset = error instanceof TemplateSyntaxError ? Math.max(0, Math.min(error.offset, source.length)) : 0;
    const line = source.slice(0, offset).split("\n").length;
    throw new Error(`cannot parse template ${JSON.stringify(source)}: template: gotpl:${line}: ${detail}`, { cause: error });
  }
}

function validateExpressionFunctionNames(expression: Expression, functions: ReadonlyMap<string, Callable>): void {
  for (const command of expression.commands) {
    for (const term of command.terms) validateTermFunctionName(term, functions);
  }
}

function validateTermFunctionName(term: Term, functions: ReadonlyMap<string, Callable>): void {
  if (term.kind === "pipeline") {
    validateExpressionFunctionNames(term.expression, functions);
    return;
  }
  if (term.kind === "field") {
    validateTermFunctionName(term.target, functions);
    return;
  }
  if (term.kind !== "identifier" || ["and", "or", "include", "tpl"].includes(term.name) || functions.has(term.name)) return;
  throw new TemplateSyntaxError(`function ${JSON.stringify(term.name)} not defined`, term.start ?? 0);
}

function formatTemplateOutput(value: unknown): string {
  return value === null || value === undefined ? "<no value>" : formatTemplateValue(value);
}

function formatTemplateValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (isGoSemver(value)) return value[goSemverNormalized];
  if (value instanceof GoSprigCertificateValue) return `{${value.Cert} ${value.Key}}`;
  if (value instanceof GoStringLiteralValue) return value.toString();
  if (value instanceof GoFloatValue) return value.toString();
  if (value instanceof GoComplexValue) return value.toString();
  if (value instanceof GoUint8Value) return value.toString();
  if (value instanceof Number) return formatGoFloatValue(value.valueOf());
  if (value instanceof GoIntValue) return value.toString();
  if (value instanceof GoDurationValue) return value.toString();
  if (value instanceof GoInt64Value) return value.toString();
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : formatGoFloatValue(value);
  if (typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return formatGoDate("2006-01-02 15:04:05.999999999 -0700 MST", value);
  if (Buffer.isBuffer(value)) return `[${[...value].join(" ")}]`;
  if (Array.isArray(value)) return `[${value.map(formatTemplateValue).join(" ")}]`;
  if (isRecord(value)) {
    const display = (value as GoStructSerializable)[goStructDisplay];
    if (display !== undefined) return display;
    return `map[${Object.keys(value).sort(compareUtf8).map((key) => `${key}:${formatTemplateValue(value[key])}`).join(" ")}]`;
  }
  return String(value);
}

function requireTemplateStringArgument(value: unknown): string | GoStringLiteralValue {
  if (typeof value === "string" || value instanceof GoStringLiteralValue) return value;
  if (value === null || value === undefined) {
    throw new TemplateArgumentTypeError("string", value, "invalid value; expected string", "invalid value; expected string");
  }
  throw new TemplateArgumentTypeError(
    "string",
    value,
    `expected string; found ${describeTemplateArgument(value)}`,
    `wrong type for value; expected string; got ${templateTypeOf(value)}`,
  );
}

function annotateTemplateArgumentError(error: unknown, terms: readonly Term[], values: readonly unknown[]): void {
  if (!(error instanceof TemplateArgumentTypeError)) return;
  const valueIndex = values.findIndex((value) => Object.is(value, error.value));
  const term = terms[valueIndex];
  if (term?.start === undefined || term.end === undefined) return;
  error.argumentStart = term.start;
  error.argumentEnd = term.end;
}

export function formatRequiredTemplateString(value: unknown): string {
  return formatTemplateValue(requireTemplateStringArgument(value));
}

function requireTemplateIntegerArgument(value: unknown): number {
  if (value instanceof GoIntValue) return Number(value.value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  throw new Error(`expected integer; found ${describeTemplateArgument(value)}`);
}

const templateIntegerArgumentPositions: Readonly<Record<string, readonly number[] | "all">> = {
  abbrev: [0],
  abbrevboth: [0, 1],
  chunk: [0],
  genCA: [1],
  genCAWithKey: [1],
  genSelfSignedCert: [3],
  genSelfSignedCertWithKey: [3],
  genSignedCert: [3],
  genSignedCertWithKey: [3],
  indent: [0],
  mustChunk: [0],
  mustRegexFindAll: [2],
  mustRegexSplit: [2],
  nindent: [0],
  plural: [2],
  randAlpha: [0],
  randAlphaNum: [0],
  randAscii: [0],
  randBytes: [0],
  randInt: [0, 1],
  randNumeric: [0],
  regexFindAll: [2],
  regexSplit: [2],
  repeat: [0],
  round: [1],
  seq: "all",
  splitn: [1],
  substr: [0, 1],
  trunc: [0],
  until: [0],
  untilStep: [0, 1, 2],
  wrap: [0],
  wrapWith: [0],
};

function coerceTemplateIntegerLiteralArguments(functionName: string, terms: readonly Term[], values: unknown[]): void {
  if (functionName === "derivePassword") {
    const term = terms[0];
    const value = values[0];
    if (term?.kind !== "literal" || term.numericType === undefined) return;
    const integerValue = term.numericType === "int" && value instanceof GoIntValue
      ? value.value
      : term.numericType === "float64" && value instanceof GoFloatValue && Number.isSafeInteger(value.value)
        ? BigInt(value.value)
        : undefined;
    if (integerValue === undefined || integerValue < 0n) {
      throw new Error(`expected unsigned integer; found ${describeTemplateArgument(value)}`);
    }
    values[0] = new GoUint32ArgumentValue(Number(BigInt.asUintN(32, integerValue)));
    return;
  }
  const positions = Object.hasOwn(templateIntegerArgumentPositions, functionName) ? templateIntegerArgumentPositions[functionName] : undefined;
  if (!positions) return;
  const candidatePositions = positions === "all" ? terms.map((_term, index) => index) : positions;
  for (const index of candidatePositions) {
    const term = terms[index];
    const value = values[index];
    if (term?.kind !== "literal" || term.numericType !== "float64" || !(value instanceof GoFloatValue)) continue;
    if (Number.isSafeInteger(value.value)) values[index] = new GoIntValue(BigInt(value.value));
  }
}

function requireTemplateUint32Argument(value: unknown): number {
  if (value instanceof GoUint32ArgumentValue) return value.value;
  throw new Error(`wrong type for value; expected uint32; got ${templateTypeOf(value)}`);
}

function requireTemplateMapArgument(value: unknown): Record<string, unknown> | undefined {
  if (value === null || value === undefined) return undefined;
  if (isRecord(value)) return value;
  throw new Error(`can't handle ${describeTemplateArgument(value)} for arg of type map[string]interface {}`);
}

function requireTemplateBooleanArgument(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  throw new Error(`expected bool; found ${describeTemplateArgument(value)}`);
}

function requireTemplateTimeArgument(value: unknown): Date {
  if (value instanceof Date) return value;
  throw new Error(`can't handle ${describeTemplateArgument(value)} for arg of type time.Time`);
}

function decodeSprigBase64(input: Buffer): string | GoStringLiteralValue {
  const characters: Array<{ readonly byte: number; readonly offset: number }> = [];
  for (let offset = 0; offset < input.length; offset += 1) {
    const byte = input[offset] ?? 0;
    if (byte === 0x0a || byte === 0x0d) continue;
    characters.push({ byte, offset });
  }
  const invalid = (offset: number): string => `illegal base64 data at input byte ${offset}`;
  const isBase64 = (byte: number): boolean => (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a) ||
    (byte >= 0x30 && byte <= 0x39) || byte === 0x2b || byte === 0x2f;

  for (let start = 0; start < characters.length; start += 4) {
    const remaining = characters.length - start;
    const first = characters[start];
    if (!first) break;
    if (!isBase64(first.byte)) return invalid(first.offset);
    if (remaining < 2) return invalid(first.offset);

    const second = characters[start + 1];
    if (!second) return invalid(first.offset);
    if (!isBase64(second.byte)) return invalid(second.offset);
    if (remaining < 3) return invalid(first.offset);

    const third = characters[start + 2];
    if (!third) return invalid(first.offset);
    if (third.byte === 0x3d) {
      const fourth = characters[start + 3];
      if (!fourth) return invalid(input.length);
      if (fourth.byte !== 0x3d) return invalid(third.offset);
      if (remaining > 4) return invalid(characters[start + 4]?.offset ?? input.length);
      continue;
    }
    if (!isBase64(third.byte)) return invalid(third.offset);
    if (remaining < 4) return invalid(first.offset);

    const fourth = characters[start + 3];
    if (!fourth) return invalid(first.offset);
    if (fourth.byte === 0x3d) {
      if (remaining > 4) return invalid(characters[start + 4]?.offset ?? input.length);
      continue;
    }
    if (!isBase64(fourth.byte)) return invalid(fourth.offset);
  }

  const encoded = Buffer.from(characters.map(({ byte }) => byte));
  return templateStringFromBytes(Buffer.from(encoded.toString("ascii"), "base64"));
}

function coerceTemplateFloatLiteralArguments(functionName: string, terms: readonly Term[], values: unknown[]): void {
  if (functionName !== "round") return;
  for (let index = 2; index < terms.length; index += 1) {
    const term = terms[index];
    const value = values[index];
    if (term?.kind !== "literal" || !(value instanceof GoIntValue)) continue;
    values[index] = new GoFloatValue(Number(value.value));
  }
}

function requireTemplateFloat64Argument(value: unknown): number {
  if (value instanceof GoFloatValue) return value.value;
  if (value instanceof Number) return value.valueOf();
  if (typeof value === "number") return value;
  throw new Error(`expected float64; found ${describeTemplateArgument(value)}`);
}

function describeTemplateArgument(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (typeof value === "string") return JSON.stringify(value);
  if (value instanceof GoStringLiteralValue) return JSON.stringify(value.toString());
  return formatTemplateValue(value);
}

function makeTemplateExecutionError(error: unknown, templateName: string, executionName: string, action: string, actionOffset: number, source: string): TemplateExecutionError {
  const argumentError = error instanceof TemplateArgumentTypeError ? error : undefined;
  const functionError = error instanceof TemplateFunctionExecutionError ? error : undefined;
  const cause = functionError?.cause ?? error;
  const detail = functionError?.message ?? (error instanceof Error ? error.message : String(error));
  let operation = action;
  let offset = actionOffset;
  const functionSegment = functionError
    ? findTemplateFunctionPipelineSegment(action, functionError.functionName, functionError.pipelineCommandIndex)
    : argumentError?.functionName
      ? findTemplateFunctionPipelineSegment(action, argumentError.functionName, argumentError.pipelineCommandIndex)
      : undefined;
  const pipelineSeparator = argumentError ? findLastTemplatePipelineSeparator(action) : -1;
  if (functionError?.callOffset !== undefined) {
    operation = functionError.callOperation ?? functionError.functionName;
    offset = functionError.callOffset;
  } else if (functionSegment) {
    const segment = action.slice(functionSegment.start, functionSegment.end);
    const leadingWhitespace = segment.length - segment.trimStart().length;
    operation = segment.trim();
    offset += functionSegment.start + leadingWhitespace;
  } else if (pipelineSeparator >= 0) {
    const operationStart = pipelineSeparator + 1;
    const leadingWhitespace = action.slice(operationStart).length - action.slice(operationStart).trimStart().length;
    operation = action.slice(operationStart).trim();
    offset += operationStart + leadingWhitespace;
  } else if (!functionError && detail.startsWith("nil pointer evaluating interface {}.")) {
    const pipelineSeparator = findFirstTemplatePipelineSeparator(action);
    if (pipelineSeparator >= 0) operation = action.slice(0, pipelineSeparator).trim();
    const fields = action.startsWith(".") ? action.slice(1).split(".") : [];
    if (fields.length > 1) {
      const precedingField = fields[1] ?? "";
      const precedingPosition = action.indexOf(`.${precedingField}`);
      if (precedingPosition >= 0) offset += precedingPosition;
    }
  }

  if (argumentError?.argumentStart !== undefined && argumentError.argumentEnd !== undefined) {
    operation = action.slice(argumentError.argumentStart - actionOffset, argumentError.argumentEnd - actionOffset).trim();
    offset = argumentError.argumentStart;
  }

  const before = source.slice(0, offset);
  const line = before.split("\n").length;
  const column = offset - (before.lastIndexOf("\n") + 1);
  return new TemplateExecutionError(
    templateName,
    line,
    column,
    operation,
    detail,
    { cause },
    functionError?.callOffset === undefined ? functionError?.functionName : undefined,
    argumentError?.argumentStart === undefined ? argumentError?.cliDetail : undefined,
    executionName,
  );
}

function wrapTemplateExecutionError(error: unknown, templateName: string, executionName: string, action: string, actionOffset: number, source: string): TemplateExecutionError {
  const wrapped = makeTemplateExecutionError(error, templateName, executionName, action, actionOffset, source);
  if (
    error instanceof TemplateFunctionExecutionError &&
    (error.functionName === "include" || error.functionName === "tpl") &&
    error.cause instanceof TemplateExecutionError &&
    wrapped.functionName !== undefined
  ) {
    error.cause.addOuterTemplateFrame({
      templateName: wrapped.templateName,
      executionName: wrapped.executionName ?? wrapped.templateName,
      line: wrapped.line,
      column: wrapped.column,
      operation: wrapped.operation,
      functionName: wrapped.functionName,
    });
    return error.cause;
  }
  return wrapped;
}

function invokeTemplateFunction<T>(name: string, invoke: () => T): T {
  try {
    return invoke();
  } catch (error) {
    if (error instanceof TemplateExecutionError && (name === "include" || name === "tpl")) throw new TemplateFunctionExecutionError(name, error);
    if (error instanceof TemplateArgumentTypeError) {
      error.functionName = name;
      throw error;
    }
    if (error instanceof TemplateExecutionError || error instanceof TemplateFunctionExecutionError || error instanceof TemplateArgumentTypeError) throw error;
    throw new TemplateFunctionExecutionError(name, error);
  }
}

async function invokeTemplateFunctionAsync<T>(name: string, invoke: () => T | Promise<T>): Promise<T> {
  try {
    return await invoke();
  } catch (error) {
    if (error instanceof TemplateExecutionError && (name === "include" || name === "tpl")) throw new TemplateFunctionExecutionError(name, error);
    if (error instanceof TemplateArgumentTypeError) {
      error.functionName = name;
      throw error;
    }
    if (error instanceof TemplateExecutionError || error instanceof TemplateFunctionExecutionError || error instanceof TemplateArgumentTypeError) throw error;
    throw new TemplateFunctionExecutionError(name, error);
  }
}

function findFirstTemplatePipelineSeparator(action: string): number {
  return findTemplatePipelineSeparators(action)[0] ?? -1;
}

function findTemplateFunctionPipelineSegment(action: string, functionName: string, commandIndex?: number): { readonly start: number; readonly end: number } | undefined {
  const separators = findTemplatePipelineSeparators(action);
  if (commandIndex !== undefined) {
    const start = commandIndex === 0 ? 0 : separators[commandIndex - 1] === undefined ? -1 : separators[commandIndex - 1]! + 1;
    const end = separators[commandIndex] ?? action.length;
    if (start >= 0) {
      const segment = action.slice(start, end);
      const leadingWhitespace = segment.length - segment.trimStart().length;
      let commandStart = start + leadingWhitespace;
      while (action[commandStart] === "(") {
        commandStart += 1;
        while (/\s/u.test(action[commandStart] ?? "")) commandStart += 1;
      }
      const command = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(action.slice(commandStart, end))?.[0];
      if (command === functionName) return { start, end };
    }
  }

  let start = 0;
  for (let segmentIndex = 0; segmentIndex <= separators.length; segmentIndex += 1) {
    const end = separators[segmentIndex] ?? action.length;
    const segment = action.slice(start, end);
    const leadingWhitespace = segment.length - segment.trimStart().length;
    let commandStart = start + leadingWhitespace;
    while (action[commandStart] === "(") {
      commandStart += 1;
      while (/\s/u.test(action[commandStart] ?? "")) commandStart += 1;
    }
    const command = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(action.slice(commandStart, end))?.[0];
    if (command === functionName) return { start, end };
    start = end + 1;
  }
  return undefined;
}

function findLastTemplatePipelineSeparator(action: string): number {
  return findTemplatePipelineSeparators(action).at(-1) ?? -1;
}

function findTemplatePipelineSeparators(action: string): number[] {
  let quote = "";
  let escaped = false;
  let parenthesisDepth = 0;
  const separators: number[] = [];

  for (let index = 0; index < action.length; index += 1) {
    const character = action[index] ?? "";
    if (quote !== "") {
      if (escaped) escaped = false;
      else if (character === "\\" && quote !== "`") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }

    if (character === "\"" || character === "'" || character === "`") quote = character;
    else if (character === "(") parenthesisDepth += 1;
    else if (character === ")") parenthesisDepth = Math.max(0, parenthesisDepth - 1);
    else if (character === "|" && parenthesisDepth === 0) separators.push(index);
  }

  return separators;
}

function restoreTemplateMap<Key, Value>(target: Map<Key, Value>, snapshot: ReadonlyMap<Key, Value>): void {
  target.clear();
  for (const [key, value] of snapshot) target.set(key, value);
}

function deepEqual(left: unknown, right: unknown): boolean {
  const leftType = templateReflectType(left);
  if (leftType !== templateReflectType(right)) return false;
  if (leftType === "sprig.certificate" && left instanceof GoSprigCertificateValue && right instanceof GoSprigCertificateValue) {
    return left.Cert === right.Cert && left.Key === right.Key;
  }
  if (leftType === "nil") return true;
  if (leftType === "float64") return Number(left) === Number(right);
  if (leftType === "complex128" && left instanceof GoComplexValue && right instanceof GoComplexValue) {
    return left.real === right.real && left.imaginary === right.imaginary;
  }
  if (leftType === "uint8" && left instanceof GoUint8Value && right instanceof GoUint8Value) return left.value === right.value;
  if (leftType === "int") return templateIntegerValue(left) === templateIntegerValue(right);
  if (leftType === "int64") return templateIntegerValue(left) === templateIntegerValue(right);
  if (leftType === "time.Duration" && left instanceof GoDurationValue && right instanceof GoDurationValue) return left.nanoseconds === right.nanoseconds;
  if (leftType === "bool") return left === right;
  if (leftType === "string") return compareStringBytes(left, right) === 0;
  if (leftType === "time.Time" && left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (leftType === "[]uint8" && Buffer.isBuffer(left) && Buffer.isBuffer(right)) return left.equals(right);
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => deepEqual(value, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left).sort(compareUtf8);
    const rightKeys = Object.keys(right).sort(compareUtf8);
    return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && deepEqual(left[key], right[key]));
  }
  if (left instanceof Map && right instanceof Map) {
    return left.size === right.size && [...left].every(([key, value]) => [...right].some(([candidate, item]) => deepEqual(key, candidate) && deepEqual(value, item)));
  }
  if (left instanceof Set && right instanceof Set) {
    return left.size === right.size && [...left].every((value) => [...right].some((candidate) => deepEqual(value, candidate)));
  }
  return left === right;
}

function templateReflectType(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  if (value instanceof GoSprigCertificateValue) return "sprig.certificate";
  if (value instanceof GoStringLiteralValue) return "string";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "string") return "string";
  if (value instanceof Number || value instanceof GoFloatValue) return "float64";
  if (value instanceof GoComplexValue) return "complex128";
  if (value instanceof GoUint8Value) return "uint8";
  if (value instanceof GoIntValue) return "int";
  if (value instanceof GoDurationValue) return "time.Duration";
  if (value instanceof GoInt64Value || typeof value === "bigint") return "int64";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float64";
  if (value instanceof Date) return "time.Time";
  if (Buffer.isBuffer(value)) return "[]uint8";
  if (Array.isArray(value)) return "[]interface {}";
  if (value instanceof Map) return "map[interface {}]interface {}";
  if (value instanceof Set) return "map[interface {}]struct {}";
  if (isRecord(value)) return "map[string]interface {}";
  return typeof value;
}

function cloneTemplateValue<T>(value: T, seen = new Map<object, unknown>()): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof GoSprigCertificateValue) return new GoSprigCertificateValue(value.Cert, value.Key) as T;
  if (value instanceof GoStringLiteralValue) return new GoStringLiteralValue(value.bytes) as T;
  if (value instanceof GoFloatValue) return new GoFloatValue(value.value) as T;
  if (value instanceof GoComplexValue) return new GoComplexValue(value.real, value.imaginary) as T;
  if (value instanceof GoUint8Value) return new GoUint8Value(value.value) as T;
  if (value instanceof Number) return new Number(value.valueOf()) as T;
  if (value instanceof GoIntValue) return new GoIntValue(value.value) as T;
  if (value instanceof GoDurationValue) return new GoDurationValue(value.nanoseconds) as T;
  if (value instanceof GoInt64Value) return new GoInt64Value(value.value) as T;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (Buffer.isBuffer(value)) return Buffer.from(value) as T;
  const knownCopy = seen.get(value);
  if (knownCopy !== undefined) return knownCopy as T;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(cloneTemplateValue(item, seen));
    return copy as T;
  }
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>();
    seen.set(value, copy);
    for (const [key, item] of value) copy.set(cloneTemplateValue(key, seen), cloneTemplateValue(item, seen));
    return copy as T;
  }
  if (value instanceof Set) {
    const copy = new Set<unknown>();
    seen.set(value, copy);
    for (const item of value) copy.add(cloneTemplateValue(item, seen));
    return copy as T;
  }
  const copy = Object.create(Object.getPrototypeOf(value)) as Record<string, unknown>;
  seen.set(value, copy);
  for (const [key, item] of Object.entries(value)) copy[key] = cloneTemplateValue(item, seen);
  return copy as T;
}

function compare(left: unknown, right: unknown): number {
  const leftKind = templateComparisonKind(left);
  const rightKind = templateComparisonKind(right);
  if (leftKind !== rightKind) throw new Error(`incompatible types for comparison: ${templateTypeOf(left)} and ${templateTypeOf(right)}`);
  if (leftKind === "int") return compareBigInts(templateIntegerValue(left), templateIntegerValue(right));
  if (leftKind === "float") return Number(left) - Number(right);
  if (leftKind === "string") return compareStringBytes(left, right);
  throw new Error("invalid type for comparison");
}

function goTemplateEqual(left: unknown, right: unknown): boolean {
  const leftKind = templateComparisonKind(left);
  const rightKind = templateComparisonKind(right);
  if (leftKind === "nil" || rightKind === "nil") return leftKind === "nil" && rightKind === "nil";
  if (leftKind !== rightKind) throw new Error(`incompatible types for comparison: ${templateTypeOf(left)} and ${templateTypeOf(right)}`);
  if (leftKind === "int") return templateIntegerValue(left) === templateIntegerValue(right);
  if (leftKind === "float") return Number(left) === Number(right);
  if (leftKind === "complex" && left instanceof GoComplexValue && right instanceof GoComplexValue) {
    return left.real === right.real && left.imaginary === right.imaginary;
  }
  if (leftKind === "string") return compareStringBytes(left, right) === 0;
  if (leftKind === "bool") return left === right;
  if (leftKind === "date" && left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (leftKind === "certificate" && left instanceof GoSprigCertificateValue && right instanceof GoSprigCertificateValue) {
    return left.Cert === right.Cert && left.Key === right.Key;
  }
  throw new Error(`non-comparable type ${formatTemplateValue(left)}: ${templateTypeOf(left)}`);
}

function templateComparisonKind(value: unknown): "array" | "bool" | "certificate" | "complex" | "date" | "float" | "int" | "map" | "nil" | "other" | "string" {
  if (value === null || value === undefined) return "nil";
  if (value instanceof GoSprigCertificateValue) return "certificate";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "string" || value instanceof GoStringLiteralValue) return "string";
  if (value instanceof GoComplexValue) return "complex";
  if (value instanceof Number || value instanceof GoFloatValue) return "float";
  if (value instanceof GoIntValue || value instanceof GoUint8Value) return "int";
  if (value instanceof GoInt64Value || value instanceof GoDurationValue || typeof value === "bigint") return "int";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (value instanceof Date) return "date";
  if (Array.isArray(value) || Buffer.isBuffer(value)) return "array";
  if (value instanceof Map || isRecord(value)) return "map";
  return "other";
}

function templateIntegerValue(value: unknown): bigint {
  if (value instanceof GoIntValue) return value.value;
  if (value instanceof GoUint8Value) return BigInt(value.value);
  if (value instanceof GoInt64Value) return value.value;
  if (value instanceof GoDurationValue) return value.nanoseconds;
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value)) return BigInt(value);
  throw new Error(`cannot use ${templateTypeOf(value)} as an integer`);
}

function compareStringBytes(left: unknown, right: unknown): number {
  return Buffer.compare(templateStringBytes(left), templateStringBytes(right));
}

function templateStringBytes(value: unknown): Buffer {
  return value instanceof GoStringLiteralValue ? value.bytes : Buffer.from(String(value), "utf8");
}

function templateStringFromBytes(value: Uint8Array): string | GoStringLiteralValue {
  const bytes = Buffer.from(value);
  const decoded = bytes.toString("utf8");
  return Buffer.from(decoded, "utf8").equals(bytes) ? decoded : new GoStringLiteralValue(bytes);
}

function compareBigInts(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function indexValue(value: unknown, index: unknown): unknown {
  if (value === null || value === undefined) throw new Error("index of untyped nil");
  if (Array.isArray(value) || Buffer.isBuffer(value) || typeof value === "string" || value instanceof GoStringLiteralValue) {
    const bytes = typeof value === "string"
      ? Buffer.from(value, "utf8")
      : value instanceof GoStringLiteralValue
        ? value.bytes
        : undefined;
    const positionValue = templateIndexInteger(index);
    const length = bytes?.length ?? (value instanceof GoStringLiteralValue ? value.bytes.length : value.length);
    if (positionValue < 0n || positionValue > BigInt(length)) throw new Error(`index out of range: ${positionValue}`);
    if (positionValue === BigInt(length)) {
      if (bytes) throw new Error("reflect: string index out of range");
      throw new Error("reflect: slice index out of range");
    }
    const position = Number(positionValue);
    if (bytes) return new GoUint8Value(bytes[position] ?? 0);
    if (Buffer.isBuffer(value)) return new GoUint8Value(value[position] ?? 0);
    return Array.isArray(value) ? value[position] : undefined;
  }
  if (value instanceof Map) {
    if (value.has(index)) return value.get(index);
    const key = unwrapTemplateMapKey(index);
    return value.get(key);
  }
  if (isRecord(value)) {
    if (typeof index !== "string" && !(index instanceof GoStringLiteralValue)) {
      throw new Error(`cannot use ${templateTypeOf(index)} as type string`);
    }
    const key = index instanceof GoStringLiteralValue ? index.toString() : index;
    return Object.hasOwn(value, key) ? value[key] : undefined;
  }
  throw new Error(`can't index item of type ${templateTypeOf(value)}`);
}

function unwrapTemplateMapKey(value: unknown): unknown {
  if (value instanceof GoStringLiteralValue) return value.toString();
  if (value instanceof GoUint8Value) return value.value;
  if (value instanceof GoIntValue) return Number.isSafeInteger(Number(value.value)) ? Number(value.value) : value.value;
  if (value instanceof GoInt64Value) return Number.isSafeInteger(Number(value.value)) ? Number(value.value) : value.value;
  if (value instanceof GoDurationValue) return Number.isSafeInteger(Number(value.nanoseconds)) ? Number(value.nanoseconds) : value.nanoseconds;
  if (value instanceof GoFloatValue) return value.value;
  if (value instanceof Number) return value.valueOf();
  return value;
}

function templateIndexInteger(value: unknown): bigint {
  if (value === null || value === undefined) throw new Error("cannot index slice/array with nil");
  if (value instanceof GoUint8Value) return BigInt(value.value);
  if (value instanceof GoIntValue) return value.value;
  if (value instanceof GoInt64Value) return value.value;
  if (value instanceof GoDurationValue) return value.nanoseconds;
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  throw new Error(`cannot index slice/array with type ${templateTypeOf(value)}`);
}

function describeType(value: unknown): string {
  if (value === null) return "nil";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date) && !Buffer.isBuffer(value) && !(value instanceof Map) && !(value instanceof Set) && !(value instanceof Number) && !(value instanceof GoFloatValue) && !(value instanceof GoComplexValue) && !(value instanceof GoStringLiteralValue) && !(value instanceof GoUint8Value) && !(value instanceof GoIntValue) && !(value instanceof GoDurationValue) && !(value instanceof GoInt64Value) && !(value instanceof GoSprigCertificateValue);
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&#34;").replaceAll("'", "&#39;");
}

function escapeJavaScriptString(value: string): string {
  let output = "";
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (character === "\\") output += "\\\\";
    else if (character === "'") output += "\\'";
    else if (character === '"') output += '\\"';
    else if (character === "<") output += "\\u003C";
    else if (character === ">") output += "\\u003E";
    else if (character === "&") output += "\\u0026";
    else if (character === "=") output += "\\u003D";
    else if (codePoint < 0x20) output += `\\u${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
    else if (!isGoUnicode17Printable(character)) {
      output += `\\u${codePoint.toString(16).toUpperCase().padStart(4, "0")}`;
    } else output += character;
  }
  return output;
}

function escapeUrlQuery(value: string): string {
  return encodeURIComponent(value)
    .replaceAll("%20", "+")
    .replace(/[!'()*]/gu, (character) => `%${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(2, "0")}`);
}

function indent(width: number, value: string, prependNewline: boolean): string {
  if (width < 0) throw new Error("strings: negative Repeat count");
  const spaces = " ".repeat(checkedNonnegativeInteger(width, "indent width"));
  const result = value.split("\n").map((line) => `${spaces}${line}`).join("\n");
  return prependNewline ? `\n${result}` : result;
}

function trimCharacters(value: string, cutset: string): string {
  const characters = new Set([...cutset]);
  const valueCharacters = [...value];
  let start = 0;
  let end = valueCharacters.length;
  while (start < end && characters.has(valueCharacters[start] ?? "")) start += 1;
  while (end > start && characters.has(valueCharacters[end - 1] ?? "")) end -= 1;
  return valueCharacters.slice(start, end).join("");
}

function trimUnicodeSpace(value: string): string {
  const characters = [...value];
  let start = 0;
  let end = characters.length;
  while (start < end && isGoUnicodeSpace(characters[start] ?? "")) start += 1;
  while (end > start && isGoUnicodeSpace(characters[end - 1] ?? "")) end -= 1;
  return characters.slice(start, end).join("");
}

function deleteSprigWhitespace(value: string): string {
  const bytes = Buffer.from(value, "utf8");
  let output = "";
  let removedWhitespace = false;
  for (const byte of bytes) {
    const character = String.fromCodePoint(byte);
    if (isGoUnicodeSpace(character)) removedWhitespace = true;
    else output += character;
  }
  return removedWhitespace ? output : value;
}

function truncate(length: number, value: unknown): string | GoStringLiteralValue {
  const bytes = templateStringBytes(value);
  const count = Math.trunc(length);
  if (count < 0 && bytes.length + count > 0) return templateStringFromBytes(bytes.subarray(bytes.length + count));
  if (count >= 0 && bytes.length > count) return templateStringFromBytes(bytes.subarray(0, count));
  return templateStringFromBytes(bytes);
}

function substring(start: number, end: number, value: unknown): string | GoStringLiteralValue {
  const bytes = templateStringBytes(value);
  const from = Math.trunc(start);
  const to = Math.trunc(end);
  if (from < 0) {
    if (to < 0) throw new Error(`runtime error: slice bounds out of range [:-${Math.abs(to)}]`);
    if (to > bytes.length) throw new Error(`runtime error: slice bounds out of range [:${to}] with length ${bytes.length}`);
    return templateStringFromBytes(bytes.subarray(0, to));
  }
  if (to < 0 || to > bytes.length) {
    if (from > bytes.length) throw new Error(`runtime error: slice bounds out of range [${from}:${bytes.length}]`);
    return templateStringFromBytes(bytes.subarray(from));
  }
  if (from > to) throw new Error(`runtime error: slice bounds out of range [${from}:${to}]`);
  return templateStringFromBytes(bytes.subarray(from, to));
}

function abbreviate(width: number, value: unknown): string | GoStringLiteralValue {
  const bytes = templateStringBytes(value);
  const maximum = Math.trunc(width);
  if (maximum < 4 || bytes.length <= maximum) return templateStringFromBytes(bytes);
  return templateStringFromBytes(Buffer.concat([bytes.subarray(0, maximum - 3), Buffer.from("...")]));
}

function abbreviateBoth(offsetValue: number, widthValue: number, value: unknown): string | GoStringLiteralValue {
  const bytes = templateStringBytes(value);
  let offset = Math.trunc(offsetValue);
  const maximum = Math.trunc(widthValue);
  if (maximum < 4 || (offset > 0 && maximum < 7) || bytes.length === 0 || bytes.length <= maximum) {
    return templateStringFromBytes(bytes);
  }
  if (offset > bytes.length) offset = bytes.length;
  if (bytes.length - offset < maximum - 3) offset = bytes.length - (maximum - 3);
  const marker = Buffer.from("...");
  if (offset <= 4) return templateStringFromBytes(Buffer.concat([bytes.subarray(0, maximum - 3), marker]));
  if (offset + maximum - 3 < bytes.length) {
    const tail = bytes.subarray(offset);
    return templateStringFromBytes(Buffer.concat([marker, tail.subarray(0, maximum - 6), marker]));
  }
  return templateStringFromBytes(Buffer.concat([marker, bytes.subarray(bytes.length - (maximum - 3))]));
}

function goUnicodeCase(value: string, direction: "lower" | "upper"): string {
  return direction === "lower" ? lowerGoUnicode17(value) : upperGoUnicode17(value);
}

function goUnicodeSimpleCase(character: string, direction: "lower" | "upper"): string {
  return direction === "lower" ? lowerGoUnicode17(character) : upperGoUnicode17(character);
}

function goUnicodeTitleCase(character: string): string {
  if (isGoUnicode17Titlecase(character)) return character;
  const titlecaseLetters: Readonly<Record<string, string>> = {
    "Ǆ": "ǅ",
    "ǆ": "ǅ",
    "Ǉ": "ǈ",
    "ǉ": "ǈ",
    "Ǌ": "ǋ",
    "ǌ": "ǋ",
    "Ǳ": "ǲ",
    "ǳ": "ǲ",
  };
  return titlecaseLetters[character] ?? goUnicodeSimpleCase(character, "upper");
}

function isGoUnicodeSpace(character: string): boolean {
  return isGoUnicode17Space(character);
}

function isGoUpper(character: string): boolean {
  return isGoUnicode17Uppercase(character);
}

function isGoLower(character: string): boolean {
  return isGoUnicode17Lowercase(character);
}

function isGoTitle(character: string): boolean {
  return isGoUnicode17Titlecase(character);
}

function sprigTitle(value: string): string {
  let titleNext = true;
  let output = "";
  for (const character of value) {
    output += titleNext ? goUnicodeTitleCase(character) : character;
    titleNext = isGoTitleSeparator(character);
  }
  return output;
}

function isGoTitleSeparator(character: string): boolean {
  const codePoint = character.codePointAt(0) ?? 0;
  if (codePoint <= 0x7f) {
    return !((codePoint >= 0x30 && codePoint <= 0x39)
      || (codePoint >= 0x41 && codePoint <= 0x5a)
      || (codePoint >= 0x61 && codePoint <= 0x7a)
      || codePoint === 0x5f);
  }
  if (isGoUnicode17Letter(character) || isGoUnicode17Decimal(character)) return false;
  return isGoUnicodeSpace(character);
}

function sprigUntitle(value: string): string {
  let untitleNext = true;
  let output = "";
  for (const character of value) {
    if (isGoUnicodeSpace(character)) {
      output += character;
      untitleNext = true;
    } else {
      output += untitleNext ? goUnicodeSimpleCase(character, "lower") : character;
      untitleNext = false;
    }
  }
  return output;
}

function sprigSwapCase(value: string): string {
  let atWordStart = true;
  let output = "";
  for (const character of value) {
    if (isGoUpper(character) || isGoTitle(character)) {
      output += goUnicodeSimpleCase(character, "lower");
      atWordStart = false;
    } else if (isGoLower(character)) {
      output += atWordStart ? goUnicodeTitleCase(character) : goUnicodeSimpleCase(character, "upper");
      atWordStart = false;
    } else {
      output += character;
      atWordStart = isGoUnicodeSpace(character);
    }
  }
  return output;
}

function sprigCamelCase(value: string, pascal: boolean): string {
  const characters = [...value];
  if (characters.length === 0) return "";
  let output = "";
  let firstUpper = false;
  let current = "";
  let size = 0;
  let index = 0;

  for (; index < characters.length; index += 1) {
    current = characters[index] ?? "";
    size = current.length > 0 ? 1 : 0;
    if (!isSprigConnector(current)) {
      firstUpper = isGoUpper(current);
      current = goUnicodeSimpleCase(current, pascal ? "upper" : "lower");
      index += 1;
      break;
    }
    output += current;
  }
  if (index >= characters.length) {
    if (size !== 0) output += current;
    return output;
  }

  for (; index < characters.length; index += 1) {
    const previous = current;
    current = characters[index] ?? "";
    if (isSprigConnector(current) && isSprigConnector(previous)) {
      output += previous;
      continue;
    }
    if (isSprigConnector(previous)) {
      firstUpper = isGoUpper(current);
      current = goUnicodeSimpleCase(current, "upper");
    } else {
      if (firstUpper) {
        if (isGoUpper(current)) current = goUnicodeSimpleCase(current, "lower");
        else firstUpper = false;
      }
      output += previous;
    }
  }
  if (firstUpper && !pascal) current = goUnicodeSimpleCase(current, "lower");
  return output + current;
}

function isSprigConnector(character: string): boolean {
  return character === "-" || character === "_" || isGoUnicodeSpace(character);
}

function replaceSprigString(oldValue: unknown, newValue: unknown, value: unknown): string | GoStringLiteralValue {
  const source = templateStringBytes(value);
  const search = templateStringBytes(oldValue);
  const replacement = templateStringBytes(newValue);
  if (search.length === 0) {
    const output: Buffer[] = [replacement];
    for (let index = 0; index < source.length;) {
      const runeLength = utf8RuneLengthAt(source, index);
      output.push(source.subarray(index, index + runeLength), replacement);
      index += runeLength;
    }
    return templateStringFromBytes(Buffer.concat(output));
  }
  const output: Buffer[] = [];
  let offset = 0;
  while (offset <= source.length) {
    const found = source.indexOf(search, offset);
    if (found < 0) break;
    output.push(source.subarray(offset, found), replacement);
    offset = found + search.length;
  }
  output.push(source.subarray(offset));
  return templateStringFromBytes(Buffer.concat(output));
}

function utf8RuneLengthAt(bytes: Buffer, offset: number): number {
  const first = bytes[offset] ?? 0;
  if (first <= 0x7f) return 1;
  const second = bytes[offset + 1] ?? -1;
  const third = bytes[offset + 2] ?? -1;
  const fourth = bytes[offset + 3] ?? -1;
  const continuation = (byte: number): boolean => byte >= 0x80 && byte <= 0xbf;
  if (first >= 0xc2 && first <= 0xdf && continuation(second)) return 2;
  if (first >= 0xe0 && first <= 0xef && continuation(second) && continuation(third)
    && (first !== 0xe0 || second >= 0xa0) && (first !== 0xed || second <= 0x9f)) return 3;
  if (first >= 0xf0 && first <= 0xf4 && continuation(second) && continuation(third) && continuation(fourth)
    && (first !== 0xf0 || second >= 0x90) && (first !== 0xf4 || second <= 0x8f)) return 4;
  return 1;
}

type XStringsWordType = "invalid" | "number" | "upper" | "alphabet" | "connector" | "punctuation" | "other";

interface XStringsWord {
  type: XStringsWordType;
  word: string;
  remaining: string[];
}

function wordCase(value: string, separator: string): string {
  let { type, word, remaining } = nextXStringsWord([...value]);
  let output = "";

  while (remaining.length > 0) {
    if (type !== "connector") output += xStringsWordToLower(type, word, separator);
    const previousType = type;
    const previousWord = word;
    ({ type, word, remaining } = nextXStringsWord(remaining));

    if (previousType === "number") {
      while (type === "alphabet" || type === "number") {
        output += xStringsWordToLower(type, word, separator);
        ({ type, word, remaining } = nextXStringsWord(remaining));
      }
      if (type !== "invalid" && type !== "punctuation" && type !== "connector") output += separator;
      continue;
    }

    if (previousType === "connector") {
      output += xStringsWordToLower(previousType, previousWord, separator);
      continue;
    }

    if (previousType === "punctuation") continue;

    if (type !== "number") {
      if (type !== "connector" && type !== "punctuation") output += separator;
      continue;
    }

    if (remaining.length === 0) continue;
    const numberWord = word;
    ({ type, word, remaining } = nextXStringsWord(remaining));
    if (type !== "alphabet") {
      output += xStringsWordToLower("number", numberWord, separator);
      if (type !== "connector" && type !== "punctuation") output += separator;
      continue;
    }

    output += separator + xStringsWordToLower("number", numberWord, separator);
    while (type === "alphabet" || type === "number") {
      output += xStringsWordToLower(type, word, separator);
      ({ type, word, remaining } = nextXStringsWord(remaining));
    }
    if (type !== "invalid" && type !== "connector" && type !== "punctuation") output += separator;
  }

  return output + xStringsWordToLower(type, word, separator);
}

function nextXStringsWord(characters: string[]): XStringsWord {
  if (characters.length === 0) return { type: "invalid", word: "", remaining: [] };

  let offset = 1;
  const first = characters[0] ?? "";
  let type: XStringsWordType;
  const isConnector = (character: string): boolean => character === "-" || character === "_" || isGoUnicodeSpace(character);
  const isAlphabet = (character: string): boolean => isGoUnicode17Letter(character) && !isCjkLetter(character);
  const isNumber = (character: string): boolean => isGoUnicode17Number(character);
  const isPunctuation = (character: string): boolean => isGoUnicode17Punctuation(character);

  if (isConnector(first)) {
    type = "connector";
    while (offset < characters.length && isConnector(characters[offset] ?? "")) offset += 1;
  } else if (isPunctuation(first)) {
    type = "punctuation";
    while (offset < characters.length && isPunctuation(characters[offset] ?? "")) offset += 1;
  } else if (isGoUpper(first)) {
    type = "upper";
    if (offset < characters.length) {
      const second = characters[offset] ?? "";
      if (isGoUpper(second)) {
        let previousUpperStart = offset;
        offset += 1;
        while (offset < characters.length && isGoUpper(characters[offset] ?? "")) {
          previousUpperStart = offset;
          offset += 1;
        }
        if (offset < characters.length && isAlphabet(characters[offset] ?? "")) offset = previousUpperStart;
      } else if (isAlphabet(second)) {
        offset += 1;
        while (offset < characters.length) {
          const current = characters[offset] ?? "";
          if (!isAlphabet(current) || isGoUpper(current)) break;
          offset += 1;
        }
      }
    }
  } else if (isAlphabet(first)) {
    type = "alphabet";
    while (offset < characters.length) {
      const current = characters[offset] ?? "";
      if (!isAlphabet(current) || isGoUpper(current)) break;
      offset += 1;
    }
  } else if (isNumber(first)) {
    type = "number";
    while (offset < characters.length && isNumber(characters[offset] ?? "")) offset += 1;
  } else {
    type = "other";
    while (offset < characters.length) {
      const current = characters[offset] ?? "";
      if (isConnector(current) || isAlphabet(current) || isNumber(current) || isPunctuation(current)) break;
      offset += 1;
    }
  }

  return {
    type,
    word: characters.slice(0, offset).join(""),
    remaining: characters.slice(offset),
  };
}

function xStringsWordToLower(type: XStringsWordType, word: string, separator: string): string {
  if (type !== "upper" && type !== "connector") return word;
  let output = "";
  for (const character of word) {
    output += type === "connector" && (character === "-" || character === "_" || isGoUnicodeSpace(character))
      ? separator
      : type === "upper" && isGoUpper(character)
        ? goUnicodeSimpleCase(character, "lower")
        : character;
  }
  return output;
}

function isCjkLetter(character: string): boolean {
  const codePoint = character.codePointAt(0) ?? 0;
  return (codePoint >= 0x3400 && codePoint <= 0x4d85)
    || (codePoint >= 0x4e00 && codePoint <= 0x9fcc)
    || (codePoint >= 0x20000 && codePoint <= 0x2b81d);
}

function sprigInitials(value: string): string {
  let lastWasGap = true;
  let output = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const character = String.fromCodePoint(byte);
    if (isGoUnicodeSpace(character)) lastWasGap = true;
    else if (lastWasGap) {
      output += character;
      lastWasGap = false;
    }
  }
  return output;
}

function makeDictionary(values: unknown[]): Record<string, unknown> {
  if (values.length % 2 !== 0) throw new Error("dict expects an even number of arguments");
  const result: Record<string, unknown> = {};
  for (let index = 0; index < values.length; index += 2) result[String(values[index])] = values[index + 1];
  return result;
}

function mergeMaps(values: unknown[], overwrite: boolean): Record<string, unknown> {
  const destination = requireTemplateMapArgument(values[0]) ?? {};
  for (const value of values.slice(1)) {
    const source = requireTemplateMapArgument(value);
    if (source === undefined) continue;
    mergeTemplateMapsInto(destination, source, overwrite, new WeakMap());
  }
  return destination;
}

function mergeTemplateMapsInto(
  destination: Record<string, unknown>,
  source: Record<string, unknown>,
  overwrite: boolean,
  visited: WeakMap<object, WeakSet<object>>,
): void {
  let visitedSources = visited.get(destination);
  if (visitedSources?.has(source)) return;
  if (!visitedSources) {
    visitedSources = new WeakSet();
    visited.set(destination, visitedSources);
  }
  visitedSources.add(source);

  for (const [key, sourceValue] of Object.entries(source)) {
    const destinationHasKey = Object.hasOwn(destination, key);
    const destinationValue = destination[key];
    if (sourceValue === null || sourceValue === undefined) {
      if (overwrite) destination[key] = sourceValue;
      continue;
    }

    if (isRecord(sourceValue) && isRecord(destinationValue)) {
      if (Object.keys(sourceValue).length === 0 && Object.keys(destinationValue).length === 0) {
        destination[key] = sourceValue;
      } else {
        mergeTemplateMapsInto(destinationValue, sourceValue, overwrite, visited);
      }
      continue;
    }

    if (overwrite || !destinationHasKey || isTemplateMergeZeroValue(destinationValue)) destination[key] = sourceValue;
  }
}

function isTemplateMergeZeroValue(value: unknown): boolean {
  return !(value instanceof GoComplexValue) && isEmpty(value);
}

function serializeJson(value: unknown, pretty: boolean, escapeHtml: boolean, must: boolean): string {
  try {
    const cycleType = findTemplateSerializationCycle(value);
    if (cycleType !== undefined) throw new Error(`json: unsupported value: encountered a cycle via ${cycleType}`);
    const serialized = JSON.stringify(
      normalizeTemplateJsonValue(value),
      (_key, item: unknown) => {
        if (item instanceof GoStringLiteralValue) return item.toString();
        if (item instanceof GoUint8Value) return item.value;
        if (item instanceof GoFloatValue) return item.value;
        if (item instanceof Number) return item.valueOf();
        if (item instanceof GoIntValue) return jsonRawInteger(item.value);
        if (item instanceof GoDurationValue) return jsonRawInteger(item.nanoseconds);
        if (item instanceof GoInt64Value) return jsonRawInteger(item.value);
        if (typeof item === "bigint") return jsonRawInteger(item);
        return item;
      },
      pretty ? 2 : undefined,
    );
    if (serialized === undefined) return "";
    return escapeHtml
      ? serialized.replaceAll("&", "\\u0026").replaceAll("<", "\\u003c").replaceAll(">", "\\u003e").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029")
      : serialized;
  } catch (error) {
    if (must) throw error;
    return "";
  }
}

function findTemplateSerializationCycle(value: unknown): string | undefined {
  if (!isSerializationContainer(value)) return undefined;

  const active = new WeakSet<object>();
  const visited = new WeakSet<object>();
  const stack: { readonly value: object; readonly children: readonly unknown[]; index: number }[] = [];
  active.add(value);
  stack.push({ value, children: serializationChildren(value), index: 0 });

  while (stack.length > 0) {
    const frame = stack.at(-1);
    if (!frame) break;
    if (frame.index >= frame.children.length) {
      active.delete(frame.value);
      visited.add(frame.value);
      stack.pop();
      continue;
    }

    const child = frame.children[frame.index];
    frame.index += 1;
    if (!isSerializationContainer(child)) continue;
    if (active.has(child)) return templateTypeOf(child);
    if (visited.has(child)) continue;
    active.add(child);
    stack.push({ value: child, children: serializationChildren(child), index: 0 });
  }

  return undefined;
}

function isSerializationContainer(value: unknown): value is Record<string, unknown> | unknown[] {
  return Array.isArray(value) || isRecord(value);
}

function serializationChildren(value: Record<string, unknown> | unknown[]): readonly unknown[] {
  return Array.isArray(value) ? value : Object.values(value);
}

function normalizeTemplateJsonValue(value: unknown, seen = new Map<object, unknown>()): unknown {
  if (isGoSemver(value)) return value[goSemverNormalized];
  if (value instanceof GoSprigCertificateValue) return { Cert: value.Cert, Key: value.Key };
  if (Buffer.isBuffer(value)) return value.toString("base64");
  if (value === null || typeof value !== "object") return value;
  const existing = seen.get(value);
  if (existing !== undefined) return existing;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(normalizeTemplateJsonValue(item, seen));
    return copy;
  }
  if (isRecord(value)) {
    const fields = (value as GoStructSerializable)[goStructFields];
    if (fields !== undefined) {
      const copy = Object.create(null) as Record<string, unknown>;
      seen.set(value, copy);
      for (const [sourceField, jsonField, , omitEmpty] of fields) {
        if (!Object.hasOwn(value, sourceField)) continue;
        const fieldValue = value[sourceField];
        if (omitEmpty && isEmpty(fieldValue)) continue;
        copy[jsonField] = normalizeTemplateJsonValue(fieldValue, seen);
      }
      return copy;
    }
    const copy = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value).sort(compareUtf8)) copy[key] = normalizeTemplateJsonValue(value[key], seen);
    const sortedCopy = new Proxy(copy, {
      ownKeys: (target) => Object.keys(target).sort(compareUtf8),
    });
    seen.set(value, sortedCopy);
    return sortedCopy;
  }
  return value;
}

function jsonRawInteger(value: bigint): unknown {
  return (JSON as unknown as { rawJSON(source: string): unknown }).rawJSON(value.toString());
}

function parseJsonOrError(value: string, array: boolean): unknown {
  try {
    const parsed: unknown = JSON.parse(value);
    if (array) {
      if (parsed === null) return [];
      if (!Array.isArray(parsed)) throw new Error(goJsonUnmarshalTypeError(parsed, "[]interface {}"));
      return wrapJsonFloat64Numbers(parsed);
    }
    if (parsed === null) return null;
    if (!isRecord(parsed)) throw new Error(goJsonUnmarshalTypeError(parsed, "map[string]interface {}"));
    return wrapJsonFloat64Numbers(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return array ? [message] : { Error: message };
  }
}

function goJsonUnmarshalTypeError(value: unknown, target: string): string {
  const sourceType = Array.isArray(value) ? "array"
    : typeof value === "number" ? "number"
      : typeof value === "boolean" ? "bool"
        : typeof value === "string" ? "string"
          : "object";
  return `json: cannot unmarshal ${sourceType} into Go value of type ${target}`;
}

function goYamlUnmarshalTypeError(value: unknown, target: string): string {
  const sourceType = value === null ? "null"
    : Array.isArray(value) ? "array"
      : value instanceof Number || typeof value === "number" ? "number"
        : typeof value === "boolean" ? "bool"
          : typeof value === "string" ? "string"
            : "object";
  return `error unmarshaling JSON: while decoding JSON: json: cannot unmarshal ${sourceType} into Go value of type ${target}`;
}

function wrapJsonFloat64Numbers(value: unknown): unknown {
  if (typeof value === "number") return new Number(value);
  if (Array.isArray(value)) return value.map(wrapJsonFloat64Numbers);
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, wrapJsonFloat64Numbers(child)]));
  return value;
}

function wrapTomlFloat64Numbers(value: unknown, source: string): unknown {
  if (typeof value === "number") return new Number(value);
  if (typeof value === "bigint") {
    if (value < -(1n << 63n) || value > (1n << 63n) - 1n) throw new Error(tomlInt64RangeError(source, value));
    return value;
  }
  if (Array.isArray(value)) return value.map((child) => wrapTomlFloat64Numbers(child, source));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, wrapTomlFloat64Numbers(child, source)]));
  return value;
}

function tomlInt64RangeError(source: string, value: bigint): string {
  const lines = source.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^\s*(?:"([^"]+)"|'([^']+)'|([\w.-]+))\s*=\s*([+-]?\d+)\s*(?:#.*)?$/u.exec(lines[index] ?? "");
    const literal = match?.[4];
    if (literal !== undefined && BigInt(literal) === value) {
      return `toml: line ${index + 1} (last key "${match?.[1] ?? match?.[2] ?? match?.[3] ?? ""}"): ${value} is out of range for int64`;
    }
  }
  return `toml: integer ${value} is out of range for int64`;
}

function checkedNonnegativeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative safe integer`);
  return value;
}

const minimumGoDurationNanoseconds = -(1n << 63n);
const maximumGoDurationNanoseconds = (1n << 63n) - 1n;

function parseGoDurationNanoseconds(value: string): bigint | undefined {
  if (value === "0") return 0n;
  const sign = value.startsWith("-") ? -1n : 1n;
  const source = value.startsWith("-") || value.startsWith("+") ? value.slice(1) : value;
  if (source === "") return undefined;
  const units: Readonly<Record<string, bigint>> = {
    ns: 1n,
    us: 1_000n,
    "µs": 1_000n,
    "μs": 1_000n,
    ms: 1_000_000n,
    s: 1_000_000_000n,
    m: 60_000_000_000n,
    h: 3_600_000_000_000n,
  };
  const partPattern = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/gyu;
  let offset = 0;
  let total = 0n;
  while (offset < source.length) {
    partPattern.lastIndex = offset;
    const match = partPattern.exec(source);
    if (!match) return undefined;
    const amount = match[1] ?? "";
    const unit = units[match[2] ?? ""];
    if (unit === undefined) return undefined;
    const [whole = "0", fraction = ""] = amount.split(".");
    total += BigInt(whole === "" ? "0" : whole) * unit;
    if (fraction !== "") {
      const significantFraction = fraction.slice(0, 18);
      total += BigInt(significantFraction) * unit / 10n ** BigInt(significantFraction.length);
    }
    offset = partPattern.lastIndex;
  }
  const signedTotal = total * sign;
  return signedTotal < minimumGoDurationNanoseconds || signedTotal > maximumGoDurationNanoseconds ? undefined : signedTotal;
}

function parseHelmDurationNanoseconds(value: unknown): bigint | undefined {
  if (value instanceof GoFloatValue) return numberSecondsToGoDurationNanoseconds(value.value);
  if (value instanceof GoIntValue) return numberSecondsToGoDurationNanoseconds(Number(value.value));
  if (value instanceof Number) return numberSecondsToGoDurationNanoseconds(value.valueOf());
  if (value instanceof GoDurationValue) return value.nanoseconds;
  if (value instanceof GoInt64Value) return numberSecondsToGoDurationNanoseconds(Number(value.value));
  if (typeof value === "number") return numberSecondsToGoDurationNanoseconds(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  const parsedDuration = parseGoDurationNanoseconds(trimmed);
  if (parsedDuration !== undefined) return parsedDuration;
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/iu.test(trimmed)) return undefined;
  return numberSecondsToGoDurationNanoseconds(Number(trimmed));
}

function numberSecondsToGoDurationNanoseconds(seconds: number): bigint | undefined {
  if (!Number.isFinite(seconds)) return undefined;
  const nanoseconds = Math.trunc(seconds * 1_000_000_000);
  if (!Number.isFinite(nanoseconds) || nanoseconds < Number(minimumGoDurationNanoseconds) || nanoseconds >= 9_223_372_036_854_775_808) return undefined;
  return BigInt(nanoseconds);
}

function requireGoDurationNanoseconds(value: unknown, must = true): bigint {
  const parsed = parseHelmDurationNanoseconds(value);
  if (parsed !== undefined) return parsed;
  if (!must) return 0n;
  if (typeof value === "string") {
    if (value.trim() === "") throw new Error("empty duration");
    throw new Error(`could not parse duration ${JSON.stringify(value)}`);
  }
  if (value === null || value === undefined) throw new Error("invalid duration");
  if (value instanceof GoFloatValue) throw new Error("invalid duration seconds: " + String(value.value));
  if (value instanceof Number) throw new Error(`invalid duration seconds: ${String(value.valueOf())}`);
  if (typeof value === "number") throw new Error(`invalid duration seconds: ${String(value)}`);
  throw new Error(`unsupported duration type ${templateTypeOf(value)}`);
}

function durationIntegerResult(value: bigint): GoInt64Value {
  return new GoInt64Value(value);
}

function durationSeconds(value: unknown): number {
  return Number(requireGoDurationNanoseconds(value, false)) / 1_000_000_000;
}

function sprigDurationSeconds(value: unknown): bigint {
  let seconds = 0n;
  if (typeof value === "string" && /^[+-]?\d+$/u.test(value)) {
    try {
      seconds = BigInt(value);
    } catch {
      seconds = 0n;
    }
  } else if (value instanceof GoIntValue) {
    seconds = value.value;
  } else if (value instanceof GoFloatValue && Number.isFinite(value.value) && Number.isInteger(value.value)) {
    seconds = BigInt(value.value);
  } else if (value instanceof Number && Number.isFinite(value.valueOf()) && Number.isInteger(value.valueOf())) {
    seconds = BigInt(value.valueOf());
  } else if (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value)) {
    seconds = BigInt(value);
  } else if (value instanceof GoInt64Value) {
    seconds = value.value;
  }
  const maximumInt64 = (1n << 63n) - 1n;
  const minimumInt64 = -(1n << 63n);
  if (seconds > maximumInt64) seconds = maximumInt64;
  if (seconds < minimumInt64) seconds = minimumInt64;
  return BigInt.asIntN(64, seconds * 1_000_000_000n);
}

function formatGoDurationNanoseconds(value: bigint): string {
  if (value === 0n) return "0s";
  const sign = value < 0n ? "-" : "";
  const nanoseconds = value < 0n ? -value : value;
  if (nanoseconds < 1_000n) return `${sign}${nanoseconds}ns`;
  if (nanoseconds < 1_000_000n) return `${sign}${formatDurationFraction(nanoseconds, 1_000n, 3)}µs`;
  if (nanoseconds < 1_000_000_000n) return `${sign}${formatDurationFraction(nanoseconds, 1_000_000n, 6)}ms`;

  const hours = nanoseconds / 3_600_000_000_000n;
  const minutes = nanoseconds % 3_600_000_000_000n / 60_000_000_000n;
  const seconds = nanoseconds % 60_000_000_000n;
  if (hours > 0n) return `${sign}${hours}h${minutes}m${formatDurationFraction(seconds, 1_000_000_000n, 9)}s`;
  if (minutes > 0n) return `${sign}${minutes}m${formatDurationFraction(seconds, 1_000_000_000n, 9)}s`;
  return `${sign}${formatDurationFraction(seconds, 1_000_000_000n, 9)}s`;
}

function formatDurationFraction(value: bigint, divisor: bigint, digits: number): string {
  const whole = value / divisor;
  const fraction = value % divisor;
  if (fraction === 0n) return `${whole}`;
  const decimal = fraction.toString().padStart(digits, "0").replace(/0+$/u, "");
  return `${whole}.${decimal}`;
}

function formatSprigDurationRound(value: unknown): string {
  let nanoseconds = 0n;
  if (typeof value === "string") nanoseconds = parseGoDurationNanoseconds(value) ?? 0n;
  else if (value instanceof GoFloatValue && Number.isFinite(value.value) && Number.isInteger(value.value)) nanoseconds = BigInt(value.value);
  else if (value instanceof Number && Number.isFinite(value.valueOf()) && Number.isInteger(value.valueOf())) nanoseconds = BigInt(value.valueOf());
  else if (typeof value === "number" && Number.isFinite(value) && Number.isInteger(value)) nanoseconds = BigInt(value);
  else if (value instanceof GoInt64Value) nanoseconds = value.value;
  else if (value instanceof Date && Number.isFinite(value.getTime())) nanoseconds = BigInt(Date.now() - value.getTime()) * 1_000_000n;
  const magnitude = nanoseconds < 0n ? -nanoseconds : nanoseconds;
  const units: ReadonlyArray<readonly [bigint, string]> = [
    [31_536_000_000_000_000n, "y"],
    [2_592_000_000_000_000n, "mo"],
    [86_400_000_000_000n, "d"],
    [3_600_000_000_000n, "h"],
    [60_000_000_000n, "m"],
    [1_000_000_000n, "s"],
  ];
  for (const [unit, suffix] of units) {
    if (magnitude > unit) return `${magnitude / unit}${suffix}`;
  }
  return "0s";
}

function roundGoDuration(value: bigint, multiplier: bigint): bigint {
  if (multiplier <= 0n) return value;
  const quotient = value / multiplier;
  const remainder = value % multiplier;
  const magnitude = remainder < 0n ? -remainder : remainder;
  if (magnitude * 2n < multiplier) return value;
  return (quotient + (value < 0n ? -1n : 1n)) * multiplier;
}

function truncateGoDuration(value: bigint, multiplier: bigint): bigint {
  return multiplier <= 0n ? value : value / multiplier * multiplier;
}

function parseGoDurationMilliseconds(value: string): number | undefined {
  if (value === "0") return 0;
  const sign = value.startsWith("-") ? -1 : 1;
  const source = value.startsWith("-") || value.startsWith("+") ? value.slice(1) : value;
  if (source === "") return undefined;
  const unitMilliseconds: Readonly<Record<string, number>> = {
    ns: 0.000001,
    us: 0.001,
    "µs": 0.001,
    "μs": 0.001,
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
  };
  const partPattern = /(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/gyu;
  let offset = 0;
  let total = 0;
  while (offset < source.length) {
    partPattern.lastIndex = offset;
    const match = partPattern.exec(source);
    if (!match) return undefined;
    total += Number(match[1]) * (unitMilliseconds[match[2] ?? ""] ?? Number.NaN);
    offset = partPattern.lastIndex;
  }
  const signedTotal = sign * total;
  return Number.isFinite(signedTotal) && Math.abs(signedTotal) <= 9_223_372_036_854 ? signedTotal : undefined;
}

function modifyDate(duration: string, value: unknown, must: boolean): Date {
  const date = requireTemplateTimeArgument(value);
  const durationMs = parseGoDurationMilliseconds(duration);
  if (durationMs === undefined) {
    if (must) throw new Error(`invalid duration ${JSON.stringify(duration)}`);
    return date;
  }
  return addGoDateDuration(date, durationMs);
}

function regexFindAll(pattern: string, value: string, countValue: number): string[] {
  const count = requireInteger(countValue, "regexFindAll count");
  if (count === 0) return [];
  const matcher = RE2JS.compile(pattern).matcher(value);
  const matches: string[] = [];
  while ((count < 0 || matches.length < count) && matcher.find()) matches.push(matcher.group() ?? "");
  return matches;
}

function regexFind(pattern: string, value: string): string {
  const matcher = RE2JS.compile(pattern).matcher(value);
  return matcher.find() ? matcher.group() ?? "" : "";
}

function regexReplaceAll(pattern: string, value: string, replacement: string, literal: boolean): string {
  const compiled = RE2JS.compile(pattern);
  const matcher = compiled.matcher(value);
  const names = matcher.namedGroups;
  let output = "";
  let previousEnd = 0;
  while (matcher.find()) {
    const start = matcher.start();
    const end = matcher.end();
    output += value.slice(previousEnd, start);
    output += literal ? replacement : expandGoRegexReplacement(replacement, matcher, names);
    previousEnd = end;
  }
  return output + value.slice(previousEnd);
}

function expandGoRegexReplacement(
  template: string,
  matcher: ReturnType<RE2JS["matcher"]>,
  namedGroups: Record<string, number>,
): string {
  let output = "";
  let offset = 0;
  while (offset < template.length) {
    const dollar = template.indexOf("$", offset);
    if (dollar < 0) {
      output += template.slice(offset);
      break;
    }
    output += template.slice(offset, dollar);
    if (template[dollar + 1] === "$") {
      output += "$";
      offset = dollar + 2;
      continue;
    }
    const braced = template[dollar + 1] === "{";
    const nameStart = dollar + (braced ? 2 : 1);
    let nameEnd = nameStart;
    while (nameEnd < template.length) {
      const codePoint = template.codePointAt(nameEnd);
      if (codePoint === undefined) break;
      const character = String.fromCodePoint(codePoint);
      if (!isGoUnicode17Letter(character) && !isGoUnicode17Decimal(character) && character !== "_") break;
      nameEnd += character.length;
    }
    if (nameEnd === nameStart || (braced && template[nameEnd] !== "}")) {
      output += "$";
      offset = dollar + 1;
      continue;
    }
    const name = template.slice(nameStart, nameEnd);
    offset = braced ? nameEnd + 1 : nameEnd;
    if (/^\d+$/u.test(name)) {
      const groupIndex = Number(name);
      if (Number.isSafeInteger(groupIndex) && groupIndex <= matcher.groupCount()) output += matcher.group(groupIndex) ?? "";
    } else if (Object.hasOwn(namedGroups, name)) {
      output += matcher.group(namedGroups[name] ?? -1) ?? "";
    }
  }
  return output;
}

function regexSplit(pattern: string, value: string, countValue: number): string[] {
  const count = requireInteger(countValue, "regexSplit count");
  if (count === 0) return [];
  return RE2JS.compile(pattern).split(value, count < 0 ? -1 : count);
}

function quoteRegexMeta(value: string): string {
  const specialCharacters = "\\.+*?()|[]{}^$";
  return [...value].map((character) => specialCharacters.includes(character) ? `\\${character}` : character).join("");
}

function parseTemplateUrl(value: string): Record<string, string> {
  let parsed: URL;
  try {
    parsed = new URL(value, "http://helm.invalid");
  } catch (error) {
    throw new Error(`unable to parse url: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/u.exec(value);
  const scheme = schemeMatch?.[1] ?? "";
  const remainder = schemeMatch ? value.slice(schemeMatch[0].length) : value;
  const hasAuthority = remainder.startsWith("//");
  const opaque = scheme !== "" && !hasAuthority ? remainder.split(/[?#]/u, 1)[0] ?? "" : "";
  let urlPath = "";
  if (opaque === "") {
    const rawPath = value.split(/[?#]/u, 1)[0] ?? "";
    const parsedPath = hasAuthority || scheme !== "" ? parsed.pathname : rawPath;
    urlPath = decodeUrlPart(parsedPath);
  }
  const authority = hasAuthority ? /^\/\/([^/?#]*)/u.exec(remainder)?.[1] ?? "" : "";
  const host = authority.slice(authority.lastIndexOf("@") + 1).replaceAll("%25", "%");
  let userInfo = "";
  if (parsed.username !== "") userInfo = parsed.username;
  if (parsed.password !== "") userInfo += `:${parsed.password}`;
  const hostname = host.startsWith("[")
    ? host.slice(1, host.indexOf("]"))
    : host.replace(/:\d*$/u, "");
  return {
    scheme,
    host,
    hostname: hasAuthority ? hostname : "",
    path: urlPath,
    query: parsed.search.startsWith("?") ? parsed.search.slice(1) : "",
    opaque,
    fragment: parsed.hash.startsWith("#") ? decodeUrlPart(parsed.hash.slice(1)) : "",
    userinfo: userInfo,
  };
}

function joinTemplateUrl(value: unknown): string {
  const mapping = requireTemplateMapArgument(value) ?? {};
  const get = (key: string): string => {
    const field = mapping[key];
    if (field === undefined || field === null) return "";
    if (typeof field !== "string") throw new Error(`unable to parse ${key} key, must be of type string`);
    return field;
  };
  const scheme = get("scheme");
  const host = get("host");
  const urlPath = get("path");
  const query = get("query");
  const opaque = get("opaque");
  const fragment = get("fragment");
  const userinfo = get("userinfo");
  let result: string;
  if (opaque !== "") {
    result = `${scheme === "" ? "" : `${scheme}:`}${opaque}`;
  } else {
    result = scheme === "" ? "" : `${scheme}:`;
    if (host !== "" || userinfo !== "") {
      result += `//${userinfo === "" ? "" : `${userinfo}@`}${host}`;
      if (urlPath !== "" && !urlPath.startsWith("/")) result += "/";
    }
    result += escapeUrlPath(urlPath);
  }
  if (query !== "") result += `?${query}`;
  if (fragment !== "") result += `#${escapeUrlFragment(fragment)}`;
  return result;
}

function decodeUrlPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    throw new Error(`invalid URL escape: ${value}`, { cause: error });
  }
}

function escapeUrlPath(value: string): string {
  return encodeURI(value).replaceAll("?", "%3F").replaceAll("#", "%23");
}

function escapeUrlFragment(value: string): string {
  return encodeURI(value).replaceAll("#", "%23");
}

const masterPasswordSeed = "com.lyndir.masterpassword";
const passwordTemplates: Readonly<Record<string, readonly string[]>> = {
  maximum: ["anoxxxxxxxxxxxxxxxxx", "axxxxxxxxxxxxxxxxxno"],
  long: ["CvcvnoCvcvCvcv", "CvcvCvcvnoCvcv", "CvcvCvcvCvcvno", "CvccnoCvcvCvcv", "CvccCvcvnoCvcv", "CvccCvcvCvcvno", "CvcvnoCvccCvcv", "CvcvCvccnoCvcv", "CvcvCvccCvcvno", "CvcvnoCvcvCvcc", "CvcvCvcvnoCvcc", "CvcvCvcvCvccno", "CvccnoCvccCvcv", "CvccCvccnoCvcv", "CvccCvccCvcvno", "CvcvnoCvccCvcc", "CvcvCvccnoCvcc", "CvcvCvccCvccno", "CvccnoCvcvCvcc", "CvccCvcvnoCvcc", "CvccCvcvCvccno"],
  medium: ["CvcnoCvc", "CvcCvcno"],
  short: ["Cvcn"],
  basic: ["aaanaaan", "aannaaan", "aaannaaa"],
  pin: ["nnnn"],
};
const passwordCharacters: Readonly<Record<string, string>> = {
  V: "AEIOU",
  C: "BCDFGHJKLMNPQRSTVWXYZ",
  v: "aeiou",
  c: "bcdfghjklmnpqrstvwxyz",
  A: "AEIOUBCDFGHJKLMNPQRSTVWXYZ",
  a: "AEIOUaeiouBCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz",
  n: "0123456789",
  o: "@&%?,=[]_:-+*$#!'^~;()/.",
  x: "AEIOUaeiouBCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz0123456789!@#$%^&*()",
};

function bcryptTemplate(value: string): string {
  try {
    if (bcrypt.truncates(value)) return "failed to encrypt string with bcrypt: bcrypt: password length exceeds 72 bytes";
    const salt = bcrypt.genSaltSync(10).replace(/^\$2b\$/u, "$2a$");
    return bcrypt.hashSync(value, salt);
  } catch (error) {
    return "failed to encrypt string with bcrypt: " + (error instanceof Error ? error.message : String(error));
  }
}

function htpasswdTemplate(username: string, password: string): string {
  if (username.includes(":")) return "invalid username: " + username;
  return username + ":" + bcryptTemplate(password);
}

function randomBytesTemplate(count: number): string {
  if (count < 0) throw new Error("randBytes count must be non-negative");
  return randomBytes(count).toString("base64");
}

function deriveSprigPassword(counter: number, passwordType: string, password: string, user: string, site: string): string {
  if (counter < 0 || counter > 0xffff_ffff) throw new Error("derivePassword counter must be an unsigned 32-bit integer");
  const templates = passwordTemplates[passwordType];
  if (!templates) return "cannot find password template " + passwordType;
  const userBytes = Buffer.from(user, "utf8");
  const siteBytes = Buffer.from(site, "utf8");
  const userLength = Buffer.alloc(4);
  const siteLength = Buffer.alloc(4);
  const counterBytes = Buffer.alloc(4);
  userLength.writeUInt32BE(userBytes.length);
  siteLength.writeUInt32BE(siteBytes.length);
  counterBytes.writeUInt32BE(counter);
  const salt = Buffer.concat([Buffer.from(masterPasswordSeed), userLength, userBytes]);
  let key: Buffer;
  try {
    key = scryptSync(password, salt, 64, { N: 32_768, r: 8, p: 2, maxmem: 128 * 1024 * 1024 });
  } catch (error) {
    return "failed to derive password: " + (error instanceof Error ? error.message : String(error));
  }
  const seed = createHmac("sha256", key).update(Buffer.concat([
    Buffer.from(masterPasswordSeed), siteLength, siteBytes, counterBytes,
  ])).digest();
  const template = templates[(seed[0] ?? 0) % templates.length] ?? "";
  return [...template].map((character, index) => {
    const choices = passwordCharacters[character] ?? "";
    return choices[(seed[index + 1] ?? 0) % choices.length] ?? "";
  }).join("");
}

function encryptTemplateAes(password: string, plaintext: string): string {
  if (plaintext === "") return "";
  const key = Buffer.alloc(32);
  Buffer.from(password, "utf8").copy(key, 0, 0, 32);
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return Buffer.concat([iv, ciphertext]).toString("base64");
}

function decryptTemplateAes(password: string, ciphertext: string): string {
  if (ciphertext === "") return "";
  const normalized = ciphertext.replace(/[\r\n]/gu, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(normalized)) {
    throw new Error("invalid base64 ciphertext");
  }
  const encrypted = Buffer.from(normalized, "base64");
  if (encrypted.length < 32 || encrypted.length % 16 !== 0) throw new Error("invalid AES ciphertext length");
  const key = Buffer.alloc(32);
  Buffer.from(password, "utf8").copy(key, 0, 0, 32);
  const iv = encrypted.subarray(0, 16);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([decipher.update(encrypted.subarray(16)), decipher.final()]).toString("utf8");
}

function generateHelmPrivateKey(type: string): string {
  try {
    if (type === "" || type === "rsa") {
      return generateKeyPairSync("rsa", {
        modulusLength: 4096,
        publicExponent: 0x10001,
        privateKeyEncoding: { type: "pkcs1", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).privateKey;
    }
    if (type === "ecdsa") {
      return generateKeyPairSync("ec", {
        namedCurve: "prime256v1",
        privateKeyEncoding: { type: "sec1", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).privateKey;
    }
    if (type === "ed25519") {
      return generateKeyPairSync("ed25519", {
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).privateKey;
    }
    if (type === "dsa") {
      const key = generateKeyPairSync("dsa", {
        modulusLength: 2048,
        divisorLength: 256,
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      }).privateKey;
      return dsaPkcs8ToTraditionalPem(key);
    }
    return "Unknown type " + type;
  } catch (error) {
    return "failed to generate private key: " + (error instanceof Error ? error.message : String(error));
  }
}

function dsaPkcs8ToTraditionalPem(privateKey: string): string {
  const parsed = asn1Parts(forge.asn1.fromDer(pemDer(privateKey)));
  const algorithm = asn1Parts(parsed[1] ?? emptyAsn1Node());
  if (asn1OidValue(algorithm[0] ?? emptyAsn1Node()) !== "1.2.840.10040.4.1") throw new Error("invalid DSA private key algorithm");
  const parameters = asn1Parts(algorithm[1] ?? emptyAsn1Node());
  const p = asn1IntegerValue(parameters[0] ?? emptyAsn1Node());
  const q = asn1IntegerValue(parameters[1] ?? emptyAsn1Node());
  const g = asn1IntegerValue(parameters[2] ?? emptyAsn1Node());
  const privateOctets = asn1StringValue(parsed[2] ?? emptyAsn1Node());
  const x = asn1IntegerValue(forge.asn1.fromDer(privateOctets));
  const y = modPowBigInt(g, x, p);
  const dsaPrivateKey = asn1Sequence([0n, p, q, g, y, x].map(asn1Integer));
  return encodePem("DSA PRIVATE KEY", asn1Buffer(dsaPrivateKey));
}

function modPowBigInt(baseValue: bigint, exponentValue: bigint, modulus: bigint): bigint {
  let base = baseValue % modulus;
  let exponent = exponentValue;
  let result = 1n;
  while (exponent > 0n) {
    if ((exponent & 1n) === 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
    exponent >>= 1n;
  }
  return result;
}

function pemDer(value: string): string {
  const match = /^-----BEGIN [^-]+-----\s*([\s\S]*?)\s*-----END [^-]+-----\s*$/u.exec(value);
  if (!match) throw new Error("invalid PEM private key");
  return decodeStrictBase64(match[1] ?? "").toString("binary");
}

function decodeStrictBase64(value: string): Buffer {
  const normalized = value.replace(/[\r\n]/gu, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(normalized)) {
    throw new Error("invalid base64 data");
  }
  return Buffer.from(normalized, "base64");
}

function asn1Sequence(children: forge.asn1.Asn1[]): forge.asn1.Asn1 {
  return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SEQUENCE, true, children);
}

function asn1Integer(value: bigint): forge.asn1.Asn1 {
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = "0" + hex;
  let bytes = Buffer.from(hex, "hex");
  if ((bytes[0] ?? 0) >= 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.INTEGER, false, bytes.toString("binary"));
}

function asn1Parts(node: forge.asn1.Asn1): forge.asn1.Asn1[] {
  if (!Array.isArray(node.value)) throw new Error("invalid ASN.1 structure");
  return node.value;
}

function asn1StringValue(node: forge.asn1.Asn1): string {
  if (typeof node.value !== "string") throw new Error("invalid ASN.1 string");
  return node.value;
}

function asn1IntegerValue(node: forge.asn1.Asn1): bigint {
  const bytes = Buffer.from(asn1StringValue(node), "binary");
  if (bytes.length === 0) return 0n;
  return BigInt("0x" + bytes.toString("hex"));
}

function asn1OidValue(node: forge.asn1.Asn1): string {
  return forge.asn1.derToOid(asn1StringValue(node));
}

function asn1Buffer(node: forge.asn1.Asn1): Buffer {
  return Buffer.from(forge.asn1.toDer(node).getBytes(), "binary");
}

function emptyAsn1Node(): forge.asn1.Asn1 {
  return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, "");
}

function encodePem(type: string, der: Buffer): string {
  const lines = der.toString("base64").match(/.{1,64}/gu) ?? [];
  return "-----BEGIN " + type + "-----\n" + lines.join("\n") + "\n-----END " + type + "-----\n";
}

function buildCustomTemplateCertificate(certificateBase64: string, privateKeyBase64: string): GoSprigCertificateValue {
  const certificate = decodeStrictBase64(certificateBase64).toString("utf8");
  const privateKey = decodeStrictBase64(privateKeyBase64).toString("utf8");
  try {
    new X509Certificate(certificate);
  } catch (error) {
    throw new Error("error parsing certificate: " + (error instanceof Error ? error.message : String(error)), { cause: error });
  }
  try {
    createPrivateKey(privateKey);
  } catch (error) {
    throw new Error("error parsing private key: " + (error instanceof Error ? error.message : String(error)), { cause: error });
  }
  return new GoSprigCertificateValue(certificate, privateKey);
}

function generateTemplateCertificate(
  commonName: string,
  ipAddressesValue: unknown,
  dnsNamesValue: unknown,
  daysValid: number,
  isCertificateAuthority: boolean,
  suppliedPrivateKey?: string,
  caValue?: unknown,
): GoSprigCertificateValue {
  const ipAddresses = certificateStringArray(ipAddressesValue, "ip");
  const dnsNames = certificateStringArray(dnsNamesValue, "alternate dns name");
  const subjectPrivateKey = suppliedPrivateKey === undefined
    ? generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicExponent: 0x10001,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    }).privateKey
    : suppliedPrivateKey;
  const subjectKey = createPrivateKey(subjectPrivateKey);
  const subjectPublicKey = createPublicKey(subjectKey);
  const subjectName = certificateName(commonName);
  const now = new Date();
  const notAfter = new Date(now.getTime() + daysValid * 86_400_000);

  let issuerName = subjectName;
  let signingKey = subjectKey;
  if (caValue !== undefined) {
    const ca = requireTemplateCertificate(caValue);
    const caCertificate = new X509Certificate(ca.Cert);
    issuerName = certificateSubjectName(caCertificate);
    signingKey = createPrivateKey(ca.Key);
  }

  const signatureAlgorithm = certificateSignatureAlgorithm(signingKey);
  const extensions = certificateExtensions(isCertificateAuthority, ipAddresses, dnsNames);
  const tbsCertificate = asn1Sequence([
    asn1Context(0, asn1Integer(2n)),
    asn1Integer(BigInt("0x" + randomBytes(16).toString("hex"))),
    signatureAlgorithm,
    issuerName,
    asn1Sequence([asn1Time(now), asn1Time(notAfter)]),
    subjectName,
    forge.asn1.fromDer(subjectPublicKey.export({ type: "spki", format: "der" }).toString("binary")),
    asn1Context(3, asn1Sequence(extensions)),
  ]);
  const tbsDer = asn1Buffer(tbsCertificate);
  const signature = sign(signatureAlgorithmForKey(signingKey), tbsDer, signingKey);
  const certificateDer = asn1Buffer(asn1Sequence([
    tbsCertificate,
    signatureAlgorithm,
    asn1BitString(signature, 0),
  ]));
  return new GoSprigCertificateValue(encodePem("CERTIFICATE", certificateDer), subjectPrivateKey);
}

function certificateStringArray(value: unknown, label: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`can't handle ${describeTemplateArgument(value)} for arg of type []interface {}`);
  return value.map((item) => {
    if (typeof item !== "string") throw new Error("error processing " + label + ": " + formatTemplateValue(item) + " is not a string");
    if (label === "ip" && isIP(item) === 0) throw new Error("error parsing ip: " + item);
    return item;
  });
}

function requireTemplateCertificate(value: unknown): GoSprigCertificateValue {
  if (value instanceof GoSprigCertificateValue) return value;
  if (value === null || value === undefined) throw new Error("cannot assign nil to sprig.certificate");
  throw new Error(`wrong type for value; expected sprig.certificate; got ${templateTypeOf(value)}`);
}

function certificateName(commonName: string): forge.asn1.Asn1 {
  const oid = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.OID,
    false,
    forge.asn1.oidToDer("2.5.4.3").getBytes(),
  );
  const printable = /^[A-Za-z0-9 '()+,\-./:=?]*$/u.test(commonName);
  const value = forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    printable ? forge.asn1.Type.PRINTABLESTRING : forge.asn1.Type.UTF8,
    false,
    commonName,
  );
  return asn1Sequence([forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, [asn1Sequence([oid, value])])]);
}

function certificateSignatureAlgorithm(key: ReturnType<typeof createPrivateKey>): forge.asn1.Asn1 {
  const oid = signatureOidForKey(key);
  const children = [forge.asn1.create(
    forge.asn1.Class.UNIVERSAL,
    forge.asn1.Type.OID,
    false,
    forge.asn1.oidToDer(oid).getBytes(),
  )];
  if (key.asymmetricKeyType === "rsa" || key.asymmetricKeyType === "rsa-pss") {
    children.push(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.NULL, false, ""));
  }
  return asn1Sequence(children);
}

function signatureOidForKey(key: ReturnType<typeof createPrivateKey>): string {
  switch (key.asymmetricKeyType) {
    case "rsa":
      return "1.2.840.113549.1.1.11";
    case "rsa-pss":
      return "1.2.840.113549.1.1.10";
    case "ec":
      return "1.2.840.10045.4.3.2";
    case "dsa":
      return "2.16.840.1.101.3.4.3.2";
    case "ed25519":
      return "1.3.101.112";
    default:
      throw new Error("unsupported certificate signing key type: " + String(key.asymmetricKeyType));
  }
}

function signatureAlgorithmForKey(key: ReturnType<typeof createPrivateKey>): string | null {
  return key.asymmetricKeyType === "ed25519" ? null : "sha256";
}

function certificateExtensions(
  isCertificateAuthority: boolean,
  ipAddresses: readonly string[],
  dnsNames: readonly string[],
): forge.asn1.Asn1[] {
  const extensions = [
    certificateExtension(
      "2.5.29.19",
      asn1Sequence(isCertificateAuthority ? [asn1Boolean(true)] : []),
      isCertificateAuthority,
    ),
    certificateExtension(
      "2.5.29.15",
      asn1BitString(Buffer.from([isCertificateAuthority ? 0xa4 : 0xa0]), isCertificateAuthority ? 2 : 5),
      true,
    ),
  ];
  extensions.push(certificateExtension("2.5.29.37", asn1Sequence([
    asn1Oid("1.3.6.1.5.5.7.3.1"),
    asn1Oid("1.3.6.1.5.5.7.3.2"),
  ])));
  const alternateNames: forge.asn1.Asn1[] = [
    ...dnsNames.map((name) => forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 2, false, name)),
    ...ipAddresses.map((address) => forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, 7, false, ipAddressBytes(address).toString("binary"))),
  ];
  if (alternateNames.length > 0) extensions.push(certificateExtension("2.5.29.17", asn1Sequence(alternateNames)));
  return extensions;
}

function certificateExtension(oid: string, value: forge.asn1.Asn1, critical = false): forge.asn1.Asn1 {
  const children = [asn1Oid(oid)];
  if (critical) children.push(asn1Boolean(true));
  children.push(asn1OctetString(asn1Buffer(value)));
  return asn1Sequence(children);
}

function asn1Oid(oid: string): forge.asn1.Asn1 {
  return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OID, false, forge.asn1.oidToDer(oid).getBytes());
}

function asn1Boolean(value: boolean): forge.asn1.Asn1 {
  return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BOOLEAN, false, value ? "\xff" : "\x00");
}

function asn1OctetString(value: Buffer): forge.asn1.Asn1 {
  return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.OCTETSTRING, false, value.toString("binary"));
}

function asn1BitString(value: Buffer, unusedBits: number): forge.asn1.Asn1 {
  return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.BITSTRING, false, String.fromCharCode(unusedBits) + value.toString("binary"));
}

function asn1Context(tag: number, value: forge.asn1.Asn1): forge.asn1.Asn1 {
  return forge.asn1.create(forge.asn1.Class.CONTEXT_SPECIFIC, tag, true, [value]);
}

function asn1Time(value: Date): forge.asn1.Asn1 {
  const year = value.getUTCFullYear();
  const twoDigitYear = String(year % 100).padStart(2, "0");
  const fullYear = String(year).padStart(4, "0");
  const month = String(value.getUTCMonth() + 1).padStart(2, "0");
  const day = String(value.getUTCDate()).padStart(2, "0");
  const hour = String(value.getUTCHours()).padStart(2, "0");
  const minute = String(value.getUTCMinutes()).padStart(2, "0");
  const second = String(value.getUTCSeconds()).padStart(2, "0");
  if (year < 2050) {
    return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.UTCTIME, false, twoDigitYear + month + day + hour + minute + second + "Z");
  }
  return forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.GENERALIZEDTIME, false, fullYear + month + day + hour + minute + second + "Z");
}

function certificateSubjectName(certificate: X509Certificate): forge.asn1.Asn1 {
  const parsed = forge.asn1.fromDer(certificate.raw.toString("binary"));
  const certificateFields = asn1Parts(parsed);
  const tbsCertificate = asn1Parts(certificateFields[0] ?? emptyAsn1Node());
  const offset = tbsCertificate[0]?.tagClass === forge.asn1.Class.CONTEXT_SPECIFIC ? 1 : 0;
  const subject = tbsCertificate[offset + 4];
  if (!subject) throw new Error("certificate subject is missing");
  return subject;
}

function ipAddressBytes(value: string): Buffer {
  if (isIP(value) === 4) return Buffer.from(value.split(".").map((octet) => Number(octet)));
  if (isIP(value) !== 6) throw new Error("error parsing ip: " + value);
  let source = value.toLowerCase();
  if (source.includes(".")) {
    const lastColon = source.lastIndexOf(":");
    const ipv4 = source.slice(lastColon + 1).split(".").map(Number);
    if (ipv4.length !== 4) throw new Error("error parsing ip: " + value);
    source = source.slice(0, lastColon + 1) + ((ipv4[0]! << 8) | ipv4[1]!).toString(16) + ":" + ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
  }
  const halves = source.split("::");
  const left = halves[0] === "" ? [] : (halves[0] ?? "").split(":");
  const right = halves.length < 2 || halves[1] === "" ? [] : (halves[1] ?? "").split(":");
  const zeroCount = halves.length === 1 ? 0 : 8 - left.length - right.length;
  if (halves.length > 2 || halves.length === 1 && left.length !== 8 || zeroCount < 0) throw new Error("error parsing ip: " + value);
  const groups = [...left, ...Array.from({ length: zeroCount }, () => "0"), ...right];
  if (groups.length !== 8) throw new Error("error parsing ip: " + value);
  const bytes = Buffer.alloc(16);
  groups.forEach((group, index) => bytes.writeUInt16BE(Number.parseInt(group, 16), index * 2));
  return bytes;
}



import { errorMessage } from "../compat/go-errors.js";
import { formatGoValue } from "../compat/go-format.js";
import { quoteGoString } from "../compat/go-quote.js";
import { goStringLength } from "../compat/go-string.js";
import {
  anyType, getItem, GoComplex, GoInteger, GoStruct, int64Type, intType, isInteger, isList, isMap, isTrue, 
  sortedKeys, toBigInt, toInt, typeOf, valueType, zeroOf, type GoFunction, type GoList, type GoMap, type GoType,
} from "../compat/go-values.js";
import {
  formatNode, isEmptyTree, parseTemplate,
  type BranchNode, type CommandNode, type ExpressionNode, type IdentifierNode, type ListNode, type NumberNode, type PipeNode, type TemplateCallNode,
  type TemplateNode, type TemplateTree,
} from "./template-parser.js";

/*
 * A port of Go's text/template/exec.go together with Helm's functions "include" and "tpl".
 *
 * Each template is compiled to a list of steps. One loop runs them and keeps its own stacks, so templates may
 * nest far deeper than JavaScript functions can, and a function may return a promise wherever it is called.
 */

export interface TemplateFunction extends GoFunction {
  /** Functions that decide themselves which arguments to evaluate, or that render another template. */
  readonly special?: "and" | "or" | "call" | "include" | "tpl";
}

export interface ExecutionOptions {
  readonly functions: ReadonlyMap<string, TemplateFunction>;
  /** What a map gives for a key that it doesn't have: nothing, the zero value of its items, or an error. */
  readonly missingKey: "invalid" | "zero" | "error";
  /** How often a template may include itself. */
  readonly maxRecursion: number;
  readonly maxRangeIterations: number;
}

/** An error at a place in a template. The message is Go's, with those of all templates and functions on the way. @internal */
export class TemplateFailure extends Error {
  constructor(message: string, readonly tree: TemplateTree, readonly position: number, readonly operation: string, readonly detail: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "TemplateFailure";
  }
}

type Step = (run: TemplateRun) => void;

interface Program {
  readonly tree: TemplateTree;
  steps?: readonly Step[];
}

/** The templates that can call each other. Those in the text for "tpl" hide the ones outside. */
export class TemplateSet {
  private readonly programs = new Map<string, Program>();

  constructor(private readonly outer?: TemplateSet) {}

  /** Copies the templates, for a run with other functions. */
  copy(): TemplateSet {
    const copy = new TemplateSet(this.outer);
    copy.add(Array.from(this.programs.values(), ({ tree }) => tree));
    return copy;
  }

  /** Adds templates and replaces existing ones, but not with empty ones. */
  add(trees: Iterable<TemplateTree>): void {
    for (const tree of trees) {
      if (!isEmptyTree(tree.root) || !this.find(tree.name)) this.programs.set(tree.name, { tree });
    }
  }

  find(name: string): Program | undefined {
    return this.programs.get(name) ?? this.outer?.find(name);
  }
}

interface Variable {
  readonly name: string;
  value: unknown;
  /** The value was read from a map or list whose items have the type interface {}, which errors mention. */
  isBoxed: boolean;
}

/** What a block changes until its end. */
interface Block {
  readonly variableCount: number;
  readonly dot: unknown;
  readonly isDotBoxed: boolean;
  loop?: Loop;
}

interface Loop {
  readonly count: bigint;
  readonly getEntry: (index: number) => { readonly key: unknown; readonly value: unknown };
  readonly isBoxed: boolean;
  /** The number of variables that every iteration begins with. */
  readonly variableCount: number;
  index: number;
}

interface Frame {
  readonly tree: TemplateTree;
  readonly steps: readonly Step[];
  readonly templates: TemplateSet;
  readonly output: string[];
  readonly variables: Variable[];
  readonly blocks: Block[];
  readonly depth: number;
  /** How the template was called, which decides what happens with its output and its errors. */
  readonly caller?: { readonly name: "include" | "tpl"; readonly argument: string; readonly node: ExpressionNode | CommandNode };
  next: number;
  dot: unknown;
  isDotBoxed: boolean;
  /** The part that is being evaluated, for errors. */
  node: ExpressionNode | CommandNode | TemplateNode | ListNode;
}

/** A method, together with the value to call it on. */
class BoundMethod {
  constructor(readonly target: GoFunction, readonly receiver: unknown) {}
}

const maximumTemplateDepth = 100_000;
const parsedTextLimit = 500;

export class TemplateRun {
  /** Values that wait to be used as an argument, or as the result of a pipeline. */
  readonly stack: unknown[] = [];
  readonly methods: BoundMethod[] = [];
  frame!: Frame;
  private frames: Frame[] = [];
  private isAsync = false;
  private pending: Promise<unknown> | undefined;
  private pendingCall: { readonly name: string; readonly node: Frame["node"] } | undefined;
  private isBoxed = false;
  private result = "";
  private readonly activeIncludes = new Map<string, number>();

  constructor(private readonly options: ExecutionOptions, private readonly parsedTexts = new Map<string, Map<string, TemplateTree>>()) {}

  execute(templates: TemplateSet, name: string, data: unknown): string {
    this.start(templates, name, data);
    this.advance();
    return this.result;
  }

  async executeAsync(templates: TemplateSet, name: string, data: unknown): Promise<string> {
    this.start(templates, name, data);
    this.isAsync = true;
    this.advance();
    while (this.pending) {
      let settled: { readonly value: unknown } | { readonly error: unknown };
      try {
        settled = { value: await this.pending };
      } catch (error) {
        settled = { error };
      }
      this.pending = undefined;
      this.advance(settled);
    }
    return this.result;
  }

  private start(templates: TemplateSet, name: string, data: unknown): void {
    const program = templates.find(name);
    if (!program) throw new Error(`template: no template ${quoteGoString(name)} associated with template "gotpl"`);
    this.frames = [];
    this.stack.length = 0;
    this.methods.length = 0;
    this.activeIncludes.clear();
    this.enter(program, templates, [], data ?? undefined, 0);
  }

  private enter(program: Program, templates: TemplateSet, output: string[], dot: unknown, depth: number, caller?: Frame["caller"]): void {
    program.steps ??= new Compiler(this.options.functions).compile(program.tree);
    this.frame = {
      tree: program.tree, steps: program.steps, templates, output, depth, dot, isDotBoxed: false, next: 0, node: program.tree.root,
      variables: [{ name: "$", value: dot, isBoxed: false }], blocks: [], ...(caller ? { caller } : {}),
    };
    this.frames.push(this.frame);
  }

  /** Runs until the end, or until a function has returned a promise. */
  private advance(settled?: { readonly value: unknown } | { readonly error: unknown }): void {
    try {
      if (settled && this.pendingCall) {
        if ("error" in settled) this.failCall(this.pendingCall.name, this.pendingCall.node, settled.error);
        this.stack.push(settled.value);
      }
      while (!this.pending) {
        const step = this.frame.steps[this.frame.next];
        if (step) {
          this.frame.next += 1;
          step(this);
        } else if (!this.leave()) return;
      }
    } catch (error) {
      throw error instanceof TemplateFailure ? this.unwind(error) : error;
    }
  }

  /** Ends a template, and returns false when it was the outermost. */
  private leave(): boolean {
    const { caller, output } = this.frame;
    this.frames.pop();
    const outer = this.frames.at(-1);
    if (!outer) {
      this.result = output.join("");
      return false;
    }
    this.frame = outer;
    if (caller?.name === "include") {
      this.stack.push(output.join(""));
      this.activeIncludes.set(caller.argument, (this.activeIncludes.get(caller.argument) ?? 1) - 1);
    } else if (caller) this.stack.push(output.join("").replaceAll("<no value>", ""));
    return true;
  }

  /** Adds to an error what the functions "include" and "tpl" on the way out say about it. */
  private unwind(failure: TemplateFailure): TemplateFailure {
    let error = failure;
    while (true) {
      const { caller } = this.frame;
      this.frames.pop();
      const outer = this.frames.at(-1);
      if (!outer) return error;
      this.frame = outer;
      if (!caller) continue;
      const cause = caller.name === "include" ? error
        : new Error(`error during tpl function execution for ${quoteGoString(caller.argument)}: ${error.message}`, { cause: error });
      error = this.createFailure(caller.node, cause.message, `error calling ${caller.name}: `, cause);
    }
  }

  private createFailure(node: Frame["node"], detail: string, prefix = "", cause?: unknown): TemplateFailure {
    const { tree } = this.frame;
    const operation = formatNode(node);
    const message = `template: ${formatLocation(tree, node.position)}: executing ${quoteGoString(tree.name)} at <${operation}>: ${prefix}${detail}`;
    return new TemplateFailure(message, tree, node.position, operation, detail, cause);
  }

  /** Reports a problem with the part that is being evaluated. */
  fail(detail: string): never {
    throw this.createFailure(this.frame.node, detail);
  }

  private failCall(name: string, node: Frame["node"], error: unknown): never {
    throw this.createFailure(node, errorMessage(error), `error calling ${name}: `, error);
  }

  write(value: unknown): void {
    const text = typeof value === "string" ? value : value === undefined ? "<no value>" : typeOf(value)?.toOutput?.(value as never) ?? formatPointedValue(value);
    this.frame.output.push(text);
  }

  /** Whether a function has returned a promise whose value is not there yet. */
  get isWaiting(): boolean {
    return this.pending !== undefined;
  }

  // Blocks and variables

  enterBlock(): void {
    const { frame } = this;
    frame.blocks.push({ variableCount: frame.variables.length, dot: frame.dot, isDotBoxed: frame.isDotBoxed });
  }

  leaveBlock(): void {
    const { frame } = this;
    const block = frame.blocks.pop();
    if (!block) return;
    frame.variables.length = block.variableCount;
    frame.dot = block.dot;
    frame.isDotBoxed = block.isDotBoxed;
  }

  /** Leaves the blocks inside the innermost loop. */
  leaveLoopBody(): void {
    while (this.frame.blocks.length > 0 && !this.frame.blocks.at(-1)?.loop) this.leaveBlock();
  }

  getVariable(name: string): Variable {
    const { variables } = this.frame;
    for (let index = variables.length - 1; index >= 0; index -= 1) {
      const variable = variables[index];
      if (variable?.name === name) return variable;
    }
    return this.fail(`undefined variable: ${name}`);
  }

  setVariable(name: string, value: unknown, isBoxed = false): void {
    const variable = this.getVariable(name);
    variable.value = value;
    variable.isBoxed = isBoxed;
  }

  /** Begins a loop over the value on top of the stack. Returns false if there is nothing to go through. */
  startLoop({ declarations }: PipeNode): boolean {
    const value = this.stack.pop();
    const { frame } = this;
    let loop: Pick<Loop, "count" | "getEntry" | "isBoxed"> | undefined;
    if (value === undefined) return false;
    if (isInteger(value)) {
      if (declarations.length > 1) this.fail(`can't use ${formatGoValue(value)} to iterate over more than one variable`);
      const create = (index: number): unknown => typeof value === "bigint" ? BigInt(index) : new GoInteger(BigInt(index), value.type);
      loop = { count: toBigInt(value), getEntry: (index) => ({ key: undefined, value: create(index) }), isBoxed: false };
    } else if (isList(value)) {
      const list: GoList = value;
      loop = { count: BigInt(list.length), getEntry: (index) => ({ key: toInt(index), value: getItem(list, index) ?? null }), isBoxed: hasBoxedItems(value) };
    } else if (isMap(value)) {
      const keys = sortedKeys(value);
      const items = keys.map((key) => value[key] ?? null);
      loop = { count: BigInt(keys.length), getEntry: (index) => ({ key: keys[index], value: items[index] }), isBoxed: hasBoxedItems(value) };
    } else this.fail(`range can't iterate over ${formatPointedValue(value)}`);
    if (loop.count <= 0n) return false;
    if (loop.count > this.options.maxRangeIterations) throw new Error(`template range exceeds ${this.options.maxRangeIterations} iterations`);
    const block = frame.blocks.at(-1);
    if (block) block.loop = { ...loop, variableCount: frame.variables.length, index: 0 };
    return true;
  }

  /** Moves the innermost loop to its next item. Returns false at the end. */
  continueLoop({ declarations, isAssignment }: PipeNode): boolean {
    const { frame } = this;
    const loop = frame.blocks.at(-1)?.loop;
    if (!loop) return false;
    frame.variables.length = loop.variableCount;
    if (BigInt(loop.index) >= loop.count) return false;
    const { key, value } = loop.getEntry(loop.index);
    loop.index += 1;
    const [first, second] = declarations;
    if (first && isAssignment) {
      if (second) {
        this.setVariable(first.names[0] ?? "", key);
        this.setVariable(second.names[0] ?? "", value, loop.isBoxed);
      } else this.setVariable(first.names[0] ?? "", value, loop.isBoxed);
    } else if (first) {
      const last = frame.variables.at(-1);
      const beforeLast = frame.variables.at(-2);
      if (last) Object.assign(last, { value, isBoxed: loop.isBoxed });
      if (second && beforeLast) Object.assign(beforeLast, { value: key, isBoxed: false });
    }
    frame.dot = value;
    frame.isDotBoxed = loop.isBoxed;
    return true;
  }

  // Fields and functions

  /** Follows field names from a value. The result is a method if the last name is one that needs arguments. */
  readFields(receiver: unknown, isBoxed: boolean, names: readonly string[], hasArguments: boolean): unknown {
    let value = receiver;
    this.isBoxed = isBoxed;
    for (const [index, name] of names.entries()) {
      const isLast = index === names.length - 1;
      value = this.readField(value, name, isLast && hasArguments);
      if (!(value instanceof BoundMethod) || isLast && hasArguments) continue;
      this.checkArgumentCount(name, value.target, 0, false);
      this.isBoxed = false;
      value = this.call(name, this.frame.node, () => (value as BoundMethod).target.call([(value as BoundMethod).receiver]));
    }
    return value;
  }

  private readField(receiver: unknown, name: string, hasArguments: boolean): unknown {
    if (receiver === undefined) {
      if (this.options.missingKey === "error") this.fail(`nil data; no entry for key ${quoteGoString(name)}`);
      return undefined;
    }
    const type = typeOf(receiver);
    if (!type) return this.fail(`nil pointer evaluating interface {}.${name}`);
    if (type.methods && Object.hasOwn(type.methods, name)) {
      const method = type.methods[name];
      if (method) return new BoundMethod(method, receiver);
    }
    const typeName = this.isBoxed ? anyType.name : type.name;
    if (type.kind === "map") {
      if (hasArguments) this.fail(`${name} is not a method but has arguments`);
      const element = type.element ?? anyType;
      this.isBoxed = element === anyType;
      if (Object.hasOwn(receiver as GoMap, name)) return (receiver as GoMap)[name] ?? null;
      if (this.options.missingKey === "error") this.fail(`map has no entry for key ${quoteGoString(name)}`);
      return this.options.missingKey === "zero" ? zeroOf(element) : undefined;
    }
    const field = type.fields?.find((candidate) => candidate.name === name);
    if (!field || !(receiver instanceof GoStruct)) return this.fail(`can't evaluate field ${name} in type ${typeName}`);
    if (!/^\p{Lu}/u.test(name)) this.fail(`${name} is an unexported field of struct type ${typeName}`);
    if (hasArguments) this.fail(`${name} has arguments but cannot be invoked as function`);
    if (type.isNil) this.fail(`nil pointer evaluating ${typeName}.${name}`);
    this.isBoxed = field.type === anyType;
    return receiver.fields[name] ?? null;
  }

  checkArgumentCount(name: string, { parameters, isVariadic }: GoFunction, count: number, hasFinal: boolean): void {
    const total = count + (hasFinal ? 1 : 0);
    if (isVariadic && total < parameters.length - 1) this.fail(`wrong number of args for ${name}: want at least ${parameters.length - 1} got ${count}`);
    if (!isVariadic && total !== parameters.length) this.fail(`wrong number of args for ${name}: want ${parameters.length} got ${total}`);
  }

  /** Checks a value against the type of a parameter, and returns it the way the function gets it. */
  validate(value: unknown, type: GoType): unknown {
    if (type === anyType) return value ?? null;
    if (type === valueType) return value;
    if (value === undefined) {
      if (!canBeNil(type)) this.fail(`invalid value; expected ${type.name}`);
      return zeroOf(type);
    }
    const actual = typeOf(value) ?? anyType;
    if (actual.name !== type.name && actual.underlying !== type.name) this.fail(`wrong type for value; expected ${type.name}; got ${actual.name}`);
    return value;
  }

  /** Calls a function and reports its errors as those of a command. A promise makes the run wait. */
  call(name: string, node: Frame["node"], action: () => unknown): unknown {
    let result: unknown;
    try {
      result = action();
    } catch (error) {
      return this.failCall(name, node, error);
    }
    if (!(result instanceof Promise)) return result;
    if (!this.isAsync) {
      result.catch(() => undefined);
      return this.failCall(name, node, new Error("the function returns a promise, so render with renderAsync or renderAllAsync"));
    }
    this.pending = result;
    this.pendingCall = { name, node };
    return undefined;
  }

  /** Calls a function with values from the stack and leaves the result there. */
  callWithStack(name: string, target: GoFunction, node: Frame["node"], count: number): void {
    const args = count === 0 ? [] : this.stack.splice(-count);
    const result = this.call(name, node, () => target.call(args));
    if (!this.pending) this.stack.push(result);
  }

  callTemplate(node: TemplateCallNode, dot: unknown, output: string[]): void {
    const program = this.frame.templates.find(node.name);
    if (program) this.enter(program, this.frame.templates, output, dot, this.frame.depth + 1);
  }

  checkTemplate({ name }: TemplateCallNode): void {
    if (!this.frame.templates.find(name)) this.fail(`template ${quoteGoString(name)} not defined`);
    if (this.frame.depth === maximumTemplateDepth) this.fail(`exceeded maximum template depth (${maximumTemplateDepth})`);
  }

  include(node: Frame["node"], name: string, data: unknown): void {
    const { templates } = this.frame;
    const active = this.activeIncludes.get(name) ?? 0;
    if (active > this.options.maxRecursion) {
      this.failCall("include", node, new Error(`rendering template has a nested reference name: ${name}: unable to execute template`));
    }
    const program = templates.find(name);
    if (!program) return this.failCall("include", node, new Error(`template: no template ${quoteGoString(name)} associated with template "gotpl"`));
    this.activeIncludes.set(name, active + 1);
    this.enter(program, templates, [], data ?? undefined, 0, { name: "include", argument: name, node: node as CommandNode });
  }

  renderText(node: Frame["node"], source: string, data: unknown): void {
    let trees = this.parsedTexts.get(source);
    if (!trees) {
      try {
        trees = parseTemplate("gotpl", source, (name) => this.options.functions.has(name));
      } catch (error) {
        const message = errorMessage(error);
        return this.failCall("tpl", node, new Error(`cannot parse template ${quoteGoString(source)}: ${message}`, { cause: error }));
      }
      if (this.parsedTexts.size >= parsedTextLimit) this.parsedTexts.clear();
      this.parsedTexts.set(source, trees);
    }
    const templates = new TemplateSet(this.frame.templates);
    templates.add(trees.values());
    const tree = trees.get("gotpl");
    if (tree) this.enter({ tree }, templates, [], data ?? undefined, 0, { name: "tpl", argument: source, node: node as CommandNode });
  }
}

export function formatLocation(tree: TemplateTree, position: number): string {
  const { line, column } = getLocation(tree, position);
  return `${tree.fileName}:${line}:${column}`;
}

/** Lines count from 1. Columns count from 0 and in bytes. */
export function getLocation({ source }: TemplateTree, position: number): { readonly line: number; readonly column: number } {
  const before = source.slice(0, position);
  return { line: before.split("\n").length, column: goStringLength(before.slice(before.lastIndexOf("\n") + 1)) };
}

/** Formats a value, or what a pointer points to. */
function formatPointedValue(value: unknown): string {
  const text = formatGoValue(value);
  return typeOf(value)?.kind === "ptr" ? text.replace(/^&/u, "") : text;
}

function hasBoxedItems(value: unknown): boolean {
  return typeOf(value)?.element === anyType;
}

function canBeNil(type: GoType): boolean {
  return type === valueType || ["interface", "map", "slice", "ptr", "func"].includes(type.kind);
}

/** A place in a list of steps that is not known yet when a jump to it is written. */
interface Label {
  position: number;
}

class Compiler {
  private readonly steps: Step[] = [];
  /** The next iteration and the end of the loops around the current place. */
  private readonly loops: { readonly next: Label; readonly end: Label }[] = [];

  constructor(private readonly functions: ReadonlyMap<string, TemplateFunction>) {}

  compile(tree: TemplateTree): readonly Step[] {
    this.compileList(tree.root);
    return this.steps;
  }

  private add(...steps: readonly Step[]): void {
    this.steps.push(...steps);
  }

  private place(label: Label): void {
    label.position = this.steps.length;
  }

  private jump(label: Label): void {
    this.add((run) => { run.frame.next = label.position; });
  }

  private compileList({ nodes }: ListNode): void {
    for (const node of nodes) this.compileNode(node);
  }

  private compileNode(node: TemplateNode): void {
    switch (node.type) {
      case "text":
        this.add((run) => { run.frame.output.push(node.text); });
        break;
      case "action":
        this.compilePipe(node.pipe);
        if (node.pipe.declarations.length > 0) this.add((run) => { run.stack.pop(); });
        else {
          this.add((run) => {
            run.frame.node = node;
            run.write(run.stack.pop());
          });
        }
        break;
      case "break": case "continue": {
        const loop = this.loops.at(-1);
        if (!loop) break;
        this.add((run) => { run.leaveLoopBody(); });
        this.jump(node.type === "break" ? loop.end : loop.next);
        break;
      }
      case "if": case "with":
        this.compileCondition(node);
        break;
      case "range":
        this.compileRange(node);
        break;
      case "template":
        this.add((run) => {
          run.frame.node = node;
          run.checkTemplate(node);
        });
        if (node.pipe) this.compilePipe(node.pipe);
        this.add((run) => { run.callTemplate(node, node.pipe ? run.stack.pop() : undefined, run.frame.output); });
    }
  }

  private compileCondition(node: BranchNode): void {
    const otherwise: Label = { position: 0 };
    const end: Label = { position: 0 };
    this.add((run) => { run.enterBlock(); });
    this.compilePipe(node.pipe);
    this.add((run) => {
      const value = run.stack.pop();
      if (!isTrue(value)) run.frame.next = otherwise.position;
      else if (node.type === "with") {
        run.frame.dot = value;
        run.frame.isDotBoxed = false;
      }
    });
    this.compileList(node.list);
    if (node.elseList) this.jump(end);
    this.place(otherwise);
    if (node.elseList) this.compileList(node.elseList);
    this.place(end);
    this.add((run) => { run.leaveBlock(); });
  }

  private compileRange(node: BranchNode): void {
    const next: Label = { position: 0 };
    const otherwise: Label = { position: 0 };
    const end: Label = { position: 0 };
    this.add((run) => {
      run.frame.node = node;
      run.enterBlock();
    });
    this.compilePipe(node.pipe);
    this.add((run) => { if (!run.startLoop(node.pipe)) run.frame.next = otherwise.position; });
    this.place(next);
    this.add((run) => { if (!run.continueLoop(node.pipe)) run.frame.next = end.position; });
    this.loops.push({ next, end });
    this.compileList(node.list);
    this.loops.pop();
    this.jump(next);
    this.place(otherwise);
    if (node.elseList) this.compileList(node.elseList);
    this.place(end);
    this.add((run) => { run.leaveBlock(); });
  }

  /** Leaves the value of a pipeline on the stack. */
  private compilePipe(pipe: PipeNode): void {
    this.add((run) => { run.frame.node = pipe; });
    for (const [index, command] of pipe.commands.entries()) {
      this.compileCommand(command, index > 0);
      this.add(({ stack }) => { if (stack.at(-1) === null) stack[stack.length - 1] = undefined; });
    }
    for (const { names: [name = ""] } of pipe.declarations) {
      this.add(pipe.isAssignment
        ? (run) => { run.setVariable(name, run.stack.at(-1)); }
        : (run) => { run.frame.variables.push({ name, value: run.stack.at(-1), isBoxed: false }); });
    }
  }

  /** Compiles a command. The value of the command before it, if any, is on the stack and counts as the last argument. */
  private compileCommand(command: CommandNode, hasFinal: boolean): void {
    const [first, ...args] = command.args;
    if (!first) return;
    switch (first.type) {
      case "identifier":
        this.compileFunction(first, command, args, hasFinal);
        return;
      case "field": case "chain":
        this.compileOperand(first, args, hasFinal);
        return;
      case "variable":
        if (first.names.length > 1) {
          this.compileOperand(first, args, hasFinal);
          return;
        }
        this.add((run) => {
          run.frame.node = first;
          run.getVariable(first.names[0] ?? "");
        });
        break;
      case "pipe":
        break;
      default:
        this.add((run) => { run.frame.node = first; });
    }
    if (args.length > 0 || hasFinal) this.add((run) => run.fail(`can't give argument to non-function ${formatNode(first)}`));
    if (first.type === "nil") this.add((run) => run.fail("nil is not a command"));
    this.compileOperand(first, [], false);
  }

  /** Leaves the value of an expression on the stack. */
  private compileOperand(node: ExpressionNode, args: readonly ExpressionNode[], hasFinal: boolean): void {
    switch (node.type) {
      case "pipe":
        this.compilePipe(node);
        break;
      case "identifier":
        this.compileFunction(node, node, args, hasFinal);
        break;
      case "field":
        this.compileFields(node, args, hasFinal, node.names, (run) => run.frame.dot, (run) => run.frame.isDotBoxed);
        break;
      case "variable": {
        const [name = "", ...names] = node.names;
        if (names.length > 0) this.compileFields(node, args, hasFinal, names, (run) => run.getVariable(name).value, (run) => run.getVariable(name).isBoxed);
        else {
          this.add((run) => {
            run.frame.node = node;
            run.stack.push(run.getVariable(name).value);
          });
        }
        break;
      }
      case "chain":
        this.add((run) => { run.frame.node = node; });
        this.add((run) => { run.frame.node = node.node; });
        this.compileOperand(node.node, [], false);
        this.compileFields(node, args, hasFinal, node.names, (run) => run.stack.pop(), () => false, false);
        break;
      case "dot":
        this.add((run) => {
          run.frame.node = node;
          run.stack.push(run.frame.dot);
        });
        break;
      default:
        this.add((run) => {
          run.frame.node = node;
          run.stack.push(evaluateLiteral(run, node, anyType));
        });
    }
  }

  private compileFields(
    node: ExpressionNode,
    args: readonly ExpressionNode[],
    hasFinal: boolean,
    names: readonly string[],
    getReceiver: (run: TemplateRun) => unknown,
    isBoxed: (run: TemplateRun) => boolean,
    setsNode = true,
  ): void {
    const hasArguments = args.length > 0 || hasFinal;
    this.add((run) => {
      if (setsNode) run.frame.node = node;
      const boxed = isBoxed(run);
      const value = run.readFields(getReceiver(run), boxed, names, hasArguments);
      if (value instanceof BoundMethod && hasArguments) {
        run.checkArgumentCount(names.at(-1) ?? "", value.target, args.length, hasFinal);
        run.methods.push(value);
      } else if (!run.isWaiting) run.stack.push(value);
    });
    if (!hasArguments) return;
    // Only a method can get here: fields with arguments are an error.
    for (const [index, arg] of args.entries()) this.compileArgument(arg, (run) => getParameter(run.methods.at(-1)?.target, index));
    this.add((run) => {
      const method = run.methods.pop();
      if (!method) return;
      const values = args.length === 0 ? [] : run.stack.splice(-args.length);
      if (hasFinal) values.push(run.validate(run.stack.pop(), getParameter(method.target, args.length)));
      run.stack.push(method.receiver, ...values);
      run.callWithStack(names.at(-1) ?? "", method.target, node, values.length + 1);
    });
  }

  private compileFunction(node: IdentifierNode, command: ExpressionNode | CommandNode, args: readonly ExpressionNode[], hasFinal: boolean): void {
    const { name } = node;
    const target = this.functions.get(name);
    this.add((run) => {
      run.frame.node = node;
      if (target) run.checkArgumentCount(name, target, args.length, hasFinal);
      else run.fail(`${quoteGoString(name)} is not a defined function`);
    });
    if (!target) return;
    if (target.special === "and" || target.special === "or") {
      this.compileShortCircuit(target.special === "or", args, hasFinal);
      return;
    }

    for (const [index, arg] of args.entries()) {
      const type = getParameter(target, index);
      this.compileArgument(arg, () => type);
    }
    const count = args.length + (hasFinal ? 1 : 0);
    if (hasFinal) {
      const type = getParameter(target, args.length);
      this.add((run) => {
        // The final argument was calculated first and lies below the others.
        const [final] = run.stack.splice(-count, 1);
        run.stack.push(run.validate(final, type));
      });
    }
    switch (target.special) {
      case "include":
        this.add((run) => {
          const [templateName, data] = run.stack.splice(-2);
          run.include(command, templateName as string, data);
        });
        break;
      case "tpl":
        this.add((run) => {
          const [source, data] = run.stack.splice(-2);
          run.renderText(command, source as string, data);
        });
        break;
      case "call":
        this.add((run) => {
          const [first] = args;
          const [callee] = run.stack.slice(-count);
          const calleeName = first ? formatNode(first) : typeof callee === "string" ? callee : `<${typeOf(callee)?.name ?? "invalid"} Value>`;
          run.callWithStack(name, { ...target, call: (values) => target.call([calleeName, ...values]) }, command, count);
        });
        break;
      default:
        this.add((run) => { run.callWithStack(name, target, command, count); });
    }
  }

  /** Evaluates the arguments of "and" and "or" only up to the one that decides. */
  private compileShortCircuit(isOr: boolean, args: readonly ExpressionNode[], hasFinal: boolean): void {
    const end: Label = { position: 0 };
    for (const [index, arg] of args.entries()) {
      if (index > 0) this.add((run) => { run.stack.pop(); });
      this.compileArgument(arg, () => valueType);
      this.add((run) => { if (isTrue(run.stack.at(-1)) === isOr) run.frame.next = end.position; });
    }
    if (!hasFinal) {
      this.place(end);
      return;
    }
    const done: Label = { position: 0 };
    if (args.length > 0) this.add((run) => { run.stack.pop(); });
    this.jump(done);
    this.place(end);
    this.add((run) => {
      const value = run.stack.pop();
      run.stack[run.stack.length - 1] = value;
    });
    this.place(done);
  }

  /** Leaves an argument on the stack, checked against the type of its parameter. */
  private compileArgument(node: ExpressionNode, getType: (run: TemplateRun) => GoType): void {
    this.add((run) => { run.frame.node = node; });
    switch (node.type) {
      case "nil":
        this.add((run) => {
          const type = getType(run);
          if (!canBeNil(type)) run.fail(`cannot assign nil to ${type.name}`);
          run.stack.push(zeroOf(type));
        });
        return;
      case "bool": case "number": case "string":
        this.add((run) => { run.stack.push(evaluateLiteral(run, node, getType(run))); });
        return;
      default:
        this.compileOperand(node, [], false);
        this.add((run) => { run.stack[run.stack.length - 1] = run.validate(run.stack.at(-1), getType(run)); });
    }
  }
}

function getParameter(target: GoFunction | undefined, index: number): GoType {
  return target?.parameters[Math.min(index, target.parameters.length - 1)] ?? anyType;
}

/** Evaluates a constant for a parameter, which decides what kind of number it becomes. */
function evaluateLiteral(run: TemplateRun, node: ExpressionNode, type: GoType): unknown {
  switch (type.kind) {
    case "bool":
      return node.type === "bool" ? node.value : run.fail(`expected bool; found ${formatNode(node)}`);
    case "string":
      return node.type === "string" ? node.value : run.fail(`expected string; found ${formatNode(node)}`);
    case "float64":
      return node.type === "number" && node.float !== undefined ? node.float : run.fail(`expected float; found ${formatNode(node)}`);
    case "int": case "int8": case "int16": case "int32": case "int64":
      if (node.type !== "number" || node.int === undefined) return run.fail(`expected integer; found ${formatNode(node)}`);
      return type === int64Type ? node.int : new GoInteger(node.int, type);
    case "uint": case "uint8": case "uint16": case "uint32": case "uint64":
      if (node.type !== "number" || node.uint === undefined) return run.fail(`expected unsigned integer; found ${formatNode(node)}`);
      // Go drops the bits that don't fit into the type.
      return new GoInteger(BigInt.asUintN(Number(type.kind.slice(4)) || 64, node.uint), type);
    default:
      if (type !== anyType && type !== valueType) return run.fail(`can't handle ${formatNode(node)} for arg of type ${type.name}`);
      if (node.type === "number") return evaluateNumber(run, node);
      return node.type === "bool" || node.type === "string" ? node.value : undefined;
  }
}

function evaluateNumber(run: TemplateRun, { text, complex, float, int }: NumberNode): unknown {
  if (complex) return new GoComplex(complex.real, complex.imaginary);
  const isHexadecimalInteger = /^0x[^p]+$/iu.test(text);
  if (float !== undefined && !isHexadecimalInteger && !text.startsWith("'") && /[.ep]/iu.test(text)) return float;
  return int === undefined ? run.fail(`${text} overflows int`) : new GoInteger(int, intType);
}

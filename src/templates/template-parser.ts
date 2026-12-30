import { errorMessage } from "../compat/go-errors.js";
import { parseGoFloat } from "../compat/go-float.js";
import { parseGoInteger, parseGoUnsignedInteger } from "../compat/go-parse.js";
import { quoteGoString, unquoteGoRune, unquoteGoString } from "../compat/go-quote.js";
import { trimGoSpace } from "../compat/go-string.js";
import { describeToken, TemplateLexer, type Token, type TokenType } from "./template-lexer.js";

/* A port of the parser in Go's text/template/parse. */

export interface TemplateTree {
  readonly name: string;
  /** The name of the file that the template stands in. */
  readonly fileName: string;
  readonly source: string;
  readonly root: ListNode;
}

interface NodeBase {
  readonly position: number;
}

export interface ListNode extends NodeBase { readonly type: "list"; readonly nodes: TemplateNode[] }
export interface TextNode extends NodeBase { readonly type: "text"; readonly text: string }
export interface ActionNode extends NodeBase { readonly type: "action"; readonly pipe: PipeNode }
export interface LoopControlNode extends NodeBase { readonly type: "break" | "continue" }
export interface BranchNode extends NodeBase {
  readonly type: "if" | "with" | "range";
  readonly pipe: PipeNode;
  readonly list: ListNode;
  readonly elseList: ListNode | undefined;
}
export interface TemplateCallNode extends NodeBase { readonly type: "template"; readonly name: string; readonly pipe: PipeNode | undefined }
export interface PipeNode extends NodeBase {
  readonly type: "pipe";
  /** The variables get a new value instead of being declared. */
  isAssignment: boolean;
  readonly declarations: VariableNode[];
  readonly commands: CommandNode[];
}
export interface CommandNode extends NodeBase { readonly type: "command"; readonly args: ExpressionNode[] }
export interface IdentifierNode extends NodeBase { readonly type: "identifier"; readonly name: string }
export interface VariableNode extends NodeBase { readonly type: "variable"; readonly names: readonly string[] }
export interface DotNode extends NodeBase { readonly type: "dot" }
export interface NilNode extends NodeBase { readonly type: "nil" }
export interface FieldNode extends NodeBase { readonly type: "field"; readonly names: readonly string[] }
export interface ChainNode extends NodeBase { readonly type: "chain"; readonly node: ExpressionNode; readonly names: string[] }
export interface BooleanNode extends NodeBase { readonly type: "bool"; readonly value: boolean }
export interface StringNode extends NodeBase { readonly type: "string"; readonly quoted: string; readonly value: string }
export interface NumberNode extends NodeBase {
  readonly type: "number";
  readonly text: string;
  /** The value as each kind of number that can hold it. */
  readonly int?: bigint;
  readonly uint?: bigint;
  readonly float?: number;
  readonly complex?: { readonly real: number; readonly imaginary: number };
}

export type ExpressionNode =
  | PipeNode | IdentifierNode | VariableNode | DotNode | NilNode | FieldNode | ChainNode | BooleanNode | StringNode | NumberNode;
export type TemplateNode = TextNode | ActionNode | LoopControlNode | BranchNode | TemplateCallNode;
type EndNode = NodeBase & { readonly type: "end" | "else" };

/** The message is Go's, such as "template: chart/templates/a.yaml:3: unexpected EOF". @internal */
export class TemplateSyntaxError extends Error {
  constructor(message: string, readonly fileName: string, readonly line: number, readonly detail: string) {
    super(message);
    this.name = "TemplateSyntaxError";
  }
}

/** Parses a template and the ones that it defines. The result has them by their name. */
export function parseTemplate(name: string, source: string, hasFunction: (name: string) => boolean): Map<string, TemplateTree> {
  const trees = new Map<string, TemplateTree>();
  new Parser(name, source, hasFunction, trees).parse();
  return trees;
}

/** Tells whether a template holds nothing but spaces and definitions. */
export function isEmptyTree(node: ListNode): boolean {
  return node.nodes.every((child) => child.type === "text" && trimGoSpace(child.text) === "");
}

/** Writes a node the way that Go shows it in errors. */
export function formatNode(node: ExpressionNode | CommandNode | TemplateNode | ListNode): string {
  switch (node.type) {
    case "list": return node.nodes.map(formatNode).join("");
    case "text": return node.text;
    case "action": return `{{${formatNode(node.pipe)}}}`;
    case "break": case "continue": return `{{${node.type}}}`;
    case "if": case "with": case "range":
      return `{{${node.type} ${formatNode(node.pipe)}}}${formatNode(node.list)}${node.elseList ? `{{else}}${formatNode(node.elseList)}` : ""}{{end}}`;
    case "template": return `{{template ${quoteGoString(node.name)}${node.pipe ? ` ${formatNode(node.pipe)}` : ""}}}`;
    case "pipe": {
      const declarations = node.declarations.length === 0 ? "" : `${node.declarations.map(formatNode).join(", ")} ${node.isAssignment ? "=" : ":="} `;
      return declarations + node.commands.map(formatNode).join(" | ");
    }
    case "command": return node.args.map(formatOperand).join(" ");
    case "identifier": return node.name;
    case "variable": return node.names.join(".");
    case "dot": return ".";
    case "nil": return "nil";
    case "field": return node.names.map((name) => `.${name}`).join("");
    case "chain": return `${formatOperand(node.node)}.${node.names.join(".")}`;
    case "bool": return String(node.value);
    case "string": return node.quoted;
    case "number": return node.text;
  }
}

function formatOperand(node: ExpressionNode): string {
  return node.type === "pipe" ? `(${formatNode(node)})` : formatNode(node);
}

const maximumDepth = 10_000;
const operandTokens: ReadonlySet<TokenType> = new Set([
  "bool", "charConstant", "complex", "dot", "field", "identifier", "number", "nil", "rawString", "string", "variable", "leftParen",
]);

/** What changes from one definition in a file to the next. */
interface Scope {
  readonly variables: string[];
  rangeDepth: number;
  /** The line of the action that is being read, or 0. */
  actionLine: number;
}

class Parser {
  private readonly lexer: TemplateLexer;
  /** Tokens that were read ahead, the next one last. */
  private readonly waiting: Token[] = [];
  /** Errors name the line of the token that was read last. */
  private last: Token = { type: "eof", position: 0, value: "", line: 0 };
  private depth = 0;
  private scope: Scope = createScope();

  constructor(
    private readonly name: string,
    private readonly source: string,
    private readonly hasFunction: (name: string) => boolean,
    private readonly trees: Map<string, TemplateTree>,
  ) {
    this.lexer = new TemplateLexer(source, hasFunction);
  }

  parse(): void {
    const root: ListNode = { type: "list", position: this.peek().position, nodes: [] };
    while (this.peek().type !== "eof") {
      if (this.peek().type === "leftDelim") {
        const delimiter = this.next();
        const keyword = this.nextNonSpace();
        if (keyword.type === "define") {
          this.parseDefinition();
          continue;
        }
        this.waiting.push(keyword, delimiter);
      }
      const node = this.parseTextOrAction();
      if (isEnd(node)) this.fail(`unexpected {{${node.type}}}`);
      root.nodes.push(node);
    }
    this.add(this.name, root);
  }

  private parseDefinition(): void {
    const context = "define clause";
    const token = this.nextNonSpace();
    if (token.type !== "string" && token.type !== "rawString") this.failAt(token, context);
    const name = this.unquote(token.value);
    this.expect("rightDelim", context);
    this.parseBody(name, context);
  }

  /** Reads a template of its own up to its end. */
  private parseBody(name: string, context: string): void {
    const outer = this.scope;
    this.scope = createScope();
    const { list, next } = this.parseList();
    if (next.type !== "end") this.fail(`unexpected {{${next.type}}} in ${context}`);
    this.add(name, list);
    this.scope = outer;
  }

  private add(name: string, root: ListNode): void {
    const existing = this.trees.get(name);
    if (existing && !isEmptyTree(existing.root)) {
      if (!isEmptyTree(root)) this.fail(`template: multiple definition of template ${quoteGoString(name)}`);
      return;
    }
    this.trees.set(name, { name, fileName: this.name, source: this.source, root });
  }

  private next(): Token {
    return this.waiting.pop() ?? (this.last = this.lexer.next());
  }

  private peek(): Token {
    const token = this.next();
    this.waiting.push(token);
    return token;
  }

  private nextNonSpace(): Token {
    let token = this.next();
    while (token.type === "space") token = this.next();
    return token;
  }

  private peekNonSpace(): Token {
    const token = this.nextNonSpace();
    this.waiting.push(token);
    return token;
  }

  private expect(type: TokenType, context: string): Token {
    const token = this.nextNonSpace();
    if (token.type !== type) this.failAt(token, context);
    return token;
  }

  private fail(message: string): never {
    throw new TemplateSyntaxError(`template: ${this.name}:${this.last.line}: ${message}`, this.name, this.last.line, message);
  }

  /** Reports a token that doesn't belong where it stands. */
  private failAt(token: Token, context: string): never {
    const text = describeToken(token);
    if (token.type !== "error") this.fail(`unexpected ${text} in ${context}`);
    const { actionLine } = this.scope;
    const start = actionLine === 0 || actionLine === token.line ? "" : ` started at ${this.name}:${actionLine}`;
    this.fail(`${text}${start === "" || text.endsWith(" action") ? start : ` in action${start}`}`);
  }

  private unquote(text: string): string {
    try {
      return unquoteGoString(text);
    } catch (error) {
      return this.fail(getMessage(error));
    }
  }

  private parseList(): { list: ListNode; next: EndNode } {
    const list: ListNode = { type: "list", position: this.peekNonSpace().position, nodes: [] };
    while (this.peekNonSpace().type !== "eof") {
      const node = this.parseTextOrAction();
      if (isEnd(node)) return { list, next: node };
      list.nodes.push(node);
    }
    return this.fail("unexpected EOF");
  }

  private parseTextOrAction(): TemplateNode | EndNode {
    const token = this.nextNonSpace();
    if (token.type === "text") return { type: "text", position: token.position, text: token.value };
    if (token.type !== "leftDelim") this.failAt(token, "input");
    this.scope.actionLine = token.line;
    const { scope } = this;
    const node = this.parseAction();
    scope.actionLine = 0;
    return node;
  }

  private parseAction(): TemplateNode | EndNode {
    const token = this.nextNonSpace();
    switch (token.type) {
      case "block": return this.parseBlock();
      case "break": case "continue": {
        const next = this.nextNonSpace();
        if (next.type !== "rightDelim") this.failAt(next, `{{${token.type}}}`);
        if (this.scope.rangeDepth === 0) this.fail(`{{${token.type}}} outside {{range}}`);
        return { type: token.type, position: token.position };
      }
      case "else": {
        const next = this.peekNonSpace();
        if (next.type === "if" || next.type === "with") return { type: "else", position: next.position };
        return { type: "else", position: this.expect("rightDelim", "else").position };
      }
      case "end": return { type: "end", position: this.expect("rightDelim", "end").position };
      case "if": case "range": case "with": return this.parseBranch(token.type);
      case "template": {
        const context = "template clause";
        const nameToken = this.nextNonSpace();
        const name = this.parseTemplateName(nameToken, context);
        const next = this.nextNonSpace();
        if (next.type === "rightDelim") return { type: "template", position: nameToken.position, name, pipe: undefined };
        this.waiting.push(next);
        return { type: "template", position: nameToken.position, name, pipe: this.parsePipeline(context, "rightDelim") };
      }
      default:
        this.waiting.push(token);
        return { type: "action", position: token.position, pipe: this.parsePipeline("command", "rightDelim") };
    }
  }

  private parseBlock(): TemplateCallNode {
    const context = "block clause";
    const token = this.nextNonSpace();
    const name = this.parseTemplateName(token, context);
    const pipe = this.parsePipeline(context, "rightDelim");
    this.parseBody(name, context);
    return { type: "template", position: token.position, name, pipe };
  }

  private parseTemplateName(token: Token, context: string): string {
    if (token.type !== "string" && token.type !== "rawString") this.failAt(token, context);
    return this.unquote(token.value);
  }

  private parseBranch(type: BranchNode["type"]): BranchNode {
    const { scope } = this;
    const variableCount = scope.variables.length;
    const pipe = this.parsePipeline(type, "rightDelim");
    if (type === "range") scope.rangeDepth += 1;
    const { list, next } = this.parseList();
    if (type === "range") scope.rangeDepth -= 1;
    let elseList: ListNode | undefined;
    if (next.type === "else") {
      if (type !== "range" && this.peek().type === type) {
        this.next();
        elseList = { type: "list", position: next.position, nodes: [this.parseBranch(type)] };
      } else {
        const rest = this.parseList();
        if (rest.next.type !== "end") this.fail(`expected end; found {{${rest.next.type}}}`);
        elseList = rest.list;
      }
    }
    scope.variables.length = variableCount;
    return { type, position: pipe.position, pipe, list, elseList };
  }

  private parsePipeline(context: string, end: "rightDelim" | "rightParen"): PipeNode {
    const pipe: PipeNode = { type: "pipe", position: this.peekNonSpace().position, isAssignment: false, declarations: [], commands: [] };
    this.parseDeclarations(pipe, context);
    while (true) {
      const token = this.nextNonSpace();
      if (token.type === end) break;
      if (!operandTokens.has(token.type)) this.failAt(token, context);
      this.waiting.push(token);
      pipe.commands.push(this.parseCommand());
    }
    if (pipe.commands.length === 0) this.fail(`missing value for ${context}`);
    for (const [index, { args: [first] }] of pipe.commands.entries()) {
      if (index > 0 && first && ["bool", "dot", "nil", "number", "string"].includes(first.type)) this.fail(`non executable command in pipeline stage ${index + 1}`);
    }
    return pipe;
  }

  /** Reads "$x :=", "$x =" or, for a range, "$i, $x :=" at the start of a pipeline. */
  private parseDeclarations(pipe: PipeNode, context: string): void {
    while (this.peekNonSpace().type === "variable") {
      const variable = this.next();
      const afterVariable = this.peek();
      const next = this.peekNonSpace();
      const isComma = next.type === "char" && next.value === ",";
      if (!isComma && next.type !== "assign" && next.type !== "declare") {
        if (afterVariable.type === "space") this.waiting.push(afterVariable);
        this.waiting.push(variable);
        return;
      }
      this.nextNonSpace();
      pipe.declarations.push({ type: "variable", position: variable.position, names: variable.value.split(".") });
      this.scope.variables.push(variable.value);
      if (!isComma) {
        pipe.isAssignment = next.type === "assign";
        return;
      }
      if (context !== "range" || pipe.declarations.length >= 2) this.fail(`too many declarations in ${context}`);
      if (!["variable", "rightDelim", "rightParen"].includes(this.peekNonSpace().type)) this.fail("range can only initialize variables");
    }
  }

  private parseCommand(): CommandNode {
    const command: CommandNode = { type: "command", position: this.peekNonSpace().position, args: [] };
    while (true) {
      this.peekNonSpace();
      const operand = this.parseOperand();
      if (operand) command.args.push(operand);
      const token = this.next();
      if (token.type === "space") continue;
      if (token.type === "rightDelim" || token.type === "rightParen") this.waiting.push(token);
      else if (token.type !== "pipe") this.failAt(token, "operand");
      break;
    }
    if (command.args.length === 0) this.fail("empty command");
    return command;
  }

  private parseOperand(): ExpressionNode | undefined {
    const node = this.parseTerm();
    if (!node || this.peek().type !== "field") return node;
    const { position } = this.peek();
    const names: string[] = [];
    while (this.peek().type === "field") names.push(this.next().value.slice(1));
    switch (node.type) {
      case "field": case "variable": return { type: node.type, position, names: [...node.names, ...names] };
      case "bool": case "string": case "number": case "nil": case "dot": return this.fail(`unexpected . after term ${quoteGoString(formatNode(node))}`);
      default: return { type: "chain", position, node, names };
    }
  }

  private parseTerm(): ExpressionNode | undefined {
    const token = this.nextNonSpace();
    const { position, value } = token;
    switch (token.type) {
      case "identifier":
        if (!this.hasFunction(value)) this.fail(`function ${quoteGoString(value)} not defined`);
        return { type: "identifier", position, name: value };
      case "dot": case "nil": return { type: token.type, position };
      case "variable":
        if (!this.scope.variables.includes(value.split(".")[0] ?? "")) this.fail(`undefined variable ${quoteGoString(value)}`);
        return { type: "variable", position, names: value.split(".") };
      case "field": return { type: "field", position, names: value.slice(1).split(".") };
      case "bool": return { type: "bool", position, value: value === "true" };
      case "charConstant": case "complex": case "number":
        try {
          return { type: "number", position, text: value, ...parseNumber(value, token.type) };
        } catch (error) {
          return this.fail(getMessage(error));
        }
      case "leftParen": {
        if (this.depth >= maximumDepth) this.fail("max expression depth exceeded");
        this.depth += 1;
        const pipe = this.parsePipeline("parenthesized pipeline", "rightParen");
        this.depth -= 1;
        return pipe;
      }
      case "string": case "rawString": return { type: "string", position, quoted: value, value: this.unquote(value) };
      default:
        this.waiting.push(token);
        return undefined;
    }
  }
}

function isEnd(node: TemplateNode | EndNode): node is EndNode {
  return node.type === "end" || node.type === "else";
}

function createScope(): Scope {
  return { variables: ["$"], rangeDepth: 0, actionLine: 0 };
}

function getMessage(error: unknown): string {
  return errorMessage(error);
}

type NumberValues = Pick<NumberNode, "int" | "uint" | "float" | "complex">;

const minInt64 = -(1n << 63n);
const maxInt64 = (1n << 63n) - 1n;
const maxUint64 = (1n << 64n) - 1n;

function parseNumber(text: string, type: "charConstant" | "complex" | "number"): NumberValues {
  if (type === "charConstant") {
    const value = unquoteGoRune(text);
    return { int: BigInt(value), uint: BigInt(value), float: value };
  }
  if (type === "complex") {
    const middle = text.slice(1).search(/(?<![ep])[+-]/iu) + 1;
    return fromComplex(parseGoFloat(text.slice(0, middle)), parseGoFloat(text.slice(middle, -1)));
  }
  if (text.endsWith("i")) {
    const imaginary = attempt(() => parseGoFloat(text.slice(0, -1)));
    if (imaginary !== undefined) return fromComplex(0, imaginary);
  }
  const int = attempt(() => parseGoInteger(text));
  const uint = attempt(() => parseGoUnsignedInteger(text)) ?? (int === 0n ? 0n : undefined);
  const whole = int ?? uint;
  if (whole !== undefined) return { ...(int === undefined ? {} : { int }), ...(uint === undefined ? {} : { uint }), float: Number(whole) };
  const float = attempt(() => parseGoFloat(text));
  if (float === undefined) throw new Error(`illegal number syntax: ${quoteGoString(text)}`);
  if (!/[.eEpP]/u.test(text)) throw new Error(`integer overflow: ${quoteGoString(text)}`);
  return fromFloat(float);
}

function fromComplex(real: number, imaginary: number): NumberValues {
  return { complex: { real, imaginary }, ...(imaginary === 0 ? fromFloat(real) : {}) };
}

/** A float that is a whole number also counts as an integer. */
function fromFloat(float: number): NumberValues {
  const whole = Number.isInteger(float) ? BigInt(float) : undefined;
  return {
    float,
    ...(whole !== undefined && whole >= minInt64 && whole <= maxInt64 ? { int: whole } : {}),
    ...(whole !== undefined && whole >= 0n && whole <= maxUint64 ? { uint: whole } : {}),
  };
}

function attempt<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch {
    return undefined;
  }
}

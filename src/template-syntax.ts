import { parseGoNumericLiteral, parseGoRuneLiteral, parseGoStringLiteral } from "./go-literals.js";
import { isGoUnicode17Decimal, isGoUnicode17Letter } from "./go-unicode.js";

export type TemplateNode = (
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "output"; readonly expression: Expression }
  | { readonly kind: "assignment"; readonly name: string; readonly operator: ":=" | "="; readonly expression: Expression }
  | { readonly kind: "if" | "with"; readonly expression: Expression; readonly body: TemplateNode[]; readonly otherwise: TemplateNode[]; readonly declaration?: VariableDeclaration }
  | { readonly kind: "range"; readonly expression: Expression; readonly body: TemplateNode[]; readonly otherwise: TemplateNode[]; readonly declaration?: VariableDeclaration }
  | { readonly kind: "template"; readonly name: string; readonly expression?: Expression }
  | { readonly kind: "define"; readonly name: string; readonly body: TemplateNode[] }
  | { readonly kind: "block"; readonly name: string; readonly expression?: Expression; readonly body: TemplateNode[] }
  | { readonly kind: "break" | "continue" }
) & { readonly offset?: number; readonly action?: string };

export type Expression = { readonly commands: Command[] };
export interface Command {
  readonly terms: Term[];
}
export type Term = (
  | { readonly kind: "literal"; readonly value: unknown; readonly numericType?: "complex128" | "float64" | "int" | "uint64"; readonly numericText?: string }
  | { readonly kind: "identifier"; readonly name: string }
  | { readonly kind: "path"; readonly value: string }
  | { readonly kind: "variable"; readonly value: string }
  | { readonly kind: "pipeline"; readonly expression: Expression }
  | { readonly kind: "field"; readonly target: Term; readonly name: string }
) & { readonly start?: number; readonly end?: number };

export interface VariableDeclaration {
  readonly names: string[];
  readonly operator: ":=" | "=";
  readonly initializer?: Expression;
}

interface TemplateToken {
  readonly kind: "text" | "action";
  readonly value: string;
  readonly offset: number;
}

interface ParseResult {
  readonly nodes: TemplateNode[];
  readonly index: number;
  readonly stop?: string;
}

/** @internal */
export class TemplateSyntaxError extends Error {
  constructor(message: string, readonly offset: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "TemplateSyntaxError";
  }
}

export function parseTemplate(source: string): TemplateNode[] {
  try {
    const tokens = tokenizeTemplate(source);
    const result = parseNodes(tokens, 0, 0, true);
    if (result.stop !== undefined) {
      const token = tokens[result.index];
      throw new TemplateSyntaxError(`unexpected {{${result.stop}}}`, token?.offset ?? source.length);
    }
    validateTemplateVariableScopes(result.nodes, new Set(["$"]));
    validateTemplateOperatorSyntax(result.nodes);
    return result.nodes;
  } catch (error) {
    if (error instanceof TemplateSyntaxError) throw error;
    throw new TemplateSyntaxError(error instanceof Error ? error.message : String(error), 0, { cause: error });
  }
}

function tokenizeTemplate(source: string): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  let cursor = 0;
  let trimNext = false;

  while (cursor < source.length) {
    const open = source.indexOf("{{", cursor);
    if (open < 0) {
      let text = source.slice(cursor);
      if (trimNext) text = text.replace(/^\s+/u, "");
      if (text !== "") tokens.push({ kind: "text", value: text, offset: cursor });
      break;
    }

    let text = source.slice(cursor, open);
    if (trimNext) text = text.replace(/^\s+/u, "");
    const trimLeft = source[open + 2] === "-" && /\s/u.test(source[open + 3] ?? "");
    if (trimLeft) text = text.trimEnd();
    if (text !== "") tokens.push({ kind: "text", value: text, offset: cursor });

    const contentStart = open + (trimLeft ? 3 : 2);
    const close = findTemplateClose(source, contentStart);
    if (close < 0) throw new TemplateSyntaxError("unclosed template action", open);

    const trimRight = source[close - 1] === "-" && /\s/u.test(source[close - 2] ?? "");
    const contentEnd = close - (trimRight ? 1 : 0);
    const rawValue = source.slice(contentStart, contentEnd);
    const leadingWhitespace = rawValue.length - rawValue.trimStart().length;
    const value = rawValue.trim();
    if (!value.startsWith("/*") || !value.endsWith("*/")) {
      tokens.push({ kind: "action", value, offset: contentStart + leadingWhitespace });
    }
    trimNext = trimRight;
    cursor = close + 2;
  }

  return tokens;
}

function findTemplateClose(source: string, start: number): number {
  const leadingComment = /^\s*\/\*/u.exec(source.slice(start));
  if (leadingComment) {
    const commentStart = start + leadingComment[0].length - 2;
    const commentEnd = source.indexOf("*/", commentStart + 2);
    if (commentEnd < 0) return -1;
    return source.indexOf("}}", commentEnd + 2);
  }

  let quote = "";
  let escaped = false;
  for (let index = start; index < source.length - 1; index += 1) {
    const character = source[index] ?? "";
    if (quote !== "") {
      if (escaped) escaped = false;
      else if (character === "\\" && quote !== "`") escaped = true;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'" || character === "`") quote = character;
    else if (character === "}" && source[index + 1] === "}") return index;
  }
  return -1;
}

function parseNodes(tokens: TemplateToken[], start: number, rangeDepth: number, topLevel: boolean): ParseResult {
  const nodes: TemplateNode[] = [];
  let index = start;

  while (index < tokens.length) {
    const token = tokens[index];
    if (!token) break;
    if (token.kind === "text") {
      nodes.push({ kind: "text", value: token.value, offset: token.offset });
      index += 1;
      continue;
    }

    if (hasTemplateKeyword(token.value, "end")) {
      const unexpected = token.value.slice(3).trim().split(/\s+/u)[0];
      if (unexpected) throw new TemplateSyntaxError(`unexpected ${JSON.stringify(unexpected)} in end`, token.offset);
      return { nodes, index, stop: token.value };
    }
    if (hasTemplateKeyword(token.value, "else")) {
      if (topLevel && token.value !== "else") {
        const branch = token.value.slice(4).trimStart();
        const first = /^(?:if|with)(?![\p{L}\p{N}_])/u.exec(branch)?.[0] ?? branch.split(/\s+/u)[0];
        if (first !== "if" && first !== "with") throw new TemplateSyntaxError(`unexpected ${JSON.stringify(first)} in else`, token.offset);
      }
      return { nodes, index, stop: token.value };
    }

    const action = token.value;
    try {
    if (hasTemplateKeyword(action, "if")) {
      const remainder = action.slice(2);
      const header = remainder.trimStart();
      const parsed = parseBlock("if", header, tokens, index + 1, rangeDepth, token.offset + 2 + remainder.length - header.length);
      nodes.push(withLocation(parsed.node, token));
      index = parsed.index;
    } else if (hasTemplateKeyword(action, "with")) {
      const remainder = action.slice(4);
      const header = remainder.trimStart();
      const parsed = parseBlock("with", header, tokens, index + 1, rangeDepth, token.offset + 4 + remainder.length - header.length);
      nodes.push(withLocation(parsed.node, token));
      index = parsed.index;
    } else if (hasTemplateKeyword(action, "range")) {
      const remainder = action.slice(5);
      const header = remainder.trimStart();
      const parsed = parseBlock("range", header, tokens, index + 1, rangeDepth, token.offset + 5 + remainder.length - header.length);
      nodes.push(withLocation(parsed.node, token));
      index = parsed.index;
    } else if (hasTemplateKeyword(action, "define")) {
      if (!topLevel) throw new Error("unexpected <define> in command");
      const name = parseTemplateName(action.slice(7));
      const parsed = parseNodes(tokens, index + 1, 0, false);
      if (parsed.stop !== "end") throw new Error(`template definition ${JSON.stringify(name)} is missing {{ end }}`);
      nodes.push(withLocation({ kind: "define", name, body: parsed.nodes }, token));
      index = parsed.index + 1;
    } else if (hasTemplateKeyword(action, "block")) {
      const { name, expression } = parseNamedExpression(action.slice(6), token.offset + 6);
      if (!expression) throw new Error("missing value for block clause");
      const parsed = parseNodes(tokens, index + 1, 0, false);
      if (parsed.stop !== "end") throw new Error(`template block ${JSON.stringify(name)} is missing {{ end }}`);
      nodes.push(withLocation({ kind: "block", name, expression, body: parsed.nodes }, token));
      index = parsed.index + 1;
    } else if (hasTemplateKeyword(action, "template")) {
      const { name, expression } = parseNamedExpression(action.slice(9), token.offset + 9);
      nodes.push(withLocation(expression ? { kind: "template", name, expression } : { kind: "template", name }, token));
      index += 1;
    } else if (action === "break") {
      if (rangeDepth === 0) throw new Error("{{break}} outside {{range}}");
      nodes.push(withLocation({ kind: "break" }, token));
      index += 1;
    } else if (action === "continue") {
      if (rangeDepth === 0) throw new Error("{{continue}} outside {{range}}");
      nodes.push(withLocation({ kind: "continue" }, token));
      index += 1;
    } else if (/^break\s/u.test(action)) {
      const unexpected = action.slice("break".length).trimStart().split(/\s+/u)[0];
      throw new Error(`unexpected ${JSON.stringify(unexpected)} in {{break}}`);
    } else if (/^continue\s/u.test(action)) {
      const unexpected = action.slice("continue".length).trimStart().split(/\s+/u)[0];
      throw new Error(`unexpected ${JSON.stringify(unexpected)} in {{continue}}`);
    } else {
      const assignment = parseAssignment(action, token.offset);
      nodes.push(withLocation(assignment ? { kind: "assignment", ...assignment } : { kind: "output", expression: parseExpression(action, token.offset) }, token));
      index += 1;
    }
    } catch (error) {
      if (error instanceof TemplateSyntaxError) throw error;
      throw new TemplateSyntaxError(error instanceof Error ? error.message : String(error), token.offset, { cause: error });
    }
  }

  return { nodes, index };
}

function hasTemplateKeyword(source: string, keyword: string): boolean {
  return source.startsWith(keyword) && !/[\p{L}\p{N}_]/u.test(source[keyword.length] ?? "");
}

function withLocation<T extends TemplateNode>(node: T, token: TemplateToken): T {
  return { ...node, offset: token.offset, action: token.kind === "action" ? token.value : undefined } as T;
}

function validateTemplateVariableScopes(nodes: readonly TemplateNode[], variables: Set<string>): void {
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
      case "break":
      case "continue":
        break;
      case "output":
        validateExpressionVariableScope(node.expression, variables);
        break;
      case "assignment": {
        const expressionVariables = node.operator === ":=" ? new Set([...variables, node.name]) : variables;
        validateExpressionVariableScope(node.expression, expressionVariables);
        if (node.operator === ":=") variables.add(node.name);
        break;
      }
      case "if":
      case "with":
      case "range": {
        const branchVariables = new Set(variables);
        for (const name of node.declaration?.names ?? []) branchVariables.add(name);
        validateExpressionVariableScope(node.expression, branchVariables);
        validateTemplateVariableScopes(node.body, branchVariables);
        validateTemplateVariableScopes(node.otherwise, branchVariables);
        break;
      }
      case "template":
        if (node.expression) validateExpressionVariableScope(node.expression, variables);
        break;
      case "define":
        validateTemplateVariableScopes(node.body, new Set(["$"]));
        break;
      case "block":
        if (node.expression) validateExpressionVariableScope(node.expression, variables);
        validateTemplateVariableScopes(node.body, new Set(["$"]));
        break;
    }
  }
}

function validateExpressionVariableScope(expression: Expression, variables: ReadonlySet<string>): void {
  for (const command of expression.commands) {
    for (const term of command.terms) validateTermVariableScope(term, variables);
  }
}

function validateTermVariableScope(term: Term, variables: ReadonlySet<string>): void {
  if (term.kind === "pipeline") {
    validateExpressionVariableScope(term.expression, variables);
    return;
  }
  if (term.kind === "field") {
    validateTermVariableScope(term.target, variables);
    return;
  }
  if (term.kind !== "variable") return;
  const name = readTemplateVariable(term.value)?.name;
  if (name && !variables.has(name)) {
    throw new TemplateSyntaxError(`undefined variable ${JSON.stringify(name)}`, term.start ?? 0);
  }
}

function validateTemplateOperatorSyntax(nodes: readonly TemplateNode[]): void {
  for (const node of nodes) {
    switch (node.kind) {
      case "output":
      case "assignment":
        validateExpressionOperatorSyntax(node.expression);
        break;
      case "if":
      case "with":
      case "range":
        validateExpressionOperatorSyntax(node.expression);
        validateTemplateOperatorSyntax(node.body);
        validateTemplateOperatorSyntax(node.otherwise);
        break;
      case "template":
        if (node.expression) validateExpressionOperatorSyntax(node.expression);
        break;
      case "define":
        validateTemplateOperatorSyntax(node.body);
        break;
      case "block":
        if (node.expression) validateExpressionOperatorSyntax(node.expression);
        validateTemplateOperatorSyntax(node.body);
        break;
      case "text":
      case "break":
      case "continue":
        break;
    }
  }
}

function validateExpressionOperatorSyntax(expression: Expression): void {
  for (const command of expression.commands) {
    for (const term of command.terms) {
      if (term.kind === "identifier" && /^[+%!=]+$/u.test(term.name)) {
        const character = term.name[0] ?? "";
        const codePoint = character.codePointAt(0) ?? 0;
        throw new TemplateSyntaxError(`bad character U+${codePoint.toString(16).toUpperCase().padStart(4, "0")} '${character}'`, term.start ?? 0);
      }
      if (term.kind === "pipeline") validateExpressionOperatorSyntax(term.expression);
      else if (term.kind === "field") validateTermOperatorSyntax(term.target);
    }
  }
}

function validateTermOperatorSyntax(term: Term): void {
  if (term.kind === "pipeline") validateExpressionOperatorSyntax(term.expression);
  else if (term.kind === "field") validateTermOperatorSyntax(term.target);
  else if (term.kind === "identifier" && /^[+%!=]+$/u.test(term.name)) {
    const character = term.name[0] ?? "";
    const codePoint = character.codePointAt(0) ?? 0;
    throw new TemplateSyntaxError(`bad character U+${codePoint.toString(16).toUpperCase().padStart(4, "0")} '${character}'`, term.start ?? 0);
  }
}

function parseBlock(kind: "if" | "with" | "range", header: string, tokens: TemplateToken[], start: number, rangeDepth: number, headerOffset = 0): { node: TemplateNode; index: number } {
  if (header.trim() === "") throw new TemplateSyntaxError(`missing value for ${kind}`, headerOffset);
  if (kind === "range") {
    validateRangeVariableHeader(header, headerOffset);
  }
  const { declaration, expression } = parseDeclarationExpression(header, headerOffset, kind);
  const bodyResult = parseNodes(tokens, start, rangeDepth + (kind === "range" ? 1 : 0), false);
  let otherwise: TemplateNode[] = [];
  let index: number;

  if (bodyResult.stop === "end") {
    index = bodyResult.index + 1;
  } else if (bodyResult.stop !== undefined && hasTemplateKeyword(bodyResult.stop, "else")) {
    const stopAction = bodyResult.stop ?? "else";
    const stopToken = tokens[bodyResult.index];
    if (stopAction !== "else") {
      const branch = stopAction.slice(4).trimStart();
      const match = /^(if|with)(?![\p{L}\p{N}_])([\s\S]*)$/u.exec(branch);
      if (!match) {
        const unexpected = branch.split(/\s+/u)[0];
        throw new TemplateSyntaxError(`unexpected ${JSON.stringify(unexpected)} in else`, stopToken?.offset ?? 0);
      }
      const branchKind = match[1];
      if (branchKind === "if" && kind !== "if") throw new TemplateSyntaxError("unexpected <if> in input", stopToken?.offset ?? 0);
      if (branchKind === "with" && kind !== "with") throw new TemplateSyntaxError("unexpected <with> in input", stopToken?.offset ?? 0);
      const nestedHeader = (match[2] ?? "").trimStart();
      const headerOffset = stopAction.indexOf(nestedHeader, 4);
      if (branchKind === "if") {
        const nested = parseBlock("if", nestedHeader, tokens, bodyResult.index + 1, rangeDepth, (stopToken?.offset ?? 0) + (headerOffset < 0 ? 8 : headerOffset));
        otherwise = [stopToken ? withLocation(nested.node, stopToken) : nested.node];
        index = nested.index;
      } else {
        const nested = parseBlock("with", nestedHeader, tokens, bodyResult.index + 1, rangeDepth, (stopToken?.offset ?? 0) + (headerOffset < 0 ? 10 : headerOffset));
        otherwise = [stopToken ? withLocation(nested.node, stopToken) : nested.node];
        index = nested.index;
      }
    } else {
      const elseResult = parseNodes(tokens, bodyResult.index + 1, rangeDepth, false);
      if (elseResult.stop !== "end") throw new TemplateSyntaxError(`{{ ${kind} }} is missing {{ end }}`, tokens[bodyResult.index]?.offset ?? headerOffset);
      otherwise = elseResult.nodes;
      index = elseResult.index + 1;
    }
  } else {
    throw new TemplateSyntaxError(`{{ ${kind} }} is missing {{ end }}`, tokens.at(-1)?.offset ?? headerOffset);
  }

  const node = kind === "range"
    ? { kind, expression, body: bodyResult.nodes, otherwise, ...(declaration ? { declaration } : {}) }
    : { kind, expression, body: bodyResult.nodes, otherwise, ...(declaration ? { declaration } : {}) };
  return { node, index };
}

function parseAssignment(source: string, sourceOffset = 0): { name: string; operator: ":=" | "="; expression: Expression } | undefined {
  const declaration = readVariableDeclaration(source, false);
  if (!declaration) return undefined;
  const expressionSource = source.slice(declaration.expressionStart);
  return {
    name: declaration.names[0] ?? "",
    operator: declaration.operator,
    expression: parseExpression(expressionSource, sourceOffset + declaration.expressionStart),
  };
}

function parseDeclarationExpression(
  source: string,
  sourceOffset = 0,
  context?: "if" | "with" | "range",
): { declaration?: VariableDeclaration; expression: Expression } {
  const declarationHeader = readVariableDeclaration(source, true);
  if (!declarationHeader) return { expression: parseExpression(source, sourceOffset) };
  const initializerAndCondition = source.slice(declarationHeader.expressionStart);
  if (initializerAndCondition.trim() === "") {
    throw new TemplateSyntaxError(`missing value for ${context ?? "command"}`, sourceOffset + declarationHeader.expressionStart);
  }
  const names = declarationHeader.names;
  if (context && names.length > (context === "range" ? 2 : 1)) {
    throw new Error(`too many declarations in ${context}`);
  }
  return {
    declaration: {
      names,
      operator: declarationHeader.operator,
    },
    expression: parseExpression(initializerAndCondition, sourceOffset + declarationHeader.expressionStart),
  };
}

interface VariableDeclarationHeader {
  readonly names: string[];
  readonly operator: ":=" | "=";
  readonly expressionStart: number;
}

function readVariableDeclaration(source: string, allowMultiple: boolean): VariableDeclarationHeader | undefined {
  let cursor = skipTemplateWhitespace(source, 0);
  const first = readTemplateVariable(source, cursor);
  if (!first) return undefined;
  const names = [first.name];
  cursor = first.end;

  while (allowMultiple) {
    const commaOffset = skipTemplateWhitespace(source, cursor);
    if (source[commaOffset] !== ",") break;
    cursor = skipTemplateWhitespace(source, commaOffset + 1);
    const next = readTemplateVariable(source, cursor);
    if (!next) return undefined;
    names.push(next.name);
    cursor = next.end;
  }

  cursor = skipTemplateWhitespace(source, cursor);
  const operator = source.startsWith(":=", cursor) ? ":=" : source[cursor] === "=" ? "=" : undefined;
  if (!operator) return undefined;
  cursor = skipTemplateWhitespace(source, cursor + operator.length);
  return { names, operator, expressionStart: cursor };
}

/** @internal */
export function readTemplateVariable(source: string, start = 0): { name: string; end: number } | undefined {
  if (source[start] !== "$") return undefined;
  let end = start + 1;
  while (end < source.length) {
    const codePoint = source.codePointAt(end);
    if (codePoint === undefined) break;
    const character = String.fromCodePoint(codePoint);
    if (!isTemplateVariableCharacter(character)) break;
    end += character.length;
  }
  return { name: source.slice(start, end), end };
}

function validateRangeVariableHeader(header: string, headerOffset: number): void {
  const firstStart = skipTemplateWhitespace(header, 0);
  const first = readTemplateVariable(header, firstStart);
  if (!first) return;
  const commaOffset = skipTemplateWhitespace(header, first.end);
  if (header[commaOffset] !== ",") return;
  const secondStart = skipTemplateWhitespace(header, commaOffset + 1);
  if (secondStart >= header.length) throw new TemplateSyntaxError("missing value for range", headerOffset);
  const second = readTemplateVariable(header, secondStart);
  if (!second) throw new TemplateSyntaxError("range can only initialize variables", headerOffset + commaOffset + 1);
  const suffixStart = skipTemplateWhitespace(header, second.end);
  if (suffixStart < header.length && !header.startsWith(":=", suffixStart) && header[suffixStart] !== "=" && header[suffixStart] !== ",") {
    throw new TemplateSyntaxError("range can only initialize variables", headerOffset + commaOffset + 1);
  }
}

function skipTemplateWhitespace(source: string, start: number): number {
  let cursor = start;
  while (cursor < source.length && /\s/u.test(source[cursor] ?? "")) cursor += 1;
  return cursor;
}

function isTemplateVariableCharacter(character: string): boolean {
  return isGoUnicode17Letter(character) || isGoUnicode17Decimal(character) || character === "_";
}

function parseTemplateName(source: string): string {
  const terms = tokenizeExpression(source);
  if (terms.length !== 1 || terms[0]?.kind !== "literal" || typeof terms[0].value !== "string") {
    throw new Error("template name must be a quoted string");
  }
  return terms[0].value;
}

function parseNamedExpression(source: string, sourceOffset = 0): { name: string; expression?: Expression } {
  const tokens = tokenizeExpression(source);
  const first = tokens[0];
  if (!first || first.kind !== "literal" || typeof first.value !== "string") {
    throw new Error("template name must be a quoted string");
  }
  const nameEnd = source.indexOf(first.raw) + first.raw.length;
  const remainderSource = source.slice(nameEnd);
  const leadingWhitespace = remainderSource.length - remainderSource.trimStart().length;
  const remainder = remainderSource.trim();
  return { name: first.value, ...(remainder ? { expression: parseExpression(remainder, sourceOffset + nameEnd + leadingWhitespace) } : {}) };
}

interface Lexeme {
  readonly kind: "word" | "string" | "punctuation";
  readonly value: string;
  readonly raw: string;
  readonly start: number;
  readonly end: number;
  readonly literal?: unknown;
}

function tokenizeExpression(source: string): Array<Term & { readonly raw: string }> {
  return lexExpression(source).filter((token) => token.kind !== "punctuation").map((token) => {
    const term = parseAtom(token);
    return { ...term, raw: token.raw } as Term & { readonly raw: string };
  });
}

function isPunctuation(token: Lexeme | undefined, value: string): boolean {
  return token?.kind === "punctuation" && token.value === value;
}

export function parseExpression(source: string, sourceOffset = 0): Expression {
  return parseExpressionLexemes(lexExpression(source), sourceOffset);
}

function parseExpressionLexemes(lexemes: Lexeme[], sourceOffset: number): Expression {
  let cursor = 0;
  const commands: Command[] = [];

  while (cursor < lexemes.length) {
    if (isPunctuation(lexemes[cursor], ")")) throw new Error("unexpected right paren");
    const terms: Term[] = [];
    let previousToken: Lexeme | undefined;
    while (cursor < lexemes.length && !isPunctuation(lexemes[cursor], "|") && !isPunctuation(lexemes[cursor], ")")) {
      const token = lexemes[cursor];
      if (!token) break;
      if (previousToken && token.start === previousToken.end) {
        if (token.kind === "string") throw new Error(`unexpected ${JSON.stringify(token.raw)} in operand`);
        if (token.kind === "word" && token.value.startsWith(".")) {
          const previousTerm = terms.at(-1);
          if (token.value === ".") throw new Error('unexpected <.> in operand');
          if (previousTerm?.kind === "literal" || previousTerm?.kind === "path" && previousTerm.value === ".") {
            throw new Error(`unexpected . after term ${JSON.stringify(previousToken.raw)}`);
          }
        }
      }
      if (isPunctuation(token, "(")) {
        const openingPosition = token.start;
        cursor += 1;
        const nested = parseExpressionFromLexemes(lexemes, cursor, sourceOffset);
        cursor = nested.index;
        if (!isPunctuation(lexemes[cursor], ")")) throw new Error("unclosed parenthesized template expression");
        const closingToken = lexemes[cursor];
        const closingPosition = closingToken?.end ?? openingPosition + 1;
        cursor += 1;
        let term: Term = { kind: "pipeline", expression: nested.expression, start: sourceOffset + openingPosition, end: sourceOffset + closingPosition };
        const suffix = lexemes[cursor];
        if (suffix?.kind === "word" && suffix.start === closingPosition && suffix.value.startsWith(".")) {
          if (suffix.value.length === 1) throw new Error('unexpected <.> in operand');
          for (const field of suffix.value.slice(1).split(".")) term = { kind: "field", target: term, name: field, start: sourceOffset + openingPosition, end: sourceOffset + suffix.end };
          cursor += 1;
        }
        terms.push(term);
        previousToken = suffix?.start === closingPosition ? suffix : lexemes[cursor - 1];
        continue;
      }
      if (token.kind === "punctuation" && token.value === ",") throw new Error('unexpected "," in operand');
      let atom: Term;
      try {
        atom = parseAtom(token, sourceOffset);
      } catch (error) {
        if (token.kind === "word" && /^\d+\.[A-Za-z_]/u.test(token.raw)) throw new Error(JSON.stringify(token.raw), { cause: error });
        throw error;
      }
      terms.push(atom);
      cursor += 1;
      previousToken = token;
    }
    if (terms.length === 0) {
      if (isPunctuation(lexemes[cursor], "|")) throw new Error('unexpected "|" in command');
      throw new Error("missing value for command");
    }
    commands.push({ terms });
    if (isPunctuation(lexemes[cursor], "|")) cursor += 1;
  }

  if (commands.length === 0) throw new Error("missing value for command");
  for (let index = 1; index < commands.length; index += 1) {
    const term = commands[index]?.terms[0];
    if (term?.kind === "literal" || term?.kind === "path" && term.value === ".") {
      throw new Error(`non executable command in pipeline stage ${index + 1}`);
    }
  }
  return { commands };
}

function parseExpressionFromLexemes(lexemes: Lexeme[], start: number, sourceOffset: number): { expression: Expression; index: number } {
  const suffix = lexemes.slice(start);
  const close = findClosingParen(suffix);
  if (close === 0) throw new Error("missing value for parenthesized pipeline");
  const inner = suffix.slice(0, close);
  const expression = parseExpressionFromTokens(inner, sourceOffset);
  return { expression, index: start + close };
}

function parseExpressionFromTokens(tokens: Lexeme[], sourceOffset: number): Expression {
  return parseExpressionLexemes(tokens, sourceOffset);
}

function findClosingParen(tokens: Lexeme[]): number {
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind !== "punctuation") continue;
    const value = token.value;
    if (value === "(") depth += 1;
    else if (value === ")") {
      if (depth === 0) return index;
      depth -= 1;
    }
  }
  return tokens.length;
}

function lexExpression(source: string): Lexeme[] {
  const tokens: Lexeme[] = [];
  let index = 0;
  while (index < source.length) {
    const character = source[index] ?? "";
    if (/\s/u.test(character)) {
      index += 1;
      continue;
    }
    if (character === "(" || character === ")" || character === "|" || character === ",") {
      tokens.push({ kind: "punctuation", value: character, raw: character, start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (character === ";") throw new Error("bad character U+003B ';'");
    if (character === '"' || character === "'" || character === "`") {
      const quote = character;
      const start = index;
      index += 1;
      let escaped = false;
      while (index < source.length) {
        const current = source[index] ?? "";
        if (quote !== "`" && current === "\n") throw new Error(quote === "'" ? "unterminated character constant" : "unterminated quoted string");
        if (escaped) escaped = false;
        else if (current === "\\" && quote !== "`") escaped = true;
        else if (current === quote) break;
        index += 1;
      }
      if (index >= source.length) throw new Error("unterminated string in template expression");
      index += 1;
      const raw = source.slice(start, index);
      const literal = quote === "'" ? raw.slice(1, -1) : parseGoStringLiteral(raw);
      tokens.push({ kind: "string", value: typeof literal === "string" ? literal : literal.toString(), raw, start, end: index, literal });
      continue;
    }

    const start = index;
    while (index < source.length && !/\s/u.test(source[index] ?? "") && !"()|,;\"'`".includes(source[index] ?? "")) index += 1;
    const raw = source.slice(start, index);
    const firstCodePoint = raw.codePointAt(0);
    const firstCharacter = firstCodePoint === undefined ? "" : String.fromCodePoint(firstCodePoint);
    if (raw.startsWith("$") || raw.startsWith(".") || isGoUnicode17Letter(firstCharacter) || raw.startsWith("_")) {
      const firstCharacterOffset = raw.startsWith("$") ? 1 : 0;
      let invalidOffset = -1;
      for (let offset = firstCharacterOffset; offset < raw.length;) {
        const codePoint = raw.codePointAt(offset);
        const character = codePoint === undefined ? "" : String.fromCodePoint(codePoint);
        if (!isGoUnicode17Letter(character) && !isGoUnicode17Decimal(character) && character !== "_" && character !== ".") {
          invalidOffset = offset;
          break;
        }
        offset += character.length;
      }
      if (invalidOffset >= 0) {
        const codePoint = raw.codePointAt(invalidOffset) ?? 0;
        const character = String.fromCodePoint(codePoint);
        throw new Error(`bad character U+${codePoint.toString(16).toUpperCase().padStart(4, "0")} '${character}'`);
      }
    }
    const fieldSuffix = splitLiteralFieldSuffix(raw);
    if (fieldSuffix) {
      const split = start + fieldSuffix.term.length;
      tokens.push({ kind: "word", value: fieldSuffix.term, raw: fieldSuffix.term, start, end: split });
      tokens.push({ kind: "word", value: fieldSuffix.field, raw: fieldSuffix.field, start: split, end: index });
    } else {
      tokens.push({ kind: "word", value: raw, raw, start, end: index });
    }
  }
  return tokens;
}

function splitLiteralFieldSuffix(raw: string): { term: string; field: string } | undefined {
  for (const literal of ["true", "false", "nil"]) {
    if (raw.startsWith(`${literal}.`)) return { term: literal, field: raw.slice(literal.length) };
  }
  if (raw.startsWith("..")) return { term: ".", field: raw.slice(1) };
  for (let split = raw.length - 1; split > 0; split -= 1) {
    const term = raw.slice(0, split);
    const field = raw.slice(split);
    if (!field.startsWith(".") || field.length === 1 || !/[.eEpP]|i$/u.test(term)) continue;
    try {
      if (parseGoNumericLiteral(term)) return { term, field };
    } catch {
      // Continue until the longest valid numeric prefix is found.
    }
  }
  return undefined;
}

function parseAtom(token: Lexeme, sourceOffset = 0): Term {
  let term: Term;
  if (token.kind === "string" && token.raw.startsWith("'")) {
    term = { kind: "literal", value: parseGoRuneLiteral(token.raw), numericType: "int" };
  } else if (token.kind === "string") {
    term = { kind: "literal", value: token.literal ?? token.value };
  } else {
    if (token.kind === "punctuation") throw new Error(`unexpected ${JSON.stringify(token.value)} in template expression`);
    const value = token.value;
    if (value === ".") term = { kind: "path", value: "." };
    else if (value.startsWith("$")) term = { kind: "variable", value };
    else if (value === "true") term = { kind: "literal", value: true };
    else if (value === "false") term = { kind: "literal", value: false };
    else if (value === "nil") term = { kind: "literal", value: null };
    else if (/^[+%=]+$/u.test(value)) term = { kind: "identifier", name: value };
    else {
      const numeric = parseGoNumericLiteral(value);
      if (numeric?.kind === "complex128") {
        term = { kind: "literal", value: { real: numeric.real, imaginary: numeric.imaginary }, numericType: "complex128", numericText: value };
      } else if (numeric) {
        term = { kind: "literal", value: numeric.value, numericType: numeric.kind, numericText: value };
      } else if (value.startsWith(".")) {
        term = { kind: "path", value };
      } else {
        term = { kind: "identifier", name: value };
      }
    }
  }
  return { ...term, start: sourceOffset + token.start, end: sourceOffset + token.end };
}


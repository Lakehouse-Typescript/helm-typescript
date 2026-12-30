import { quoteGoRune, quoteGoString } from "../compat/go-quote.js";
import { goStringLength } from "../compat/go-string.js";
import { isGoUnicode17Decimal, isGoUnicode17Letter } from "../compat/go-unicode.js";

/* A port of the lexer in Go's text/template/parse, so that wrong templates give the same errors at the same places. */

export type TokenType =
  | "error" | "bool" | "char" | "charConstant" | "complex" | "assign" | "declare" | "eof" | "field" | "identifier"
  | "leftDelim" | "leftParen" | "number" | "pipe" | "rawString" | "rightDelim" | "rightParen" | "space" | "string" | "text" | "variable"
  | Keyword;

type Keyword = "block" | "break" | "continue" | "dot" | "define" | "else" | "end" | "if" | "nil" | "range" | "template" | "with";

export interface Token {
  readonly type: TokenType;
  readonly position: number;
  readonly value: string;
  readonly line: number;
}

const keywords: ReadonlyMap<string, Keyword> = new Map<string, Keyword>([
  ...(["block", "break", "continue", "define", "else", "end", "if", "nil", "range", "template", "with"] as const).map((word) => [word, word] as const),
  [".", "dot"],
]);
const keywordTypes: ReadonlySet<TokenType> = new Set(keywords.values());
const leftTrimMarker = /^-[ \t\r\n]/u;
const rightTrimMarker = /^[ \t\r\n]-/u;

/** Describes a token in an error. */
export function describeToken({ type, value }: Token): string {
  if (type === "eof") return "EOF";
  if (type === "error") return value;
  if (keywordTypes.has(type)) return `<${value}>`;
  return goStringLength(value) > 10 ? `${quoteGoString(Array.from(value).slice(0, 10).join(""))}...` : quoteGoString(value);
}

export class TemplateLexer {
  private position = 0;
  private start = 0;
  private line = 1;
  private startLine = 1;
  private parenthesisDepth = 0;
  private isInsideAction = false;
  private nextLineBreak: number;

  constructor(
    private input: string,
    /** Functions with these names hide the keywords. */
    private readonly hasFunction: (name: string) => boolean,
  ) {
    this.nextLineBreak = input.indexOf("\n");
  }

  next(): Token {
    return this.isInsideAction ? this.readAction() : this.readText();
  }

  private take(type: TokenType): Token {
    const token = { type, position: this.start, value: this.input.slice(this.start, this.position), line: this.startLine };
    this.skip();
    return token;
  }

  /** Begins the next token here. */
  private skip(): void {
    while (this.nextLineBreak >= 0 && this.nextLineBreak < this.position) {
      this.line += 1;
      this.nextLineBreak = this.input.indexOf("\n", this.nextLineBreak + 1);
    }
    this.start = this.position;
    this.startLine = this.line;
  }

  private fail(message: string): Token {
    const token: Token = { type: "error", position: this.start, value: message, line: this.startLine };
    this.input = "";
    this.nextLineBreak = -1;
    this.position = 0;
    this.start = 0;
    return token;
  }

  private readText(): Token {
    while (true) {
      const action = this.input.indexOf("{{", this.position);
      if (action < 0) {
        this.position = this.input.length;
        return this.take(this.position > this.start ? "text" : "eof");
      }
      if (action > this.position) {
        const hasMarker = leftTrimMarker.test(this.input.slice(action + 2, action + 4));
        const text = this.input.slice(this.start, action);
        this.position = this.start + (hasMarker ? text.replace(/[ \t\r\n]+$/u, "") : text).length;
        const token = this.take("text");
        this.position = action;
        this.skip();
        if (token.value !== "") return token;
      }
      this.position = action + 2;
      const markerLength = leftTrimMarker.test(this.input.slice(this.position, this.position + 2)) ? 2 : 0;
      if (this.input.startsWith("/*", this.position + markerLength)) {
        this.position += markerLength;
        this.skip();
        const problem = this.skipComment();
        if (problem !== undefined) return this.fail(problem);
        continue;
      }
      const token = this.take("leftDelim");
      this.isInsideAction = true;
      this.position += markerLength;
      this.skip();
      this.parenthesisDepth = 0;
      return token;
    }
  }

  /** Skips a comment with its closing delimiter, or returns what is wrong with it. */
  private skipComment(): string | undefined {
    const end = this.input.indexOf("*/", this.position + 2);
    if (end < 0) return "unclosed comment";
    this.position = end + 2;
    const delimiter = this.getRightDelimiter();
    if (delimiter === undefined) return "comment ends before closing delimiter";
    this.position += delimiter;
    if (delimiter > 2) this.skipSpaces();
    this.skip();
    return undefined;
  }

  /** Returns the length of the closing delimiter that stands here, with its trim marker. */
  private getRightDelimiter(): number | undefined {
    if (this.input.startsWith("}}", this.position)) return 2;
    return rightTrimMarker.test(this.input.slice(this.position, this.position + 2)) && this.input.startsWith("}}", this.position + 2) ? 4 : undefined;
  }

  private skipSpaces(): void {
    while (isSpace(this.input[this.position])) this.position += 1;
  }

  private readRightDelimiter(length: number): Token {
    this.position += length - 2;
    this.skip();
    this.position += 2;
    const token = this.take("rightDelim");
    if (length > 2) {
      this.skipSpaces();
      this.skip();
    }
    this.isInsideAction = false;
    return token;
  }

  private readAction(): Token {
    const delimiter = this.getRightDelimiter();
    if (delimiter !== undefined) return this.parenthesisDepth === 0 ? this.readRightDelimiter(delimiter) : this.fail("unclosed left paren");
    const character = this.peek();
    if (character === undefined) return this.fail("unclosed action");
    if (isSpace(character)) return this.readSpace();
    this.position += character.length;
    switch (character) {
      case "=": return this.take("assign");
      case ":":
        if (this.input[this.position] !== "=") return this.fail("expected :=");
        this.position += 1;
        return this.take("declare");
      case "|": return this.take("pipe");
      case "\"": return this.readQuoted("\"", "string", "unterminated quoted string");
      case "'": return this.readQuoted("'", "charConstant", "unterminated character constant");
      case "`": {
        const end = this.input.indexOf("`", this.position);
        if (end < 0) return this.fail("unterminated raw quoted string");
        this.position = end + 1;
        return this.take("rawString");
      }
      case "$": return this.readName("variable");
      case "(":
        this.parenthesisDepth += 1;
        return this.take("leftParen");
      case ")":
        this.parenthesisDepth -= 1;
        return this.parenthesisDepth < 0 ? this.fail("unexpected right paren") : this.take("rightParen");
      default:
        if (character === "." && this.position < this.input.length && !/\d/u.test(this.input.charAt(this.position))) return this.readName("field");
        if (/[.+\-\d]/u.test(character)) {
          this.position -= 1;
          return this.readNumber();
        }
        if (isAlphaNumeric(character)) return this.readIdentifier();
        if (character > " " && character < "\x7f") return this.take("char");
        return this.fail(`unrecognized character in action: ${describeCharacter(character)}`);
    }
  }

  private readSpace(): Token {
    this.skipSpaces();
    // The last space may belong to a trim marker.
    this.position -= 1;
    const delimiter = this.getRightDelimiter();
    if (delimiter === undefined || delimiter === 2) this.position += 1;
    else if (this.position === this.start) return this.readRightDelimiter(delimiter);
    return this.take("space");
  }

  private readQuoted(quote: string, type: TokenType, problem: string): Token {
    while (true) {
      const character = this.input[this.position];
      const escaped = character === "\\" ? this.input[this.position + 1] : character;
      if (escaped === undefined || escaped === "\n") return this.fail(problem);
      this.position += character === "\\" ? 2 : 1;
      if (character === quote) return this.take(type);
    }
  }

  private readIdentifier(): Token {
    this.readAlphaNumeric();
    if (!this.isAtTerminator()) return this.fail(`bad character ${describeCharacter(this.peek())}`);
    const word = this.input.slice(this.start, this.position);
    const keyword = keywords.get(word);
    if (keyword !== undefined && !((keyword === "break" || keyword === "continue") && this.hasFunction(word))) return this.take(keyword);
    return this.take(word === "true" || word === "false" ? "bool" : "identifier");
  }

  /** Reads the rest of a field or variable after its first character. */
  private readName(type: "field" | "variable"): Token {
    if (this.isAtTerminator()) return this.take(type === "variable" ? type : "dot");
    this.readAlphaNumeric();
    return this.isAtTerminator() ? this.take(type) : this.fail(`bad character ${describeCharacter(this.peek())}`);
  }

  private readAlphaNumeric(): void {
    for (let character = this.peek(); character !== undefined && isAlphaNumeric(character); character = this.peek()) this.position += character.length;
  }

  private isAtTerminator(): boolean {
    const character = this.input[this.position];
    return character === undefined || " \t\r\n.,|:()".includes(character) || this.input.startsWith("}}", this.position);
  }

  private readNumber(): Token {
    const createError = (): Token => this.fail(`bad number syntax: ${quoteGoString(this.input.slice(this.start, this.position))}`);
    if (!this.scanNumber()) return createError();
    if (!/[+-]/u.test(this.input.charAt(this.position))) return this.take("number");
    return this.scanNumber() && this.input[this.position - 1] === "i" ? this.take("complex") : createError();
  }

  private scanNumber(): boolean {
    const accept = (pattern: RegExp): string => {
      const text = pattern.exec(this.input.slice(this.position))?.[0] ?? "";
      this.position += text.length;
      return text;
    };
    accept(/^[+-]/u);
    const prefix = accept(/^0[xobXOB]?/u).charAt(1).toLowerCase();
    if (prefix === "x") accept(/^[\d_a-f]*(?:\.[\d_a-f]*)?(?:p[+-]?[\d_]*)?/iu);
    else if (prefix === "o") accept(/^[0-7_]*(?:\.[0-7_]*)?/u);
    else if (prefix === "b") accept(/^[01_]*(?:\.[01_]*)?/u);
    else accept(/^[\d_]*(?:\.[\d_]*)?(?:e[+-]?[\d_]*)?/iu);
    accept(/^i/u);
    const next = this.peek();
    if (next === undefined || !isAlphaNumeric(next)) return true;
    this.position += next.length;
    return false;
  }

  /** Returns the next character, or undefined at the end. */
  private peek(): string | undefined {
    const code = this.input.codePointAt(this.position);
    return code === undefined ? undefined : String.fromCodePoint(code);
  }
}

function isSpace(character: string | undefined): boolean {
  return character === " " || character === "\t" || character === "\r" || character === "\n";
}

function isAlphaNumeric(character: string): boolean {
  return character < "\x80" ? /\w/u.test(character) : isGoUnicode17Letter(character) || isGoUnicode17Decimal(character);
}

/** Formats a character like Go's %#U. The end of the input counts as -1. */
function describeCharacter(character: string | undefined): string {
  if (character === undefined) return "U+FFFFFFFFFFFFFFFF";
  const code = character.codePointAt(0) ?? 0;
  const valid = code >= 0xdc80 && code <= 0xdcff ? 0xfffd : code;
  const quoted = quoteGoRune(valid);
  const isPrintable = !/^'\\[^'\\]/u.test(quoted);
  return `U+${valid.toString(16).toUpperCase().padStart(4, "0")}${isPrintable ? ` '${String.fromCodePoint(valid)}'` : ""}`;
}

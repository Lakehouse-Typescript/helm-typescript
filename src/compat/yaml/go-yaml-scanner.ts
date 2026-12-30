/*
 * Splits YAML text into tokens exactly like the YAML libraries that Helm uses (go.yaml.in/yaml/v2 and v3,
 * both ports of libyaml). It accepts the same input and reports the same errors at the same lines.
 * Version 3 also collects the comments.
 */

import { readYamlInput } from "./go-yaml-input.js";

export type YamlTokenType =
  | "streamStart" | "streamEnd" | "versionDirective" | "tagDirective" | "documentStart" | "documentEnd"
  | "blockSequenceStart" | "blockMappingStart" | "blockEnd"
  | "flowSequenceStart" | "flowSequenceEnd" | "flowMappingStart" | "flowMappingEnd"
  | "blockEntry" | "flowEntry" | "key" | "value" | "alias" | "anchor" | "tag" | "scalar";

export type YamlScalarStyle = "plain" | "single" | "double" | "literal" | "folded";

export interface YamlToken {
  readonly type: YamlTokenType;
  /** Where the token starts: a zero-based line, and the number of characters before it. */
  readonly line: number;
  readonly index: number;
  /** Scalar text, anchor or alias name, tag handle, or `major.minor` of a %YAML directive. */
  readonly value: string;
  /** The rest of a tag after its handle, or the prefix that a %TAG directive defines. */
  readonly suffix: string;
  readonly style: YamlScalarStyle;
}

/** A comment before, behind or after the token that starts at `tokenIndex`. */
export interface YamlComment {
  tokenIndex: number;
  /** Where the text was scanned from, and where it ends. */
  readonly scanIndex: number;
  readonly endIndex: number;
  readonly start: Mark;
  head: string;
  line: string;
  foot: string;
}

/** @internal */
export class GoYamlError extends Error {
  constructor(problem: string, line = 0) {
    super(`yaml: ${line === 0 ? "" : `line ${line}: `}${problem}`);
    this.name = "GoYamlError";
  }
}

interface Mark {
  readonly index: number;
  readonly line: number;
  readonly column: number;
}

interface SimpleKey {
  possible: boolean;
  readonly required: boolean;
  readonly tokenNumber: number;
  readonly mark: Mark;
}

const maximumDepth = 10_000;
const maximumCommentLookahead = 512;
const plainBlockText = /(?:[^\0\t\n\r :\u0085\u2028\u2029]|:(?![\0\t\n\r \u0085\u2028\u2029]))*/y;
const plainFlowText = /(?:[^\0\t\n\r :,?[\]{}\u0085\u2028\u2029]|:(?![\0\t\n\r \u0085\u2028\u2029]))*/y;
const singleQuotedText = /[^\0\t\n\r '\u0085\u2028\u2029]*/y;
const doubleQuotedText = /[^\0\t\n\r "\\\u0085\u2028\u2029]*/y;
const lineText = /[^\0\n\r\u0085\u2028\u2029]*/y;
const anchorText = /[0-9A-Za-z_-]*/y;
const highSurrogate = /[\ud800-\udbff]/;
const tagUriCharacter = /[0-9A-Za-z_\-;/?:@&=+$,.!~*'()[\]]/u;

export class YamlScanner {
  private readonly source: string;
  /** Reading this far is an error. */
  private readonly unreadableFrom: number;
  private readonly inputProblem: string;
  private position = 0;
  private index = 0;
  private line = 0;
  private column = 0;

  private tokens: YamlToken[] = [];
  private tokensHead = 0;
  private tokensParsed = 0;
  private readonly simpleKeys: SimpleKey[] = [];
  private readonly simpleKeysByToken = new Map<number, number>();
  private simpleKeyAllowed = true;
  private indent = -1;
  private readonly indents: number[] = [];
  private flowLevel = 0;
  /** Where the token that is being read starts. */
  private tokenStart: Mark = { index: 0, line: 0, column: 0 };
  /** Line breaks since the last character that was not blank. */
  private newlines = 0;
  /** All comments so far, in version 3 only. */
  readonly comments: YamlComment[] = [];

  constructor(source: string, private readonly version: 2 | 3 = 2) {
    const { text, problem, unreadableFrom } = readYamlInput(source);
    // The zero characters mark the end, so that looking a few characters ahead is always safe.
    this.source = `${text}\0\0\0\0`;
    this.inputProblem = problem;
    this.unreadableFrom = unreadableFrom;
    this.simpleKeys.push({ possible: false, required: false, tokenNumber: 0, mark: this.mark() });
    this.push("streamStart");
    this.checkReadable();
  }

  peek(): YamlToken {
    this.fetchTokens();
    const token = this.tokens[this.tokensHead];
    if (!token) throw new GoYamlError("did not find expected node content");
    return token;
  }

  skip(): void {
    this.tokensParsed += 1;
    this.tokensHead += 1;
    if (this.tokensHead > 1024) {
      this.tokens = this.tokens.slice(this.tokensHead);
      this.tokensHead = 0;
    }
  }

  private fetchTokens(): void {
    // A key is only known to be one when its ":" follows, so its token cannot be handed out before that.
    for (;;) {
      // Version 3 looks two tokens further, to find the comments that follow a token in time.
      if (this.tokensHead < this.tokens.length - (this.version === 3 ? 2 : 0)) {
        const keyIndex = this.simpleKeysByToken.get(this.tokensParsed);
        if (keyIndex === undefined) return;
        const key = this.simpleKeys[keyIndex];
        if (!key || !this.isValidSimpleKey(key)) return;
      }
      this.fetchNextToken();
      this.checkReadable();
    }
  }

  private checkReadable(): void {
    if (this.position + 3 >= this.unreadableFrom) throw new GoYamlError(this.inputProblem);
  }

  private fail(problem: string, startLine = this.tokenStart.line): never {
    this.checkReadable();
    // Version 2 reports where the problem is, and version 3 where the token starts.
    const line = this.version === 3 && startLine !== 0 ? startLine : this.line;
    throw new GoYamlError(problem, line === 0 ? 0 : line + 1);
  }

  private mark(): Mark {
    return { index: this.index, line: this.line, column: this.column };
  }

  private at(offset = 0): string {
    return this.source[this.position + offset] ?? "\0";
  }

  private advance(count = 1): void {
    for (let step = 0; step < count; step += 1) {
      if (!isBlank(this.at())) this.newlines = 0;
      this.position += isSurrogatePair(this.source, this.position) ? 2 : 1;
      this.index += 1;
      this.column += 1;
    }
  }

  private advanceLine(): void {
    const width = this.at() === "\r" && this.at(1) === "\n" ? 2 : 1;
    this.position += width;
    this.index += width;
    this.column = 0;
    this.line += 1;
    this.newlines += 1;
  }

  private readCharacter(): string {
    const start = this.position;
    this.advance();
    return this.source.slice(start, this.position);
  }

  /** Reads the text that a sticky expression without line breaks matches here. */
  private readText(expression: RegExp): string {
    expression.lastIndex = this.position;
    const text = expression.exec(this.source)?.[0] ?? "";
    const length = highSurrogate.test(text) ? Array.from(text).length : text.length;
    if (this.version === 3 && /[^ \t]/u.test(text)) this.newlines = 0;
    this.position += text.length;
    this.index += length;
    this.column += length;
    return text;
  }

  private readLineBreak(): string {
    const character = this.at();
    if (!isBreak(character)) return "";
    this.advanceLine();
    return character === "\u2028" || character === "\u2029" ? character : "\n";
  }

  private skipBlanks(): void {
    while (isBlank(this.at())) this.advance();
  }

  private skipComment(): void {
    if (this.at() === "#") this.readText(lineText);
  }

  private atDocumentIndicator(): boolean {
    if (this.column !== 0) return false;
    const character = this.at();
    return (character === "-" || character === ".") && this.at(1) === character && this.at(2) === character && isBlankOrEnd(this.at(3));
  }

  private push(type: YamlTokenType, value = "", suffix = "", style: YamlScalarStyle = "plain", start = this.tokenStart): void {
    this.tokens.push({ type, line: start.line, index: start.index, value, suffix, style });
  }

  private insert(tokenNumber: number, type: YamlTokenType, start: Mark): void {
    const token: YamlToken = { type, line: start.line, index: start.index, value: "", suffix: "", style: "plain" };
    // The place may be gone already, as in `{}x: y`; the library then adds the token at the end.
    if (tokenNumber < this.tokensParsed) this.tokens.push(token);
    else this.tokens.splice(this.tokensHead + tokenNumber - this.tokensParsed, 0, token);
  }

  private fetchNextToken(): void {
    const scanStart = this.mark();
    this.skipToNextToken(scanStart);
    this.tokenStart = this.mark();
    this.unrollIndent(this.column, scanStart);
    const character = this.at();
    const next = this.at(1);
    if (character === "\0") return this.fetchStreamEnd();
    if (this.column === 0 && character === "%") return this.fetchDirective();
    if (this.atDocumentIndicator()) {
      this.startOutsideContent();
      this.push(character === "-" ? "documentStart" : "documentEnd");
      return this.advance(3);
    }
    if (this.version === 2) return this.fetchContentToken(character, next);

    // A comment behind ":" or "," belongs to what is before that character.
    const previous = character === (this.flowLevel === 0 ? ":" : ",") ? this.tokens.at(-1) : undefined;
    const commentTokenIndex = previous?.index ?? this.tokenStart.index;
    this.fetchContentToken(character, next);
    if (this.tokens.at(-1)?.type !== "blockEntry") this.scanLineComment(commentTokenIndex);
  }

  private fetchContentToken(character: string, next: string): void {
    if (character === "[") return this.fetchFlowStart("flowSequenceStart");
    if (character === "{") return this.fetchFlowStart("flowMappingStart");
    if (character === "]") return this.fetchFlowEnd("flowSequenceEnd");
    if (character === "}") return this.fetchFlowEnd("flowMappingEnd");
    if (character === ",") {
      this.removeSimpleKey();
      this.simpleKeyAllowed = true;
      return this.pushIndicator("flowEntry");
    }
    if (character === "-" && isBlankOrEnd(next)) return this.fetchBlockEntry();
    if (character === "?" && (this.flowLevel > 0 || isBlankOrEnd(next))) return this.fetchKey();
    if (character === ":" && (this.flowLevel > 0 || isBlankOrEnd(next))) return this.fetchValue();
    if (character === "*") return this.fetchContent(() => this.scanAnchor("alias"));
    if (character === "&") return this.fetchContent(() => this.scanAnchor("anchor"));
    if (character === "!") return this.fetchContent(() => this.scanTag());
    if ((character === "|" || character === ">") && this.flowLevel === 0) {
      this.removeSimpleKey();
      this.simpleKeyAllowed = true;
      return this.scanBlockScalar(character === "|");
    }
    if (character === "'" || character === '"') return this.fetchContent(() => this.scanQuotedScalar(character));
    const startsPlainScalar = !isBlank(character) && !isBreak(character) && !"-?:,[]{}#&*!|>'\"%@`".includes(character) ||
      character === "-" && !isBlank(next) ||
      this.flowLevel === 0 && (character === "?" || character === ":") && !isBlankOrEnd(next);
    if (startsPlainScalar) return this.fetchContent(() => this.scanPlainScalar());
    this.fail("found character that cannot start any token");
  }

  private skipToNextToken(scanStart: Mark): void {
    for (;;) {
      while (this.at() === " " || (this.flowLevel > 0 || !this.simpleKeyAllowed) && this.at() === "\t") this.advance();
      if (this.version === 3) {
        this.moveEntryComment();
        if (this.at() === "#") this.scanComments(scanStart);
      } else this.skipComment();
      if (!isBreak(this.at())) return;
      this.advanceLine();
      if (this.flowLevel === 0) this.simpleKeyAllowed = true;
    }
  }

  private isValidSimpleKey(key: SimpleKey): boolean {
    if (!key.possible) return false;
    // A key must fit on one line and be shorter than 1024 characters.
    if (key.mark.line >= this.line && key.mark.index + 1024 >= this.index) return true;
    if (key.required) this.fail("could not find expected ':'", key.mark.line);
    key.possible = false;
    return false;
  }

  private saveSimpleKey(): void {
    if (!this.simpleKeyAllowed) return;
    const key: SimpleKey = {
      possible: true,
      required: this.flowLevel === 0 && this.indent === this.column,
      tokenNumber: this.tokensParsed + this.tokens.length - this.tokensHead,
      mark: this.mark(),
    };
    this.removeSimpleKey();
    this.simpleKeys[this.simpleKeys.length - 1] = key;
    this.simpleKeysByToken.set(key.tokenNumber, this.simpleKeys.length - 1);
  }

  private removeSimpleKey(): void {
    const key = this.simpleKeys.at(-1);
    if (!key?.possible) return;
    if (key.required) this.fail("could not find expected ':'", key.mark.line);
    key.possible = false;
    this.simpleKeysByToken.delete(key.tokenNumber);
  }

  private rollIndent(column: number, type: YamlTokenType, key?: SimpleKey): void {
    if (this.flowLevel > 0 || this.indent >= column) return;
    this.indents.push(this.indent);
    this.indent = column;
    if (this.indents.length > maximumDepth) this.failDepth();
    if (key) this.insert(key.tokenNumber, type, key.mark);
    else this.push(type);
  }

  private failDepth(): never {
    this.fail(`exceeded max depth of ${maximumDepth}`, this.simpleKeys.at(-1)?.mark.line);
  }

  private unrollIndent(column: number, scanStart: Mark): void {
    if (this.flowLevel > 0) return;
    let end = this.version === 3 ? { ...scanStart, index: scanStart.index - 1 } : this.tokenStart;
    while (this.indent > column) {
      if (this.version === 3) end = this.findBlockEnd(end);
      this.push("blockEnd", "", "", "plain", end);
      this.indent = this.indents.pop() ?? -1;
    }
  }

  /** A block ends before the comments that stand at the indentation of the block around it. */
  private findBlockEnd(end: Mark): Mark {
    let blockEnd = end;
    let stopIndex = end.index;
    for (let index = this.comments.length - 1; index >= 0; index -= 1) {
      const comment = this.comments[index];
      if (!comment || comment.endIndex < stopIndex) break;
      if (comment.start.column === this.indent + 1) blockEnd = comment.start;
      stopIndex = comment.scanIndex;
    }
    return blockEnd;
  }

  private pushIndicator(type: YamlTokenType): void {
    this.push(type);
    this.advance();
  }

  private startOutsideContent(): void {
    this.unrollIndent(-1, this.mark());
    this.removeSimpleKey();
    this.simpleKeyAllowed = false;
  }

  private fetchStreamEnd(): void {
    if (this.column !== 0) {
      this.column = 0;
      this.line += 1;
    }
    this.tokenStart = this.mark();
    this.startOutsideContent();
    this.push("streamEnd");
  }

  private fetchFlowStart(type: YamlTokenType): void {
    this.saveSimpleKey();
    this.simpleKeys.push({ possible: false, required: false, tokenNumber: this.tokensParsed + this.tokens.length - this.tokensHead, mark: this.mark() });
    this.flowLevel += 1;
    if (this.flowLevel > maximumDepth) this.failDepth();
    this.simpleKeyAllowed = true;
    this.pushIndicator(type);
  }

  private fetchFlowEnd(type: YamlTokenType): void {
    this.removeSimpleKey();
    if (this.flowLevel > 0) {
      this.flowLevel -= 1;
      const key = this.simpleKeys.pop();
      if (key) this.simpleKeysByToken.delete(key.tokenNumber);
    }
    this.simpleKeyAllowed = false;
    this.pushIndicator(type);
  }

  private fetchBlockEntry(): void {
    if (this.flowLevel === 0) {
      if (!this.simpleKeyAllowed) this.fail("block sequence entries are not allowed in this context");
      this.rollIndent(this.column, "blockSequenceStart");
    }
    this.removeSimpleKey();
    this.simpleKeyAllowed = true;
    this.pushIndicator("blockEntry");
  }

  private fetchKey(): void {
    if (this.flowLevel === 0) {
      if (!this.simpleKeyAllowed) this.fail("mapping keys are not allowed in this context");
      this.rollIndent(this.column, "blockMappingStart");
    }
    this.removeSimpleKey();
    this.simpleKeyAllowed = this.flowLevel === 0;
    this.pushIndicator("key");
  }

  private fetchValue(): void {
    const key = this.simpleKeys.at(-1);
    if (key && this.isValidSimpleKey(key)) {
      this.insert(key.tokenNumber, "key", key.mark);
      this.rollIndent(key.mark.column, "blockMappingStart", key);
      key.possible = false;
      this.simpleKeysByToken.delete(key.tokenNumber);
      this.simpleKeyAllowed = false;
    } else {
      if (this.flowLevel === 0) {
        if (!this.simpleKeyAllowed) this.fail("mapping values are not allowed in this context");
        this.rollIndent(this.column, "blockMappingStart");
      }
      this.simpleKeyAllowed = this.flowLevel === 0;
    }
    this.pushIndicator("value");
  }

  private fetchContent(scan: () => void): void {
    this.saveSimpleKey();
    this.simpleKeyAllowed = false;
    scan();
  }

  private fetchDirective(): void {
    this.startOutsideContent();
    this.advance();
    const name = this.readText(anchorText);
    if (name === "") this.fail("could not find expected directive name");
    if (!isBlankOrEnd(this.at())) this.fail("found unexpected non-alphabetical character");
    if (name === "YAML") {
      this.skipBlanks();
      const major = this.scanVersionNumber();
      if (this.at() !== ".") this.fail("did not find expected digit or '.' character");
      this.advance();
      this.push("versionDirective", `${major}.${this.scanVersionNumber()}`);
    } else if (name === "TAG") {
      this.skipBlanks();
      const handle = this.scanTagHandle(true);
      if (!isBlank(this.at())) this.fail("did not find expected whitespace");
      this.skipBlanks();
      const prefix = this.scanTagUri("");
      if (!isBlankOrEnd(this.at())) this.fail("did not find expected whitespace or line break");
      this.push("tagDirective", handle, prefix);
    } else this.fail("found unknown directive name");
    this.skipBlanks();
    this.skipComment();
    if (!isBreakOrEnd(this.at())) this.fail("did not find expected comment or line break");
    if (isBreak(this.at())) this.advanceLine();
  }

  private scanVersionNumber(): number {
    let digits = "";
    while (isDigit(this.at())) {
      if (digits.length === 2) this.fail("found extremely long version number");
      digits += this.readCharacter();
    }
    if (digits === "") this.fail("did not find expected version number");
    return Number(digits);
  }

  private scanAnchor(type: "alias" | "anchor"): void {
    this.advance();
    const name = this.readText(anchorText);
    if (name === "" || !isBlankOrEnd(this.at()) && !"?:,]}%@`".includes(this.at())) {
      this.fail("did not find expected alphabetic or numeric character");
    }
    this.push(type, name);
  }

  private scanTag(): void {
    let handle = "";
    let suffix: string;
    if (this.at(1) === "<") {
      this.advance(2);
      suffix = this.scanTagUri("");
      if (this.at() !== ">") this.fail("did not find the expected '>'");
      this.advance();
    } else {
      handle = this.scanTagHandle(false);
      if (handle.length > 1 && handle.endsWith("!")) suffix = this.scanTagUri("");
      else {
        suffix = this.scanTagUri(handle);
        handle = "!";
        if (suffix === "") [handle, suffix] = [suffix, handle];
      }
    }
    if (!isBlankOrEnd(this.at())) this.fail("did not find expected whitespace or line break");
    this.push("tag", handle, suffix);
  }

  private scanTagHandle(directive: boolean): string {
    if (this.at() !== "!") this.fail("did not find expected '!'");
    let handle = this.readCharacter() + this.readText(anchorText);
    if (this.at() === "!") handle += this.readCharacter();
    else if (directive && handle !== "!") this.fail("did not find expected '!'");
    return handle;
  }

  private scanTagUri(head: string): string {
    let uri = head.slice(1);
    let found = head !== "";
    for (;;) {
      if (this.at() === "%") uri += this.scanUriEscapes();
      else if (tagUriCharacter.test(this.at())) uri += this.readCharacter();
      else break;
      found = true;
    }
    if (!found) this.fail("did not find expected tag URI");
    return uri;
  }

  private scanUriEscapes(): string {
    const octets: number[] = [];
    let width = 1;
    while (octets.length < width) {
      const hex = this.source.slice(this.position + 1, this.position + 3);
      if (this.at() !== "%" || !/^[0-9A-Fa-f]{2}$/u.test(hex)) this.fail("did not find URI escaped octet");
      const octet = Number.parseInt(hex, 16);
      if (octets.length === 0) {
        width = octet < 0x80 ? 1 : octet >> 5 === 0b110 ? 2 : octet >> 4 === 0b1110 ? 3 : octet >> 3 === 0b11110 ? 4 : 0;
        if (width === 0) this.fail("found an incorrect leading UTF-8 octet");
      } else if ((octet & 0xc0) !== 0x80) this.fail("found an incorrect trailing UTF-8 octet");
      octets.push(octet);
      this.advance(3);
    }
    return Buffer.from(octets).toString("utf8");
  }

  private scanBlockScalar(literal: boolean): void {
    this.advance();
    let chomping = "";
    let increment = 0;
    const readChomping = (): void => {
      if (this.at() === "+" || this.at() === "-") chomping = this.readCharacter();
    };
    const readIncrement = (): void => {
      if (!isDigit(this.at())) return;
      if (this.at() === "0") this.fail("found an indentation indicator equal to 0");
      increment = Number(this.readCharacter());
    };
    readChomping();
    readIncrement();
    if (chomping === "") readChomping();
    this.skipBlanks();
    if (this.version === 3 && this.at() === "#") this.scanLineComment(this.tokenStart.index);
    this.skipComment();
    if (!isBreakOrEnd(this.at())) this.fail("did not find expected comment or line break");
    if (isBreak(this.at())) this.advanceLine();

    let indent = increment > 0 ? Math.max(this.indent, 0) + increment : 0;
    let breaks: string;
    [indent, breaks] = this.scanBlockScalarBreaks(indent);
    let text = "";
    let leadingBreak = "";
    let leadingBlank = false;
    while (this.column === indent && this.at() !== "\0") {
      const startsWithBlank = isBlank(this.at());
      const folds = !literal && !leadingBlank && !startsWithBlank && leadingBreak.startsWith("\n");
      text += folds ? breaks === "" ? " " : breaks : leadingBreak + breaks;
      leadingBlank = startsWithBlank;
      text += this.readText(lineText);
      leadingBreak = this.readLineBreak();
      [indent, breaks] = this.scanBlockScalarBreaks(indent);
    }
    if (chomping !== "-") text += leadingBreak;
    if (chomping === "+") text += breaks;
    this.push("scalar", text, "", literal ? "literal" : "folded");
  }

  /** Skips indentation and empty lines; finds the indentation of the text when it is not known yet. */
  private scanBlockScalarBreaks(knownIndent: number): [indent: number, breaks: string] {
    let breaks = "";
    let longest = 0;
    for (;;) {
      while ((knownIndent === 0 || this.column < knownIndent) && this.at() === " ") this.advance();
      longest = Math.max(longest, this.column);
      if ((knownIndent === 0 || this.column < knownIndent) && this.at() === "\t") {
        this.fail("found a tab character where an indentation space is expected");
      }
      if (!isBreak(this.at())) break;
      breaks += this.readLineBreak();
    }
    return [knownIndent === 0 ? Math.max(longest, this.indent + 1, 1) : knownIndent, breaks];
  }

  private scanQuotedScalar(quote: string): void {
    this.advance();
    let text = "";
    for (;;) {
      if (this.atDocumentIndicator()) this.fail("found unexpected document indicator");
      if (this.at() === "\0") this.fail("found unexpected end of stream");
      let escapedBreak = false;
      for (;;) {
        text += this.readText(quote === "'" ? singleQuotedText : doubleQuotedText);
        if (this.at() === "'" && quote === "'" && this.at(1) === "'") {
          text += "'";
          this.advance(2);
        } else if (this.at() === "\\" && quote === '"') {
          if (isBreak(this.at(1))) {
            this.advance();
            this.advanceLine();
            escapedBreak = true;
            break;
          }
          text += this.scanEscape();
        } else break;
      }
      if (this.at() === quote) break;
      text += this.scanFoldedSpace(escapedBreak);
    }
    this.advance();
    this.push("scalar", text, "", quote === "'" ? "single" : "double");
  }

  /** Reads the blanks and line breaks between two parts of a quoted scalar and returns what they stand for. */
  private scanFoldedSpace(afterBreak: boolean): string {
    let blanks = "";
    let leadingBreak = "";
    let trailingBreaks = "";
    let sawBreak = afterBreak;
    for (;;) {
      if (isBlank(this.at())) {
        const blank = this.readCharacter();
        if (!sawBreak) blanks += blank;
      } else if (isBreak(this.at())) {
        if (sawBreak) trailingBreaks += this.readLineBreak();
        else {
          leadingBreak = this.readLineBreak();
          sawBreak = true;
        }
      } else break;
    }
    return sawBreak ? joinFoldedLines(leadingBreak, trailingBreaks) : blanks;
  }

  private scanEscape(): string {
    const code = this.at(1);
    const simple = simpleEscapes.get(code);
    if (simple !== undefined) {
      this.advance(2);
      return simple;
    }
    const length = code === "x" ? 2 : code === "u" ? 4 : code === "U" ? 8 : 0;
    if (length === 0) this.fail("found unknown escape character");
    this.advance(2);
    const digits = this.source.slice(this.position, this.position + length);
    if (!/^[0-9A-Fa-f]+$/u.test(digits)) this.fail("did not find expected hexdecimal number");
    const value = Number.parseInt(digits, 16);
    if (value >= 0xd800 && value <= 0xdfff || value > 0x10ffff) this.fail("found invalid Unicode character escape code");
    this.advance(length);
    return String.fromCodePoint(value);
  }

  private scanPlainScalar(): void {
    const indent = this.indent + 1;
    const inFlow = this.flowLevel > 0;
    let text = "";
    let blanks = "";
    let leadingBreak = "";
    let trailingBreaks = "";
    let sawBreak = false;
    for (;;) {
      if (this.atDocumentIndicator() || this.at() === "#") break;
      const part = this.readText(inFlow ? plainFlowText : plainBlockText);
      if (part !== "") {
        text += (sawBreak ? joinFoldedLines(leadingBreak, trailingBreaks) : blanks) + part;
        blanks = "";
        leadingBreak = "";
        trailingBreaks = "";
        sawBreak = false;
      }
      if (!isBlank(this.at()) && !isBreak(this.at())) break;
      for (;;) {
        if (isBlank(this.at())) {
          if (sawBreak && this.column < indent && this.at() === "\t") this.fail("found a tab character that violates indentation");
          const blank = this.readCharacter();
          if (!sawBreak) blanks += blank;
        } else if (isBreak(this.at())) {
          if (sawBreak) trailingBreaks += this.readLineBreak();
          else {
            leadingBreak = this.readLineBreak();
            sawBreak = true;
          }
        } else break;
      }
      if (!inFlow && this.column < indent) break;
    }
    this.push("scalar", text);
    if (sawBreak) this.simpleKeyAllowed = true;
  }

  /** Reads a comment that stands behind a token on the same line. */
  private scanLineComment(tokenIndex: number): void {
    if (this.newlines > 0) return;
    let blanks = 0;
    while (blanks < maximumCommentLookahead && isBlank(this.at(blanks))) blanks += 1;
    if (blanks === maximumCommentLookahead || this.at(blanks) !== "#") return;
    this.advance(blanks);
    const start = this.mark();
    this.comments.push({ tokenIndex, scanIndex: 0, endIndex: 0, start, head: "", line: this.readText(lineText), foot: "" });
  }

  /** In `- # comment` before a nested block, the comment describes that block. */
  private moveEntryComment(): void {
    const comment = this.comments.at(-1);
    if (!comment || comment.line === "" || this.tokens.length < 2 || isBreak(this.at())) return;
    if (this.tokens.at(-1)?.type !== "blockEntry" || this.tokens.at(-2)?.type !== "blockSequenceStart") return;
    comment.head = comment.line;
    comment.line = "";
    if (comment.start.line === this.line - 1) comment.tokenIndex = this.index;
  }

  /**
   * Reads the comment lines between two tokens and decides which of them belong to the token before (a
   * "foot") and which to the token after (a "head"). Empty lines and the indentation tell them apart.
   */
  private scanComments(scanStart: Mark): void {
    let token = this.tokens.at(-1);
    if (token?.type === "flowEntry" && this.tokens.length > 1) token = this.tokens.at(-2);
    let tokenIndex = token?.index ?? 0;
    let scanIndex = scanStart.index;
    let start: Mark = { index: 0, line: 0, column: 0 };
    let nextIndent = Math.max(this.indent, 0);
    let recentEmpty = false;
    let firstEmpty = this.newlines <= 1;
    let { line, column } = this;
    let text = "";

    // A foot starts on the line right below the content.
    let footLine = -1;
    if (scanStart.line > 0) {
      footLine = this.line - this.newlines + 1;
      if (this.newlines === 0 && this.column > 1) footLine += 1;
    }
    const addFoot = (offset: number): void => {
      const endIndex = this.index + offset;
      this.comments.push({ tokenIndex, scanIndex, endIndex, start, head: "", line: "", foot: text });
      scanIndex = endIndex;
      tokenIndex = endIndex;
      text = "";
    };

    let offset = 0;
    for (; offset < maximumCommentLookahead; offset += 1) {
      // The library looks ahead by bytes, so it takes the second byte of a wide line break for content.
      const character = offset > 0 && isWideBreak(this.at(offset - 1)) ? "\u0080" : this.at(offset);
      column += 1;
      if (isBlank(character)) continue;
      const closesFlow = this.flowLevel > 0 && (character === "]" || character === "}");
      if (closesFlow || isBreakOrEnd(character)) {
        if (closesFlow || !recentEmpty) {
          const dedented = start.column - 1 < nextIndent;
          if (closesFlow || firstEmpty && (start.line === footLine && token?.type !== "value" || dedented)) {
            if (text !== "") {
              if (dedented) tokenIndex = start.index;
              addFoot(offset);
            }
          } else if (text !== "" && character !== "\0") text += "\n";
        }
        if (!isBreak(character)) break;
        firstEmpty = false;
        recentEmpty = true;
        column = 0;
        line += 1;
        continue;
      }
      if (text !== "" && column - 1 < nextIndent && column !== start.column) addFoot(offset);
      if (character !== "#") break;

      if (text === "") start = { index: this.index + offset, line, column };
      else text += "\n";
      recentEmpty = false;
      const commentIndex = this.index + offset;
      while (this.index < commentIndex) {
        if (isBreak(this.at())) this.advanceLine();
        else this.advance();
      }
      text += this.readText(lineText);

      // The loop goes on at the end of this comment line.
      offset = 0;
      column = 0;
      line = this.line;
      nextIndent = Math.max(this.indent, 0);
    }
    if (text !== "") {
      this.comments.push({ tokenIndex: start.index, scanIndex, endIndex: this.index + offset - 1, start, head: text, line: "", foot: "" });
    }
  }
}

function joinFoldedLines(leadingBreak: string, trailingBreaks: string): string {
  if (!leadingBreak.startsWith("\n")) return leadingBreak + trailingBreaks;
  return trailingBreaks === "" ? " " : trailingBreaks;
}

/** The library reads 512 bytes at a time and checks all of them, so an error can show up early. */
function isSurrogatePair(text: string, position: number): boolean {
  const code = text.charCodeAt(position);
  if (code < 0xd800 || code > 0xdbff) return false;
  const next = text.charCodeAt(position + 1);
  return next >= 0xdc00 && next <= 0xdfff;
}

function isBlank(character: string): boolean {
  return character === " " || character === "\t";
}

function isBreak(character: string): boolean {
  return character === "\n" || character === "\r" || character === "\u0085" || character === "\u2028" || character === "\u2029";
}

function isWideBreak(character: string): boolean {
  return isBreak(character) && character > "\r";
}

function isBreakOrEnd(character: string): boolean {
  return character === "\0" || isBreak(character);
}

function isBlankOrEnd(character: string): boolean {
  return isBlank(character) || isBreakOrEnd(character);
}

function isDigit(character: string): boolean {
  return character >= "0" && character <= "9";
}

const simpleEscapes: ReadonlyMap<string, string> = new Map([
  ["0", "\0"], ["a", "\u0007"], ["b", "\b"], ["t", "\t"], ["\t", "\t"], ["n", "\n"], ["v", "\v"], ["f", "\f"], ["r", "\r"],
  ["e", "\u001b"], [" ", " "], ['"', '"'], ["'", "'"], ["\\", "\\"], ["N", "\u0085"], ["_", "\u00a0"], ["L", "\u2028"], ["P", "\u2029"],
]);

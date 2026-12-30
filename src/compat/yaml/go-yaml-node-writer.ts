import { analyzeScalar, LINE_BREAK, MAX_SIMPLE_KEY_BYTES, YamlEmitter, type NodePlace } from "./go-yaml-emitter.js";
import { coreTagPrefix, noComments, type YamlDocument, type YamlNode, type YamlNodeComments } from "./go-yaml-parser.js";

/**
 * Writes documents to one stream like the encoder of go.yaml.in/yaml/v3, set up as Kustomize does: an
 * indent of two, and lists at the indentation of their key. Comments, quotes and number formats stay.
 */
export function writeYamlDocuments(documents: Iterable<YamlDocument>): string {
  const writer = new YamlNodeWriter();
  for (const document of documents) writer.writeDocument(document);
  return writer.toString();
}

/** The comments that wait to be written. A comment below an entry is the "tail" of the next one. */
interface PendingComments extends YamlNodeComments {
  readonly tail: string;
}

class YamlNodeWriter extends YamlEmitter {
  private isFirst = true;
  private flowLevel = 0;
  private head = "";
  private line = "";
  private foot = "";
  private tail = "";
  /** The comment behind a key, which goes behind its value. */
  private keyLine = "";

  constructor() {
    super({ width: Number.POSITIVE_INFINITY, version: 3 });
  }

  override toString(): string {
    return this.output;
  }

  writeDocument({ root, comments }: YamlDocument): void {
    this.expect({ head: comments.head });
    if (!this.isFirst) {
      this.writeIndent(0);
      this.writeIndicator("---", true, false, false);
      this.writeIndent(0);
    }
    this.isFirst = false;
    if (this.head !== "") {
      this.writeHead(0);
      this.writeLineBreak();
    }
    this.expectNode(root);
    this.writeHead(0);
    this.writeNode(root, -1, "root", () => this.writeEndComments(0));
    this.expect({ foot: comments.foot });
    this.footIndent = 0;
    this.writeFoot(0);
    this.footIndent = -1;
    this.writeIndent(0);
  }

  private expect({ head = "", line = "", foot = "", tail = "" }: Partial<PendingComments>): void {
    if (head !== "") this.head = head;
    if (line !== "") this.line = line;
    if (foot !== "") this.foot = foot;
    if (tail !== "") this.tail = tail;
  }

  private expectNode(node: YamlNode, tail = ""): void {
    const { head, line, foot } = node.comments ?? noComments;
    if (node.kind === "scalar") this.expect({ head, line, foot, tail });
    else if (node.kind === "alias") this.expect({ head, line, foot });
    // What is behind and below a collection comes after its last item.
    else this.expect({ head, ...(node.kind === "mapping" ? { tail } : {}) });
  }

  /** Writes a node. The comments go after a scalar, or after the start of a collection. */
  private writeNode(node: YamlNode, indent: number, place: NodePlace, writeComments: () => void): void {
    if (node.kind === "alias") this.writeName("*", node.value);
    else {
      if (node.anchor !== undefined) this.writeName("&", node.anchor);
      this.writeTag(node);
      if (node.kind === "scalar") this.writeScalar(node, this.nextIndent(indent, place, true), place === "key");
    }
    writeComments();
    if (node.kind !== "mapping" && node.kind !== "sequence") return;

    const isFlow = this.flowLevel > 0 || node.style === "flow" || node.children.length === 0;
    if (node.kind === "sequence") {
      if (isFlow) this.writeFlowSequence(node, indent, place);
      else this.writeBlockSequence(node, indent, place);
    } else if (isFlow) this.writeFlowMapping(node, indent, place);
    else this.writeBlockMapping(node, this.nextIndent(indent, place));
  }

  private writeBlockSequence(node: YamlNode, indent: number, place: NodePlace): void {
    const isCompact = indent >= 0 && place !== "item" && place !== "root" && (this.column === 0 || !this.indention);
    const itemIndent = isCompact ? indent : this.nextIndent(indent, place);
    for (const item of node.children) {
      this.expectNode(item);
      this.writeHead(itemIndent);
      this.writeIndent(itemIndent);
      this.writeIndicator("-", true, false, true);
      this.writeNode(item, itemIndent, "item", () => this.writeEndComments(itemIndent));
    }
    this.expectEnd(node);
  }

  private writeBlockMapping(node: YamlNode, indent: number): void {
    let tail = "";
    for (const [keyWithFoot, value] of entries(node)) {
      const key = withoutFoot(keyWithFoot);
      this.expectNode(key, tail);
      tail = keyWithFoot.comments?.foot ?? "";
      this.writeHead(indent);
      this.writeIndent(indent);
      if (this.line !== "") {
        this.keyLine = this.line;
        this.line = "";
      }
      const isSimple = isSimpleKey(key);
      if (!isSimple) this.writeIndicator("?", true, false, true);
      this.writeNode(key, indent, isSimple ? "key" : "explicit-value", () => {});

      this.expectNode(value);
      if (!isSimple) this.writeIndent(indent);
      this.writeIndicator(":", !isSimple, false, !isSimple);
      this.placeKeyComment(value, indent);
      this.writeNode(value, indent, isSimple ? "value" : "explicit-value", () => this.writeEndComments(indent));
    }
    this.expectEnd(node, tail);
    this.writeHead(indent);
  }

  /** Puts the comment behind a key after its scalar value, or directly behind the ":" of a block. */
  private placeKeyComment(value: YamlNode, indent: number): void {
    if (this.keyLine === "") return;
    if (value.kind === "scalar") {
      if (this.line !== "") return;
      this.line = this.keyLine;
      this.keyLine = "";
    } else if (value.kind !== "alias" && value.style !== "flow") {
      [this.line, this.keyLine] = [this.keyLine, this.line];
      this.writeLineComment(indent);
      [this.line, this.keyLine] = [this.keyLine, this.line];
    }
  }

  private writeFlowSequence(node: YamlNode, indent: number, place: NodePlace): void {
    this.writeIndicator("[", true, true, false);
    const itemIndent = this.nextIndent(indent, place, true);
    this.flowLevel += 1;
    let needsComma = false;
    for (const item of node.children) {
      this.expectNode(item);
      needsComma = this.writeFlowItemStart(needsComma, itemIndent);
      this.writeNode(item, itemIndent, "explicit-value", () => this.writeFlowComments(needsComma, itemIndent));
    }
    this.expectEnd(node);
    this.flowLevel -= 1;
    if (this.column === 0) this.writeIndent(Math.max(indent, 0));
    this.writeIndicator("]", false, false, false);
    this.writeEndComments(Math.max(indent, 0));
  }

  private writeFlowMapping(node: YamlNode, indent: number, place: NodePlace): void {
    this.writeIndicator("{", true, true, false);
    const keyIndent = this.nextIndent(indent, place, true);
    this.flowLevel += 1;
    let needsComma = false;
    let tail = "";
    for (const [keyWithFoot, value] of entries(node)) {
      const key = withoutFoot(keyWithFoot);
      this.expectNode(key, tail);
      tail = keyWithFoot.comments?.foot ?? "";
      this.writeFlowItemStart(needsComma, keyIndent);
      const isSimple = isSimpleKey(key);
      if (!isSimple) this.writeIndicator("?", true, false, false);
      this.writeNode(key, keyIndent, isSimple ? "key" : "explicit-value", () => {});

      this.expectNode(value);
      this.writeIndicator(":", !isSimple, false, false);
      needsComma = !this.hasEndComments();
      this.writeNode(value, keyIndent, "explicit-value", () => this.writeFlowComments(needsComma, keyIndent));
    }
    this.expectEnd(node, tail);
    if (needsComma && (this.head !== "" || this.foot !== "" || this.tail !== "")) this.writeIndicator(",", false, false, false);
    this.writeHead(keyIndent);
    this.flowLevel -= 1;
    this.writeIndicator("}", false, false, false);
    this.writeEndComments(Math.max(indent, 0));
  }

  /** Returns whether the item after this one needs a comma, which is already there before a comment. */
  private writeFlowItemStart(needsComma: boolean, indent: number): boolean {
    if (needsComma) this.writeIndicator(",", false, false, false);
    this.writeHead(indent);
    if (this.column === 0) this.writeIndent(indent);
    return !this.hasEndComments();
  }

  private writeFlowComments(needsComma: boolean, indent: number): void {
    if (!needsComma) this.writeIndicator(",", false, false, false);
    this.writeEndComments(indent);
  }

  private hasEndComments(): boolean {
    return this.line !== "" || this.foot !== "" || this.tail !== "";
  }

  private expectEnd(node: YamlNode, tail = ""): void {
    const { line, foot } = node.comments ?? noComments;
    this.expect({ line, foot, tail });
  }

  private writeName(indicator: string, name: string): void {
    this.writeIndicator(indicator, true, false, false);
    this.write(name);
  }

  private writeTag(node: YamlNode): void {
    const tag = getWrittenTag(node);
    if (tag === "") return;
    const [handle, suffix] = splitTag(tag);
    if (handle === "") this.writeIndicator("!<", true, false, false);
    else {
      if (!this.whitespace) this.write(" ");
      this.write(handle);
    }
    this.write(suffix.replace(/[^\w\-;/?:@&=+$,.~*'()[\]]/gu, escapeOctets));
    this.whitespace = false;
    this.indention = false;
    if (handle === "") this.writeIndicator(">", false, false, false);
  }

  private writeScalar(node: YamlNode, indent: number, isKey: boolean): void {
    const { value } = node;
    switch (this.selectNodeStyle(node, isKey)) {
      case "plain":
        // Nothing at all is null.
        if (value === "") this.indention = false;
        else this.writePlain(value, indent, !isKey);
        return;
      case "single": return this.writeSingleQuoted(value, indent, !isKey);
      case "double": return this.writeDoubleQuoted(value, indent, !isKey);
      case "literal": return this.writeLiteral(value, indent);
      case "folded": return this.writeFoldedBlock(value, indent);
    }
  }

  private selectNodeStyle({ value, style }: YamlNode, isKey: boolean): "plain" | "single" | "double" | "literal" | "folded" {
    const { multiline, plainAllowed, singleAllowed, literalAllowed } = analyzeScalar(value, 3);
    if (isKey && multiline) return "double";
    let selected = style === "flow" || style === "plain" && value.includes("\n") ? "literal" : style;
    if (selected === "plain") {
      const isAllowed = value === "" ? this.flowLevel === 0 && !isKey : plainAllowed && (this.flowLevel === 0 || !hasFlowIndicator(value));
      if (!isAllowed) selected = "single";
    }
    if (selected === "single" && !singleAllowed) return "double";
    if ((selected === "literal" || selected === "folded") && (!literalAllowed || this.flowLevel > 0 || isKey)) return "double";
    return selected;
  }

  private writeFoldedBlock(value: string, indent: number): void {
    this.writeBlockScalarHeader(">", value, indent);
    // The library looks at the start of the text here, not at the current position.
    const startsWithText = !/^[\n\r\u0085\u2028\u2029]*(?:[ \t\0]|$)/u.test(value);
    let afterBreak = true;
    let isIndented = true;
    for (const part of value.split(/([\n\r\u0085\u2028\u2029])/u)) {
      if (part === "") continue;
      if (LINE_BREAK.test(part)) {
        if (!afterBreak && !isIndented && part === "\n" && startsWithText) this.writeLineBreak();
        this.writeLineBreak(part);
        afterBreak = true;
      } else {
        if (afterBreak) {
          this.writeIndent(indent);
          isIndented = part.startsWith(" ") || part.startsWith("\t");
        }
        this.write(part);
        this.indention = false;
        afterBreak = false;
      }
    }
  }

  protected override endBlockScalarHeader(indent: number): void {
    if (this.line === "") this.writeLineBreak();
    else this.writeLineComment(indent);
  }

  private writeHead(indent: number): void {
    if (this.tail !== "") {
      this.writeIndent(indent);
      this.writeComment(this.tail, indent);
      this.tail = "";
      this.footIndent = indent;
    }
    if (this.head !== "") {
      this.writeIndent(indent);
      this.writeComment(this.head, indent);
      this.head = "";
    }
  }

  private writeEndComments(indent: number): void {
    this.writeLineComment(indent);
    this.writeFoot(indent);
  }

  private writeLineComment(indent: number): void {
    if (this.line === "") return;
    if (!this.whitespace) this.write(" ");
    this.writeComment(this.line, indent);
    this.line = "";
  }

  private writeFoot(indent: number): void {
    if (this.foot === "") return;
    this.writeIndent(indent);
    this.writeComment(this.foot, indent);
    this.foot = "";
    this.footIndent = indent;
  }

  private writeComment(comment: string, indent: number): void {
    let afterBreak = false;
    let hasPound = false;
    for (const part of comment.split(/([\n\r\u0085\u2028\u2029])/u)) {
      if (part === "") continue;
      if (LINE_BREAK.test(part)) {
        this.writeLineBreak(part);
        afterBreak = true;
        hasPound = false;
      } else {
        if (afterBreak) this.writeIndent(indent);
        if (!hasPound && !part.startsWith("#")) this.write("# ");
        hasPound = true;
        this.write(part);
        this.indention = false;
        afterBreak = false;
      }
    }
    if (!afterBreak) this.writeLineBreak();
    this.whitespace = true;
  }
}

function* entries(node: YamlNode): Generator<readonly [key: YamlNode, value: YamlNode]> {
  for (let index = 0; index + 1 < node.children.length; index += 2) {
    const key = node.children[index];
    const value = node.children[index + 1];
    if (key && value) yield [key, value];
  }
}

function withoutFoot(key: YamlNode): YamlNode {
  return key.comments?.foot ? { ...key, comments: { ...key.comments, foot: "" } } : key;
}

/** Whether a key fits before a ":", without a "?" in front of it. */
function isSimpleKey(key: YamlNode): boolean {
  if (key.kind === "alias") return key.value.length <= MAX_SIMPLE_KEY_BYTES;
  if (key.kind === "scalar" ? LINE_BREAK.test(key.value) : key.children.length > 0) return false;
  const tag = splitTag(getWrittenTag(key)).join("");
  return Buffer.byteLength(`${key.anchor ?? ""}${tag}${key.value}`) <= MAX_SIMPLE_KEY_BYTES;
}

function getWrittenTag({ kind, tag, value, style }: YamlNode): string {
  if (tag.startsWith("!!")) return coreTagPrefix + tag.slice(2);
  if (tag !== "" && tag !== "!") return tag;
  // The library does not see that a merge key needs no tag.
  return kind === "scalar" && style === "plain" && value === "<<" ? `${coreTagPrefix}merge` : "";
}

function splitTag(tag: string): readonly [handle: string, suffix: string] {
  if (tag === "") return ["", ""];
  if (tag.startsWith("!")) return ["!", tag.slice(1)];
  return tag.startsWith(coreTagPrefix) ? ["!!", tag.slice(coreTagPrefix.length)] : ["", tag];
}

function escapeOctets(character: string): string {
  return Array.from(Buffer.from(character), (octet) => `%${octet.toString(16).toUpperCase().padStart(2, "0")}`).join("");
}

function hasFlowIndicator(value: string): boolean {
  return /^(?:---|\.\.\.|[?:]|-(?:[ \t]|$))|[,?[\]{}:]/u.test(value);
}

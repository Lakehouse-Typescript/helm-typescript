import { GoYamlError, YamlScanner, type YamlScalarStyle, type YamlToken, type YamlTokenType } from "./go-yaml-scanner.js";

/* Turns YAML tokens into a tree of nodes, like the parsers of go.yaml.in/yaml/v2 and v3. */

export interface YamlNode {
  readonly kind: "scalar" | "sequence" | "mapping" | "alias";
  readonly line: number;
  /** The tag in the text, written out in full, or nothing. */
  readonly tag: string;
  /** Scalar text, or the name of an alias. */
  readonly value: string;
  /** True for a scalar whose text decides its type. */
  readonly implicit: boolean;
  /** How the node is written. A collection is "plain", or "flow" when it is in brackets. */
  readonly style: YamlScalarStyle | "flow";
  /** The items of a sequence, or the keys and values of a mapping in turn. */
  readonly children: YamlNode[];
  readonly target?: YamlNode;
  readonly anchor?: string;
  comments?: YamlNodeComments;
}

/** The comments above, behind and below a node. */
export interface YamlNodeComments {
  readonly head: string;
  readonly line: string;
  readonly foot: string;
}

export interface YamlDocument {
  readonly root: YamlNode;
  readonly comments: YamlNodeComments;
}

export const noComments: YamlNodeComments = { head: "", line: "", foot: "" };

type State =
  | "documentEnd" | "blockNode" | "blockNodeOrIndentlessSequence" | "flowNode"
  | "blockSequence" | "indentlessSequence" | "blockMappingKey" | "blockMappingValue"
  | "flowSequenceFirst" | "flowSequence" | "flowPairKey" | "flowPairValue" | "flowPairEnd"
  | "flowMappingFirst" | "flowMapping" | "flowMappingValue" | "flowMappingEmptyValue";

export const coreTagPrefix = "tag:yaml.org,2002:";

/** Reads the first document of a text by the rules of go.yaml.in/yaml/v2. */
export function parseYaml(source: string): YamlNode | undefined {
  return new YamlParser(source, 2).parse()?.root;
}

/** Reads the first document of a text, with its comments, by the rules of go.yaml.in/yaml/v3. */
export function parseCommentedYaml(source: string): YamlDocument | undefined {
  return new YamlParser(source, 3).parse();
}

/** Builds the node tree of the first document, following the state machine of libyaml. */
class YamlParser {
  private readonly scanner: YamlScanner;
  private readonly states: State[] = [];
  private state: State = "blockNode";
  private readonly tagPrefixes = new Map<string, string>();
  private readonly anchors = new Map<string, YamlNode>();
  private readonly open: YamlNode[] = [];
  /** The lines where these collections open; a tag or an anchor may stand on an earlier line. */
  private readonly openLines: number[] = [];
  private root: YamlNode | undefined;
  /** Comments that no node has taken yet. */
  private head = "";
  private lineComment = "";
  private foot = "";
  /** A comment above "- " that belongs to the whole nested block. */
  private stem = "";
  private commentsRead = 0;
  /** The document starts with "---" or a directive. */
  private explicit = false;

  constructor(source: string, private readonly version: 2 | 3) {
    this.scanner = new YamlScanner(source, version);
    this.scanner.skip();
  }

  parse(): YamlDocument | undefined {
    if (!this.startDocument()) return undefined;
    const documentHead = this.splitDocumentHead();
    while (this.root === undefined || this.open.length > 0) this.step();
    // The library looks at what follows the document, so an error there counts too.
    this.peek();
    const { head, foot } = this.takeComments();
    return { root: this.root, comments: { head: documentHead, line: "", foot: foot === "" ? head : foot } };
  }

  /** Looks at the next token and picks up the comments that belong to it or to tokens before it. */
  private peek(): YamlToken {
    const token = this.scanner.peek();
    if (this.version === 2) return token;
    for (;;) {
      const comment = this.scanner.comments[this.commentsRead];
      // The end of a block has no comment above it, so that one waits for the next token.
      if (!comment || token.index < comment.tokenIndex || comment.head !== "" && token.type === "blockEnd") return token;
      this.head = joinComments(this.head, comment.head);
      this.foot = joinComments(this.foot, comment.foot);
      this.lineComment = joinComments(this.lineComment, comment.line);
      // The scanner still looks at this comment, but its text is used up.
      comment.head = "";
      comment.line = "";
      comment.foot = "";
      this.commentsRead += 1;
    }
  }

  private takeComments(): YamlNodeComments {
    if (this.version === 2) return noComments;
    const comments = this.head === "" && this.lineComment === "" && this.foot === ""
      ? noComments
      : { head: this.head, line: this.lineComment, foot: this.foot };
    this.head = "";
    this.lineComment = "";
    this.foot = "";
    this.stem = "";
    return comments;
  }

  private takeStem(): YamlNodeComments {
    if (this.stem === "") return noComments;
    const comments = { head: this.stem, line: "", foot: "" };
    this.stem = "";
    return comments;
  }

  /** The first comment belongs to the document, not to its first node, up to the last empty line. */
  private splitDocumentHead(): string {
    if (this.explicit) return "";
    const comment = this.head;
    const end = comment.endsWith("\n") ? comment.length - 1 : comment.lastIndexOf("\n\n");
    if (end <= 0) return "";
    this.head = comment.slice(comment.endsWith("\n") ? end + 1 : end + 2);
    return comment.slice(0, end);
  }

  /** Passes "- " and keeps the comments above it apart when a nested block follows. */
  private nextAfterEntry(): YamlToken {
    const stem = this.head;
    const token = this.next();
    if (stem !== "" && (token.type === "blockSequenceStart" || token.type === "blockMappingStart")) {
      this.stem = stem;
      this.head = this.head.slice(stem.length + 1);
    }
    return token;
  }

  private startDocument(): boolean {
    let token = this.peek();
    if (token.type === "streamEnd") return false;
    this.explicit = token.type === "versionDirective" || token.type === "tagDirective" || token.type === "documentStart";
    let sawVersion = false;
    while (token.type === "versionDirective" || token.type === "tagDirective") {
      if (token.type === "versionDirective") {
        if (sawVersion) throw new GoYamlError("found duplicate %YAML directive", token.line);
        if (token.value !== "1.1") throw new GoYamlError("found incompatible YAML document", token.line);
        sawVersion = true;
      } else {
        if (this.tagPrefixes.has(token.value)) throw new GoYamlError("found duplicate %TAG directive", token.line);
        this.tagPrefixes.set(token.value, token.suffix);
      }
      token = this.next();
    }
    if (!this.tagPrefixes.has("!")) this.tagPrefixes.set("!", "!");
    if (!this.tagPrefixes.has("!!")) this.tagPrefixes.set("!!", coreTagPrefix);
    this.states.push("documentEnd");
    if (!this.explicit) return true;
    if (token.type !== "documentStart") throw new GoYamlError("did not find expected <document start>", token.line);
    token = this.next();
    if (["versionDirective", "tagDirective", "documentStart", "documentEnd", "streamEnd"].includes(token.type)) {
      this.popState();
      this.addEmptyScalar(token);
    }
    return true;
  }

  private next(): YamlToken {
    this.scanner.skip();
    return this.peek();
  }

  private popState(): void {
    this.state = this.states.pop() ?? "documentEnd";
  }

  private add(node: YamlNode): void {
    const parent = this.open.at(-1);
    if (parent) parent.children.push(node);
    else this.root = node;
  }

  private addNode(node: YamlNode, comments: YamlNodeComments): void {
    if (node.anchor !== undefined) this.anchors.set(node.anchor, node);
    if (comments !== noComments) node.comments = comments;
    this.add(node);
  }

  private addEmptyScalar(token: YamlToken): void {
    this.add({ kind: "scalar", line: token.line, tag: "", value: "", implicit: true, style: "plain", children: [] });
  }

  private openCollection(kind: "sequence" | "mapping", style: "plain" | "flow", start: YamlToken, tag: string, anchor: string | undefined, comments: YamlNodeComments, line = start.line): void {
    const node: YamlNode = { kind, line: start.line, tag, value: "", implicit: tag === "", style, children: [], ...(anchor === undefined ? {} : { anchor }) };
    this.addNode(node, comments);
    this.open.push(node);
    this.openLines.push(line);
  }

  private closeCollection(comments: YamlNodeComments): void {
    this.endNode(comments);
    this.popState();
  }

  private endNode(comments: YamlNodeComments): void {
    const node = this.open.pop();
    this.openLines.pop();
    if (node && this.version === 3) attachEndComments(node, comments);
  }

  private step(): void {
    switch (this.state) {
      case "blockNode": return this.parseNode(true, false);
      case "blockNodeOrIndentlessSequence": return this.parseNode(true, true);
      case "flowNode": return this.parseNode(false, false);
      case "blockSequence": return this.parseBlockSequenceEntry();
      case "indentlessSequence": return this.parseIndentlessSequenceEntry();
      case "blockMappingKey": return this.parseBlockMappingKey();
      case "blockMappingValue": return this.parseBlockMappingValue();
      case "flowSequenceFirst": return this.parseFlowSequenceEntry(true);
      case "flowSequence": return this.parseFlowSequenceEntry(false);
      case "flowPairKey": return this.parseFlowPairKey();
      case "flowPairValue": return this.parseFlowPairValue();
      case "flowPairEnd":
        this.peek();
        this.endNode(noComments);
        this.state = "flowSequence";
        return;
      case "flowMappingFirst": return this.parseFlowMappingKey(true);
      case "flowMapping": return this.parseFlowMappingKey(false);
      case "flowMappingValue": return this.parseFlowMappingValue();
      case "flowMappingEmptyValue":
        this.state = "flowMapping";
        return this.addEmptyScalar(this.peek());
      case "documentEnd": throw new GoYamlError("attempted to go past the end of stream; corrupted value?");
    }
  }

  /** Parses the node that follows, and continues with `state` after it. */
  private parseNodeThen(state: State, block: boolean, indentless: boolean): void {
    this.states.push(state);
    this.parseNode(block, indentless);
  }

  private parseNode(block: boolean, indentless: boolean): void {
    let token = this.peek();
    if (token.type === "alias") {
      const target = this.anchors.get(token.value);
      if (!target) throw new GoYamlError(`unknown anchor '${token.value}' referenced`);
      this.addNode({ kind: "alias", line: token.line, tag: "", value: token.value, implicit: false, style: "plain", children: [], target }, this.takeComments());
      this.popState();
      return this.scanner.skip();
    }

    const start = token;
    let anchor: string | undefined;
    let tagToken: YamlToken | undefined;
    for (let count = 0; count < 2; count += 1) {
      if (token.type === "anchor" && anchor === undefined) anchor = token.value;
      else if (token.type === "tag" && tagToken === undefined) tagToken = token;
      else break;
      token = this.next();
    }
    let tag = "";
    if (tagToken) {
      tag = tagToken.value === "" ? tagToken.suffix : (this.tagPrefixes.get(tagToken.value) ?? "") + tagToken.suffix;
      if (tagToken.value !== "" && (tag === "" || !this.tagPrefixes.has(tagToken.value))) {
        this.fail("found undefined tag handle", tagToken, start.line);
      }
    }

    if (indentless && token.type === "blockEntry") {
      this.state = "indentlessSequence";
      return this.openCollection("sequence", "plain", start, tag, anchor, noComments);
    }
    const scalar = { kind: "scalar", line: start.line, tag, children: [], ...(anchor === undefined ? {} : { anchor }) } as const;
    if (token.type === "scalar") {
      const implicit = tag === "" ? token.style === "plain" : tag === "!";
      this.addNode({ ...scalar, value: token.value, implicit, style: token.style, children: [] }, this.takeComments());
      this.popState();
      return this.scanner.skip();
    }
    const collection = collectionStates.get(token.type);
    if (collection && (block || collection.flow)) {
      this.state = collection.state;
      this.openCollection(collection.kind, collection.flow ? "flow" : "plain", start, tag, anchor, collection.flow ? this.takeComments() : this.takeStem(), token.line);
      return this.scanner.skip();
    }
    if (anchor !== undefined || tag !== "") {
      this.popState();
      return this.addNode({ ...scalar, value: "", implicit: tag === "", style: "plain", children: [] }, noComments);
    }
    this.fail("did not find expected node content", token, start.line);
  }

  /** Version 2 reports the token that is wrong, and version 3 where the node around it starts. */
  private fail(problem: string, token: YamlToken, startLine = 0): never {
    throw new GoYamlError(problem, this.version === 3 && startLine !== 0 ? startLine : token.line);
  }

  private parseBlockSequenceEntry(): void {
    const token = this.peek();
    if (token.type === "blockEntry") {
      const content = this.nextAfterEntry();
      if (content.type !== "blockEntry" && content.type !== "blockEnd") return this.parseNodeThen("blockSequence", true, false);
      return this.addEmptyScalar(token);
    }
    if (token.type !== "blockEnd") this.fail("did not find expected '-' indicator", token, this.openLines.at(-1));
    this.closeCollection(noComments);
    this.scanner.skip();
  }

  private parseIndentlessSequenceEntry(): void {
    const token = this.peek();
    if (token.type !== "blockEntry") return this.closeCollection(noComments);
    if (!["blockEntry", "key", "value", "blockEnd"].includes(this.nextAfterEntry().type)) return this.parseNodeThen("indentlessSequence", true, false);
    this.addEmptyScalar(token);
  }

  private parseBlockMappingKey(): void {
    const token = this.peek();
    if (token.type === "key") {
      if (!["key", "value", "blockEnd"].includes(this.next().type)) return this.parseNodeThen("blockMappingValue", true, true);
      this.state = "blockMappingValue";
      return this.addEmptyScalar(token);
    }
    if (token.type !== "blockEnd") this.fail("did not find expected key", token, this.openLines.at(-1));
    this.closeCollection(this.takeComments());
    this.scanner.skip();
  }

  private parseBlockMappingValue(): void {
    const token = this.peek();
    if (token.type === "value" && !["key", "value", "blockEnd"].includes(this.next().type)) {
      return this.parseNodeThen("blockMappingKey", true, true);
    }
    this.state = "blockMappingKey";
    this.addEmptyScalar(token);
  }

  private parseFlowSequenceEntry(first: boolean): void {
    let token = this.peek();
    if (token.type !== "flowSequenceEnd" && !first) {
      if (token.type !== "flowEntry") this.fail("did not find expected ',' or ']'", token, this.openLines.at(-1));
      token = this.next();
    }
    if (token.type === "key") {
      this.state = "flowPairKey";
      this.openCollection("mapping", "flow", token, "", undefined, noComments);
      return this.scanner.skip();
    }
    if (token.type !== "flowSequenceEnd") return this.parseNodeThen("flowSequence", false, false);
    this.closeCollection(this.takeComments());
    this.scanner.skip();
  }

  private parseFlowPairKey(): void {
    const token = this.peek();
    if (!["value", "flowEntry", "flowSequenceEnd"].includes(token.type)) return this.parseNodeThen("flowPairValue", false, false);
    // The library drops this token, so `[? : value]` is an error there as well.
    this.scanner.skip();
    this.state = "flowPairValue";
    this.addEmptyScalar(token);
  }

  private parseFlowPairValue(): void {
    const token = this.peek();
    if (token.type === "value" && !["flowEntry", "flowSequenceEnd"].includes(this.next().type)) {
      return this.parseNodeThen("flowPairEnd", false, false);
    }
    this.state = "flowPairEnd";
    this.addEmptyScalar(token);
  }

  private parseFlowMappingKey(first: boolean): void {
    let token = this.peek();
    if (token.type !== "flowMappingEnd" && !first) {
      if (token.type !== "flowEntry") this.fail("did not find expected ',' or '}'", token, this.openLines.at(-1));
      token = this.next();
    }
    if (token.type === "key") {
      token = this.next();
      if (!["value", "flowEntry", "flowMappingEnd"].includes(token.type)) return this.parseNodeThen("flowMappingValue", false, false);
      this.state = "flowMappingValue";
      return this.addEmptyScalar(token);
    }
    if (token.type !== "flowMappingEnd") return this.parseNodeThen("flowMappingEmptyValue", false, false);
    this.closeCollection(this.takeComments());
    this.scanner.skip();
  }

  private parseFlowMappingValue(): void {
    let token = this.peek();
    if (token.type === "value") {
      token = this.next();
      if (token.type !== "flowEntry" && token.type !== "flowMappingEnd") return this.parseNodeThen("flowMapping", false, false);
    }
    this.state = "flowMapping";
    this.addEmptyScalar(token);
  }
}

const collectionStates: ReadonlyMap<YamlTokenType, { readonly kind: "sequence" | "mapping"; readonly state: State; readonly flow: boolean }> = new Map([
  ["flowSequenceStart", { kind: "sequence", state: "flowSequenceFirst", flow: true }],
  ["flowMappingStart", { kind: "mapping", state: "flowMappingFirst", flow: true }],
  ["blockSequenceStart", { kind: "sequence", state: "blockSequence", flow: false }],
  ["blockMappingStart", { kind: "mapping", state: "blockMappingKey", flow: false }],
]);

function joinComments(first: string, second: string): string {
  return first === "" || second === "" ? first + second : `${first}\n${second}`;
}

function setFoot(node: YamlNode, foot: string): void {
  node.comments = { ...node.comments ?? noComments, foot };
}

/** Gives a collection the comments behind and below it, and moves those below an entry to its key. */
function attachEndComments(node: YamlNode, { line, foot }: YamlNodeComments): void {
  const { children } = node;
  if (node.kind === "mapping") {
    for (let index = 0; index < children.length; index += 2) {
      const key = children[index];
      const value = children[index + 1];
      const keyBefore = children[index - 2];
      if (!key) break;
      // Below the entry before, seen only when this key had been read.
      if (node.style !== "flow" && keyBefore && key.comments && key.comments.foot !== "") {
        setFoot(keyBefore, key.comments.foot);
        setFoot(key, "");
      }
      if ((key.comments?.foot ?? "") === "" && value?.comments && value.comments.foot !== "") {
        setFoot(key, value.comments.foot);
        setFoot(value, "");
      }
    }
  }
  const lastKey = node.kind === "mapping" && node.style !== "flow" ? children.at(-2) : undefined;
  if (lastKey && foot !== "") setFoot(lastKey, foot);
  if (line !== "" || foot !== "" || node.comments) {
    node.comments = { head: node.comments?.head ?? "", line, foot: lastKey ? "" : foot };
  }
}

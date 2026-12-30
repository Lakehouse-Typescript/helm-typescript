import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import { joinProblems } from "./kubernetes-config.js";
import { kubernetesNameErrors } from "./kubernetes-names.js";
import { compareUtf8 } from "../string-order.js";

/* Label selectors such as "app=web,tier in (a, b),!old", with the rules and messages of Kubernetes. */

export type LabelMatcher = (labels: Readonly<Record<string, string>>) => boolean;

type TokenType = "end" | "identifier" | "error" | ")" | "," | "!" | "==" | "=" | ">" | "in" | "<" | "!=" | "notin" | "(";

interface Token {
  readonly type: TokenType;
  readonly text: string;
}

const symbols: ReadonlySet<string> = new Set([")", ",", "!", "==", "=", ">", "<", "!=", "("]);
const operators: ReadonlySet<TokenType> = new Set(["in", "notin", "=", "==", "!=", ">", "<"]);

/** Turns a selector into a function that says whether a set of labels fits. */
export function parseLabelSelector(selector: string): LabelMatcher {
  const parser = new SelectorParser(tokenize(selector));
  const requirements = parser.parse();
  return (labels) => requirements.every((matches) => matches(labels));
}

function tokenize(selector: string): Token[] {
  const tokens: Token[] = [];
  for (const [text] of selector.matchAll(/[=!(),><]+|[^=!(),>< \t\r\n]+/gu)) {
    if (!/^[=!(),><]/u.test(text)) {
      tokens.push({ type: text === "in" || text === "notin" ? text : "identifier", text });
      continue;
    }
    for (let start = 0; start < text.length;) {
      const symbol = [text.slice(start, start + 2), text.slice(start, start + 1)].find((candidate) => symbols.has(candidate)) ?? "";
      tokens.push({ type: symbol as TokenType, text: symbol });
      start += symbol.length;
    }
  }
  return [...tokens, { type: "end", text: "" }];
}

class SelectorParser {
  private position = 0;

  constructor(private readonly tokens: readonly Token[]) {}

  parse(): LabelMatcher[] {
    const requirements: LabelMatcher[] = [];
    if (this.peek().type === "end") return requirements;
    while (true) {
      const first = this.peek();
      if (first.type !== "identifier" && first.type !== "!") throw new Error(`found '${first.text}', expected: !, identifier, or 'end of string'`);
      try {
        requirements.push(this.readRequirement());
      } catch (error) {
        throw new Error(`unable to parse requirement: ${errorMessage(error)}`, { cause: error });
      }
      const separator = this.take();
      if (separator.type === "end") return requirements;
      if (separator.type !== ",") throw new Error(`found '${separator.text}', expected: ',' or 'end of string'`);
      const { type, text } = this.peek();
      if (type !== "identifier" && type !== "!") throw new Error(`found '${text}', expected: identifier after ','`);
    }
  }

  /** The next token. The words "in" and "notin" are operators only behind a key. */
  private peek(): Token {
    const token = this.tokens[this.position] ?? { type: "end", text: "" };
    return token.type === "in" || token.type === "notin" ? { type: "identifier", text: token.text } : token;
  }

  private take(): Token {
    const token = this.peek();
    this.position += 1;
    return token;
  }

  private takeOperator(): TokenType {
    const { type, text } = this.tokens[this.position++] ?? { type: "end", text: "" };
    if (!operators.has(type)) throw new Error(`found '${text}', expected: in, notin, =, ==, !=, gt, lt`);
    return type;
  }

  private readRequirement(): LabelMatcher {
    const isAbsent = this.peek().type === "!";
    if (isAbsent) this.take();
    const { type, text: key } = this.take();
    if (type !== "identifier") throw new Error(`found '${key}', expected: identifier`);
    const keyProblems = findKeyProblems(key);
    if (keyProblems.length > 0) throw new Error(`<nil>: Invalid value: ${quoteGoString(key)}: ${keyProblems.join("; ")}`);
    if (isAbsent) return (labels) => !Object.hasOwn(labels, key);
    if (this.peek().type === "end" || this.peek().type === ",") return (labels) => Object.hasOwn(labels, key);
    const operator = this.takeOperator();
    const values = operator === "in" || operator === "notin" ? this.readValues() : [this.readValue()];
    const isComparison = operator === ">" || operator === "<";
    const problems = isComparison && parseInteger(values[0] ?? "") === undefined
      ? [`values[0]: Invalid value: ${quoteGoString(values[0] ?? "")}: for 'Gt', 'Lt' operators, the value must be an integer`]
      : [];
    for (const [index, value] of values.entries()) {
      const valueProblems = findValueProblems(value);
      if (valueProblems.length > 0) problems.push(`values[${index}][${key}]: Invalid value: ${quoteGoString(value)}: ${valueProblems.join("; ")}`);
    }
    if (problems.length > 0) throw new Error(joinProblems(problems));

    const isNegative = operator === "!=" || operator === "notin";
    return (labels) => {
      const actual = Object.hasOwn(labels, key) ? labels[key] : undefined;
      if (actual === undefined) return isNegative;
      if (!isComparison) return values.includes(actual) !== isNegative;
      const number = parseInteger(actual);
      const limit = parseInteger(values[0] ?? "");
      return number !== undefined && limit !== undefined && (operator === ">" ? number > limit : number < limit);
    };
  }

  private readValue(): string {
    if (this.peek().type === "end" || this.peek().type === ",") return "";
    const { type, text } = this.take();
    if (type !== "identifier") throw new Error(`found '${text}', expected: identifier`);
    return text;
  }

  /** Reads a list in brackets. An empty place between two commas stands for an empty value. */
  private readValues(): string[] {
    const open = this.take();
    if (open.type !== "(") throw new Error(`found '${open.text}' expected: '('`);
    const first = this.peek();
    if (first.type !== "identifier" && first.type !== "," && first.type !== ")") throw new Error(`found '${first.text}', expected: ',', ')' or identifier`);
    const values = new Set<string>();
    while (this.peek().type !== ")") {
      const { type, text } = this.take();
      if (type === "identifier") {
        values.add(text);
        if (this.peek().type !== "," && this.peek().type !== ")") throw new Error(`found '${this.peek().text}', expected: ',' or ')'`);
      } else if (type === ",") {
        if (values.size === 0 || this.peek().type === ")" || this.peek().type === ",") values.add("");
      } else throw new Error(`found '${text}', expected: ',', or identifier`);
    }
    this.take();
    return values.size === 0 ? [""] : [...values].sort(compareUtf8);
  }
}

function parseInteger(text: string): bigint | undefined {
  if (!/^[+-]?\d+$/u.test(text)) return undefined;
  const value = BigInt(text.replace(/^\+/u, ""));
  return BigInt.asIntN(64, value) === value ? value : undefined;
}

const namePattern = "([A-Za-z0-9][-A-Za-z0-9_.]*)?[A-Za-z0-9]";
const nameExpression = new RegExp(`^${namePattern}$`, "u");
const nameRule = "must consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character" +
  ` (e.g. 'MyName',  or 'my.name',  or '123-abc', regex used for validation is '${namePattern}')`;
const maxNameLength = 63;

/** Says what is wrong with the name of a label. */
function findKeyProblems(key: string): string[] {
  const parts = key.split("/");
  if (parts.length > 2) return [`a valid label key ${nameRule} with an optional DNS subdomain prefix and '/' (e.g. 'example.com/MyName')`];
  const name = parts.at(-1) ?? "";
  const prefix = parts.length === 2 ? parts[0] : undefined;
  const prefixProblems = prefix === undefined ? [] : prefix === "" ? ["must be non-empty"] : kubernetesNameErrors("", prefix).map((problem) => problem.replace(/characters$/u, "bytes"));
  const nameProblems = [
    ...(name === "" ? ["must be non-empty"] : []),
    ...(Buffer.byteLength(name) > maxNameLength ? [`must be no more than ${maxNameLength} bytes`] : []),
    ...(nameExpression.test(name) ? [] : [nameRule]),
  ];
  return [...prefixProblems.map((problem) => `prefix part ${problem}`), ...nameProblems.map((problem) => `name part ${problem}`)];
}

function findValueProblems(value: string): string[] {
  return [
    ...(Buffer.byteLength(value) > maxNameLength ? [`must be no more than ${maxNameLength} bytes`] : []),
    ...(value === "" || nameExpression.test(value) ? [] : [
      "a valid label must be an empty string or consist of alphanumeric characters, '-', '_' or '.', and must start and end with an alphanumeric character" +
      ` (e.g. 'MyValue',  or 'my_value',  or '12345', regex used for validation is '(${namePattern})?')`,
    ]),
  ];
}

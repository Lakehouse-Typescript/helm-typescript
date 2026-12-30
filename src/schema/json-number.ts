import { scanGoJsonPrefix } from "../compat/encoding/go-json.js";
import { trimGoSpace } from "../compat/go-string.js";

/** A number as JSON text has it, like json.Number in Go. */
export class JsonNumber {
  constructor(readonly text: string) {}

  toString(): string {
    return this.text;
  }
}

type SourceReviver = (key: string, value: unknown, context: { readonly source?: string }) => unknown;

/** Parses JSON like a Go decoder that keeps numbers as they are written. */
export function parseJsonWithNumbers(bytes: Buffer): unknown {
  const end = scanGoJsonPrefix(bytes);
  if (trimGoSpace(bytes.toString("utf8", end)) !== "") throw new Error("invalid character after top-level value");
  const parse = JSON.parse as (source: string, reviver: SourceReviver) => unknown;
  return parse(bytes.toString("utf8", 0, end), (_key, value, { source }) => {
    if (typeof value === "number") return new JsonNumber(source ?? String(value));
    return typeof value === "string" ? value.toWellFormed() : value;
  });
}

export type NumberValue = number | bigint | JsonNumber;

/** An exact number. The denominator is positive. */
export class Rational {
  private constructor(private readonly numerator: bigint, private readonly denominator: bigint, private readonly source: NumberValue) {}

  /** Returns nothing for a value that is no number, or that has too large an exponent for Go. */
  static from(value: unknown): Rational | undefined {
    const source = value instanceof Number ? value.valueOf() : value;
    if (typeof source === "bigint") return new Rational(source, 1n, source);
    if (typeof source !== "number" && !(source instanceof JsonNumber)) return undefined;
    const match = /^(-?\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/u.exec(String(source));
    if (!match) return undefined;
    const [, whole = "", fraction = "", exponent = "0"] = match;
    if (Math.abs(Number(exponent)) > 1_000_000) return undefined;
    const digits = BigInt(whole + fraction);
    const power = Number(exponent) - fraction.length;
    return power < 0 ? new Rational(digits, 10n ** BigInt(-power), source) : new Rational(digits * 10n ** BigInt(power), 1n, source);
  }

  get isInteger(): boolean {
    return this.numerator % this.denominator === 0n;
  }

  /** The nearest 64-bit float. */
  toNumber(): number {
    return Number(this.source instanceof JsonNumber ? this.source.text : this.source);
  }

  compare(other: Rational): number {
    const difference = this.numerator * other.denominator - other.numerator * this.denominator;
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  }

  isMultipleOf(divisor: Rational): boolean {
    return this.numerator * divisor.denominator % (this.denominator * divisor.numerator) === 0n;
  }

  /** The same text for each number with the same value. */
  toKey(): string {
    let [left, right] = [this.numerator < 0n ? -this.numerator : this.numerator, this.denominator];
    while (right !== 0n) [left, right] = [right, left % right];
    return `${this.numerator / left}/${this.denominator / left}`;
  }
}

export type GoFloat32ParseFailure = "invalid syntax" | "value out of range";

export function parseGoFloat32(value: string): number {
  const invalidArgument = (reason: GoFloat32ParseFailure): never => {
    throw new Error(`strconv.ParseFloat: parsing ${JSON.stringify(value)}: ${reason}`);
  };

  let parsed: number;
  let isSpecialValue = false;
  if (/^nan$/iu.test(value)) {
    isSpecialValue = true;
    parsed = Number.NaN;
  } else if (/^[+-]?(?:inf|infinity)$/iu.test(value)) {
    isSpecialValue = true;
    parsed = value.startsWith("-") ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
  } else {
    const decimalDigits = String.raw`\d(?:_?\d)*`;
    const decimalFloatPattern = new RegExp(String.raw`^[+-]?(?:${decimalDigits}(?:\.(?:${decimalDigits})?)?|\.${decimalDigits})(?:[eE][+-]?${decimalDigits})?$`, "u");
    const hexDigits = String.raw`[0-9a-fA-F](?:_?[0-9a-fA-F])*`;
    const hexFloatPattern = new RegExp(String.raw`^([+-]?)0[xX]_?((?:${hexDigits}(?:\.(?:${hexDigits})?)?|\.${hexDigits}))[pP]([+-]?${decimalDigits})$`, "u");
    if (decimalFloatPattern.test(value)) {
      parsed = Number(value.replaceAll("_", ""));
    } else {
      const hexMatch = hexFloatPattern.exec(value);
      if (hexMatch === null) return invalidArgument("invalid syntax");
      const sign = hexMatch[1] === "-" ? -1 : 1;
      const mantissa = (hexMatch[2] ?? "").replaceAll("_", "");
      const exponent = Number((hexMatch[3] ?? "0").replaceAll("_", ""));
      const [whole = "", fraction = ""] = mantissa.split(".");
      const integer = BigInt(`0x${whole}${fraction}` || "0x0");
      if (integer === 0n) parsed = sign < 0 ? -0 : 0;
      else {
        const binaryExponent = exponent - fraction.length * 4;
        const significantBits = integer.toString(2).length;
        const totalExponent = significantBits - 1 + binaryExponent;
        if (totalExponent > 1023) parsed = sign < 0 ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
        else if (totalExponent < -1075) parsed = sign < 0 ? -0 : 0;
        else {
          const shift = Math.max(0, significantBits - 53);
          const significant = Number(integer >> BigInt(shift));
          parsed = sign * significant * 2 ** (binaryExponent + shift);
        }
      }
    }
  }

  const roundedToFloat32 = Math.fround(parsed);
  if (!isSpecialValue && !Number.isFinite(roundedToFloat32)) return invalidArgument("value out of range");
  return roundedToFloat32;
}

import { quoteGoString } from "./go-quote.js";

export interface GoAddress {
  readonly version: 4 | 6;
  readonly zone: string;
}

/** Checks an IP address like Go's netip.ParseAddr. */
export function parseGoAddress(source: string): GoAddress {
  const fail = (problem: string, rest = ""): never => {
    throw new Error(`ParseAddr(${quoteGoString(source)}): ${problem}${rest === "" ? "" : ` (at ${quoteGoString(rest)})`}`);
  };

  const checkIPv4 = (text: string): void => {
    let fields = 1;
    let digits = "";
    for (let index = 0; index < text.length; index += 1) {
      const character = text.charAt(index);
      if (/[0-9]/u.test(character)) {
        if (digits === "0") fail("IPv4 field has octet with leading zero");
        digits += character;
        if (Number(digits) > 255) fail("IPv4 field has value >255");
      } else if (character === ".") {
        if (index === 0 || index === text.length - 1 || text[index - 1] === ".") fail("IPv4 field must have at least one digit", text.slice(index));
        if (fields === 4) fail("IPv4 address too long");
        fields += 1;
        digits = "";
      } else fail("unexpected character", text.slice(index));
    }
    if (fields < 4) fail("IPv4 address too short");
  };

  const checkIPv6 = (): GoAddress => {
    const percent = source.indexOf("%");
    const zone = percent < 0 ? "" : source.slice(percent + 1);
    if (percent >= 0 && zone === "") fail("zone must be a non-empty string");
    const address: GoAddress = { version: 6, zone };
    let rest = percent < 0 ? source : source.slice(0, percent);
    let hasEllipsis = rest.startsWith("::");
    if (hasEllipsis) rest = rest.slice(2);
    if (rest === "") return address;

    let size = 0;
    while (size < 16) {
      const digits = /^[0-9a-fA-F]*/u.exec(rest)?.[0] ?? "";
      if (digits.length > 4) fail("each group must have 4 or less digits", rest);
      if (digits === "") fail("each colon-separated field must have at least one digit", rest);
      if (rest[digits.length] === ".") {
        if (!hasEllipsis && size !== 12) fail("embedded IPv4 address must replace the final 2 fields of the address", rest);
        if (size + 4 > 16) fail("too many hex fields to fit an embedded IPv4 at the end of the address", rest);
        checkIPv4(rest);
        rest = "";
        size += 4;
        break;
      }
      size += 2;
      rest = rest.slice(digits.length);
      if (rest === "") break;
      if (!rest.startsWith(":")) fail("unexpected character, want colon", rest);
      if (rest === ":") fail("colon must be followed by more characters", rest);
      rest = rest.slice(1);
      if (rest.startsWith(":")) {
        if (hasEllipsis) fail("multiple :: in address", rest);
        hasEllipsis = true;
        rest = rest.slice(1);
        if (rest === "") break;
      }
    }
    if (rest !== "") fail("trailing garbage after address", rest);
    if (size < 16 && !hasEllipsis) fail("address string too short");
    if (size === 16 && hasEllipsis) fail("the :: must expand to at least one field of zeros");
    return address;
  };

  switch (/[.:%]/u.exec(source)?.[0]) {
    case ".":
      checkIPv4(source);
      return { version: 4, zone: "" };
    case ":": return checkIPv6();
    case "%": return fail("missing IPv6 address");
    default: return fail("unable to parse IP");
  }
}

/** Minimal DER encoder and reader for the certificate structures that Sprig templates create. */
export interface DerNode {
  readonly tag: number;
  readonly content: Buffer;
}

export const DER_BOOLEAN = 0x01;
export const DER_INTEGER = 0x02;
export const DER_BIT_STRING = 0x03;
export const DER_OCTET_STRING = 0x04;
export const DER_NULL = 0x05;
export const DER_OBJECT_IDENTIFIER = 0x06;
export const DER_UTF8_STRING = 0x0c;
export const DER_PRINTABLE_STRING = 0x13;
export const DER_UTC_TIME = 0x17;
export const DER_GENERALIZED_TIME = 0x18;
export const DER_SEQUENCE = 0x30;
export const DER_SET = 0x31;
export const DER_CONTEXT_PRIMITIVE = 0x80;
export const DER_CONTEXT_CONSTRUCTED = 0xa0;

export function encodeDer(tag: number, content: Uint8Array | string = ""): Buffer {
  const body = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  if (body.length < 0x80) return Buffer.concat([Buffer.from([tag, body.length]), body]);
  let hexLength = body.length.toString(16);
  if (hexLength.length % 2 !== 0) hexLength = `0${hexLength}`;
  const length = Buffer.from(hexLength, "hex");
  return Buffer.concat([Buffer.from([tag, 0x80 | length.length]), length, body]);
}

export function encodeDerSequence(children: readonly Uint8Array[], tag = DER_SEQUENCE): Buffer {
  return encodeDer(tag, Buffer.concat(children));
}

export function encodeDerInteger(value: bigint): Buffer {
  let hex = value.toString(16);
  if (hex.length % 2 !== 0) hex = `0${hex}`;
  const bytes = Buffer.from(hex, "hex");
  return encodeDer(DER_INTEGER, (bytes[0] ?? 0) >= 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
}

export function encodeDerObjectIdentifier(oid: string): Buffer {
  const parts = oid.split(".").map(Number);
  const bytes = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)];
  for (const part of parts.slice(2)) {
    const encoded = [part & 0x7f];
    for (let rest = Math.floor(part / 0x80); rest > 0; rest = Math.floor(rest / 0x80)) encoded.unshift((rest & 0x7f) | 0x80);
    bytes.push(...encoded);
  }
  return encodeDer(DER_OBJECT_IDENTIFIER, Buffer.from(bytes));
}

export function readDer(source: Uint8Array): DerNode {
  const nodes = readDerNodes(source);
  if (nodes.length !== 1 || nodes[0] === undefined) throw new Error("invalid DER structure");
  return nodes[0];
}

export function readDerNodes(source: Uint8Array): DerNode[] {
  const data = Buffer.from(source);
  const nodes: DerNode[] = [];
  let offset = 0;
  while (offset < data.length) {
    const tag = data[offset] ?? 0;
    let length = data[offset + 1];
    if (length === undefined) throw new Error("invalid DER structure");
    offset += 2;
    if (length >= 0x80) {
      const size = length & 0x7f;
      if (size === 0 || size > 6 || offset + size > data.length) throw new Error("invalid DER length");
      length = data.readUIntBE(offset, size);
      offset += size;
    }
    if (offset + length > data.length) throw new Error("invalid DER length");
    nodes.push({ tag, content: data.subarray(offset, offset + length) });
    offset += length;
  }
  return nodes;
}

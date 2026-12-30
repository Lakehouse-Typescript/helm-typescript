import { errorMessage } from "../compat/go-errors.js";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign,
  X509Certificate,
  type KeyObject,
} from "node:crypto";
import { isIP } from "node:net";
import bcrypt from "bcryptjs";
import { decodeGoBase64 } from "../compat/encoding/go-encoding.js";
import { bytesToGoString, goStringToBytes } from "../compat/go-string.js";
import {
  DER_BIT_STRING,
  DER_BOOLEAN,
  DER_CONTEXT_CONSTRUCTED,
  DER_CONTEXT_PRIMITIVE,
  DER_GENERALIZED_TIME,
  DER_NULL,
  DER_OCTET_STRING,
  DER_PRINTABLE_STRING,
  DER_SET,
  DER_UTC_TIME,
  DER_UTF8_STRING,
  encodeDer,
  encodeDerInteger,
  encodeDerObjectIdentifier,
  encodeDerSequence,
  readDer,
  readDerNodes,
} from "../verification/der.js";

export interface CertificatePair {
  readonly certificate: string;
  readonly key: string;
}

export interface CertificateRequest {
  readonly commonName: string;
  readonly ipAddresses: readonly string[];
  readonly dnsNames: readonly string[];
  readonly daysValid: number;
  readonly isCertificateAuthority: boolean;
  /** PEM private key for the certificate. A 2048-bit RSA key is created when it is omitted. */
  readonly privateKey?: string;
  /** Signing certificate and key. The certificate is self-signed when it is omitted. */
  readonly issuer?: CertificatePair;
}

const masterPasswordSeed = "com.lyndir.masterpassword";
const passwordTemplates: Readonly<Record<string, readonly string[]>> = {
  maximum: ["anoxxxxxxxxxxxxxxxxx", "axxxxxxxxxxxxxxxxxno"],
  long: ["CvcvnoCvcvCvcv", "CvcvCvcvnoCvcv", "CvcvCvcvCvcvno", "CvccnoCvcvCvcv", "CvccCvcvnoCvcv", "CvccCvcvCvcvno", "CvcvnoCvccCvcv", "CvcvCvccnoCvcv", "CvcvCvccCvcvno", "CvcvnoCvcvCvcc", "CvcvCvcvnoCvcc", "CvcvCvcvCvccno", "CvccnoCvccCvcv", "CvccCvccnoCvcv", "CvccCvccCvcvno", "CvcvnoCvccCvcc", "CvcvCvccnoCvcc", "CvcvCvccCvccno", "CvccnoCvcvCvcc", "CvccCvcvnoCvcc", "CvccCvcvCvccno"],
  medium: ["CvcnoCvc", "CvcCvcno"],
  short: ["Cvcn"],
  basic: ["aaanaaan", "aannaaan", "aaannaaa"],
  pin: ["nnnn"],
};
const passwordCharacters: Readonly<Record<string, string>> = {
  V: "AEIOU",
  C: "BCDFGHJKLMNPQRSTVWXYZ",
  v: "aeiou",
  c: "bcdfghjklmnpqrstvwxyz",
  A: "AEIOUBCDFGHJKLMNPQRSTVWXYZ",
  a: "AEIOUaeiouBCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz",
  n: "0123456789",
  o: "@&%?,=[]_:-+*$#!'^~;()/.",
  x: "AEIOUaeiouBCDFGHJKLMNPQRSTVWXYZbcdfghjklmnpqrstvwxyz0123456789!@#$%^&*()",
};

export function bcryptHash(value: string): string {
  try {
    if (bcrypt.truncates(value)) return "failed to encrypt string with bcrypt: bcrypt: password length exceeds 72 bytes";
    const salt = bcrypt.genSaltSync(10).replace(/^\$2b\$/u, "$2a$");
    return bcrypt.hashSync(value, salt);
  } catch (error) {
    return `failed to encrypt string with bcrypt: ${errorMessage(error)}`;
  }
}

export function htpasswdEntry(username: string, password: string): string {
  return username.includes(":") ? `invalid username: ${username}` : `${username}:${bcryptHash(password)}`;
}

export function derivePassword(counter: number, passwordType: string, password: string, user: string, site: string): string {
  const templates = passwordTemplates[passwordType];
  if (!templates) return "cannot find password template " + passwordType;
  const userBytes = goStringToBytes(user);
  const siteBytes = goStringToBytes(site);
  const userLength = Buffer.alloc(4);
  const siteLength = Buffer.alloc(4);
  const counterBytes = Buffer.alloc(4);
  userLength.writeUInt32BE(userBytes.length);
  siteLength.writeUInt32BE(siteBytes.length);
  counterBytes.writeUInt32BE(counter);
  const salt = Buffer.concat([Buffer.from(masterPasswordSeed), userLength, userBytes]);
  let key: Buffer;
  try {
    key = scryptSync(goStringToBytes(password), salt, 64, { N: 32_768, r: 8, p: 2, maxmem: 128 * 1024 * 1024 });
  } catch (error) {
    return "failed to derive password: " + (errorMessage(error));
  }
  const seed = createHmac("sha256", key).update(Buffer.concat([
    Buffer.from(masterPasswordSeed), siteLength, siteBytes, counterBytes,
  ])).digest();
  const template = templates[(seed[0] ?? 0) % templates.length] ?? "";
  return [...template].map((character, index) => {
    const choices = passwordCharacters[character] ?? "";
    return choices[(seed[index + 1] ?? 0) % choices.length] ?? "";
  }).join("");
}

function createAesKey(password: string): Buffer {
  const key = Buffer.alloc(32);
  goStringToBytes(password).copy(key, 0, 0, 32);
  return key;
}

export function encryptAes(password: string, text: string): string {
  if (text === "") return "";
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", createAesKey(password), iv);
  return Buffer.concat([iv, cipher.update(goStringToBytes(text)), cipher.final()]).toString("base64");
}

/** Sprig trusts the length in the last byte, so that a wrong password can give an error or some garbage. */
export function decryptAes(password: string, encryptedText: string): string {
  if (encryptedText === "") return "";
  const encrypted = decodeGoBase64(goStringToBytes(encryptedText));
  if (encrypted.length < 16) throw new Error(`runtime error: slice bounds out of range [:16] with capacity ${Math.floor(encryptedText.length / 4) * 3}`);
  if (encrypted.length % 16 !== 0) throw new Error("crypto/cipher: input not full blocks");
  const decipher = createDecipheriv("aes-256-cbc", createAesKey(password), encrypted.subarray(0, 16)).setAutoPadding(false);
  const text = Buffer.concat([decipher.update(encrypted.subarray(16)), decipher.final()]);
  const padding = text.at(-1);
  if (padding === undefined) throw new Error("runtime error: index out of range [-1]");
  if (padding > text.length) throw new Error(`runtime error: slice bounds out of range [:${text.length - padding}]`);
  return bytesToGoString(text.subarray(0, text.length - padding));
}

export function generatePrivateKeyPem(type: string): string {
  try {
    switch (type) {
      case "":
      case "rsa": return privateKeyPem(generateKeyPairSync("rsa", { modulusLength: 4096 }).privateKey);
      case "ecdsa": return privateKeyPem(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey);
      case "ed25519": return privateKeyPem(generateKeyPairSync("ed25519").privateKey);
      case "dsa": return privateKeyPem(generateKeyPairSync("dsa", { modulusLength: 2048, divisorLength: 256 }).privateKey);
      default: return `Unknown type ${type}`;
    }
  } catch (error) {
    return `failed to generate private key: ${errorMessage(error)}`;
  }
}

/** Encodes a key as Sprig does: PKCS#1 for RSA, SEC 1 for ECDSA, OpenSSL's format for DSA, and PKCS#8 otherwise. */
function privateKeyPem(key: KeyObject): string {
  switch (key.asymmetricKeyType) {
    case "rsa": return key.export({ type: "pkcs1", format: "pem" }).toString();
    case "ec": return key.export({ type: "sec1", format: "pem" }).toString();
    case "dsa": return encodePem("DSA PRIVATE KEY", dsaPrivateKeyDer(key.export({ type: "pkcs8", format: "der" })));
    default: return key.export({ type: "pkcs8", format: "pem" }).toString();
  }
}

function dsaPrivateKeyDer(pkcs8: Buffer): Buffer {
  const [, algorithm, privateOctets] = readDerNodes(readDer(pkcs8).content);
  if (!algorithm || !privateOctets) throw new Error("invalid DSA private key");
  const parameters = readDerNodes(algorithm.content)[1];
  if (!parameters) throw new Error("invalid DSA private key");
  const [p, q, g] = readDerNodes(parameters.content).map((node) => bufferToBigInt(node.content));
  if (p === undefined || q === undefined || g === undefined) throw new Error("invalid DSA private key");
  const x = bufferToBigInt(readDer(privateOctets.content).content);
  return encodeDerSequence([0n, p, q, g, modPowBigInt(g, x, p), x].map(encodeDerInteger));
}

function bufferToBigInt(value: Buffer): bigint {
  return value.length === 0 ? 0n : BigInt(`0x${value.toString("hex")}`);
}

function modPowBigInt(baseValue: bigint, exponentValue: bigint, modulus: bigint): bigint {
  let base = baseValue % modulus;
  let exponent = exponentValue;
  let result = 1n;
  while (exponent > 0n) {
    if ((exponent & 1n) === 1n) result = (result * base) % modulus;
    base = (base * base) % modulus;
    exponent >>= 1n;
  }
  return result;
}

function decodeStrictBase64(value: string, message: string): Buffer {
  const normalized = value.replace(/[\r\n]/gu, "");
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(normalized)) throw new Error(message);
  return Buffer.from(normalized, "base64");
}

function encodePem(type: string, der: Buffer): string {
  const lines = der.toString("base64").match(/.{1,64}/gu) ?? [];
  return `-----BEGIN ${type}-----\n${lines.join("\n")}\n-----END ${type}-----\n`;
}

/** Returns the first PEM block in the text, ignoring anything around it as Go's decoder does. */
function readPemBlock(source: string): { readonly type: string; readonly der: Buffer } | undefined {
  const match = /-----BEGIN ([^\r\n]+?)-----[ \t]*\r?\n([\s\S]*?)-----END \1-----/u.exec(source);
  if (!match) return undefined;
  const body = (match[2] ?? "").replace(/^(?:[^\r\n:]+:[^\r\n]*\r?\n)+\r?\n/u, "").replace(/\s+/gu, "");
  return { type: match[1] ?? "", der: Buffer.from(body, "base64") };
}

function parseCertificate(source: string): X509Certificate {
  const block = readPemBlock(source);
  if (!block) throw new Error("unable to decode certificate");
  return new X509Certificate(block.der);
}

function parsePrivateKey(source: string): KeyObject {
  const block = readPemBlock(source);
  if (!block) throw new Error("no PEM data in input");
  if (block.type !== "PRIVATE KEY" && !block.type.endsWith(" PRIVATE KEY")) {
    throw new Error(`no private key data in PEM block of type ${block.type}`);
  }
  const type = block.type.slice(0, -"PRIVATE KEY".length).trim();
  if (!["", "RSA", "EC", "DSA"].includes(type)) throw new Error(`invalid private key type ${type}`);
  return createPrivateKey(encodePem(block.type, block.der));
}

export function decodeCustomCertificate(certificateBase64: string, privateKeyBase64: string): CertificatePair {
  const certificate = decodeStrictBase64(certificateBase64, "unable to decode base64 certificate").toString("utf8");
  const key = decodeStrictBase64(privateKeyBase64, "unable to decode base64 private key").toString("utf8");
  const certificateBlock = readPemBlock(certificate);
  if (!certificateBlock) throw new Error("unable to decode certificate");
  try {
    new X509Certificate(certificateBlock.der);
  } catch (error) {
    throw new Error(`error parsing certificate: decodedCert.Bytes: ${errorMessage(error)}`, { cause: error });
  }
  try {
    parsePrivateKey(key);
  } catch (error) {
    throw new Error(`error parsing private key: ${errorMessage(error)}`, { cause: error });
  }
  return { certificate, key };
}

export function generateCertificate(request: CertificateRequest): CertificatePair {
  let issuer: { readonly certificate: X509Certificate; readonly key: KeyObject } | undefined;
  const subjectKey = subjectPrivateKey(request.privateKey);
  if (request.issuer !== undefined) {
    const certificate = parseCertificate(request.issuer.certificate);
    try {
      issuer = { certificate, key: parsePrivateKey(request.issuer.key) };
    } catch (error) {
      throw new Error(`error parsing private key: ${errorMessage(error)}`, { cause: error });
    }
  }
  for (const address of request.ipAddresses) if (isIP(address) === 0) throw new Error(`error parsing ip: ${address}`);

  const signingKey = issuer?.key ?? subjectKey;
  const subject = certificateName(request.commonName);
  const issuerFields = issuer === undefined ? undefined : certificateIssuerFields(issuer.certificate);
  const publicKey = createPublicKey(subjectKey).export({ type: "spki", format: "der" });
  const algorithm = signatureAlgorithm(signingKey);
  const notBefore = new Date();
  const notAfter = new Date(notBefore.getTime() + request.daysValid * 86_400_000);
  // Go adds the authority key identifier only when the issuer differs from the subject.
  const authorityKeyId = issuerFields !== undefined && !issuerFields.subject.equals(subject) ? issuerFields.subjectKeyId : undefined;
  const tbsCertificate = encodeDerSequence([
    encodeDer(DER_CONTEXT_CONSTRUCTED, encodeDerInteger(2n)),
    encodeDerInteger(bufferToBigInt(randomBytes(16))),
    algorithm.identifier,
    issuerFields?.subject ?? subject,
    encodeDerSequence([certificateTime(notBefore), certificateTime(notAfter)]),
    subject,
    publicKey,
    encodeDer(DER_CONTEXT_CONSTRUCTED + 3, encodeDerSequence(certificateExtensions(request, publicKey, authorityKeyId))),
  ]);
  const certificate = encodeDerSequence([
    tbsCertificate,
    algorithm.identifier,
    encodeBitString(sign(algorithm.digest, tbsCertificate, signingKey)),
  ]);
  return { certificate: encodePem("CERTIFICATE", certificate), key: privateKeyPem(subjectKey) };
}

function subjectPrivateKey(pem: string | undefined): KeyObject {
  if (pem === undefined) return generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
  try {
    return parsePrivateKey(pem);
  } catch (error) {
    throw new Error(`parsing private key: ${errorMessage(error)}`, { cause: error });
  }
}

function signatureAlgorithm(key: KeyObject): { readonly identifier: Buffer; readonly digest: string | null } {
  switch (key.asymmetricKeyType) {
    case "rsa": return { identifier: encodeDerSequence([encodeDerObjectIdentifier("1.2.840.113549.1.1.11"), encodeDer(DER_NULL)]), digest: "sha256" };
    case "ed25519": return { identifier: encodeDerSequence([encodeDerObjectIdentifier("1.3.101.112")]), digest: null };
    case "ec": {
      const suffix = ({ secp224r1: 2, prime256v1: 2, secp384r1: 3, secp521r1: 4 } as Readonly<Record<string, number>>)[key.asymmetricKeyDetails?.namedCurve ?? ""];
      if (suffix === undefined) throw new Error("error creating certificate: x509: unsupported elliptic curve");
      return {
        identifier: encodeDerSequence([encodeDerObjectIdentifier(`1.2.840.10045.4.3.${suffix}`)]),
        digest: suffix === 4 ? "sha512" : suffix === 3 ? "sha384" : "sha256",
      };
    }
    default: throw new Error("error creating certificate: x509: only RSA, ECDSA and Ed25519 keys supported");
  }
}

function certificateName(commonName: string): Buffer {
  if (commonName === "") return encodeDerSequence([]);
  const tag = /^[A-Za-z0-9 '()+,\-./:=?]*$/u.test(commonName) ? DER_PRINTABLE_STRING : DER_UTF8_STRING;
  const attribute = encodeDerSequence([encodeDerObjectIdentifier("2.5.4.3"), encodeDer(tag, commonName)]);
  return encodeDerSequence([encodeDerSequence([attribute], DER_SET)]);
}

function certificateExtensions(request: CertificateRequest, publicKey: Buffer, authorityKeyId: Buffer | undefined): Buffer[] {
  const isAuthority = request.isCertificateAuthority;
  const extensions = [
    certificateExtension("2.5.29.15", encodeBitString(Buffer.from([isAuthority ? 0xa4 : 0xa0]), isAuthority ? 2 : 5), true),
    certificateExtension("2.5.29.37", encodeDerSequence([
      encodeDerObjectIdentifier("1.3.6.1.5.5.7.3.1"),
      encodeDerObjectIdentifier("1.3.6.1.5.5.7.3.2"),
    ])),
    certificateExtension("2.5.29.19", encodeDerSequence(isAuthority ? [encodeDer(DER_BOOLEAN, Buffer.from([0xff]))] : []), true),
  ];
  if (isAuthority) {
    const publicKeyBits = readDerNodes(readDer(publicKey).content)[1]?.content.subarray(1) ?? Buffer.alloc(0);
    const keyId = createHash("sha256").update(publicKeyBits).digest().subarray(0, 20);
    extensions.push(certificateExtension("2.5.29.14", encodeDer(DER_OCTET_STRING, keyId)));
  }
  if (authorityKeyId !== undefined) {
    extensions.push(certificateExtension("2.5.29.35", encodeDerSequence([encodeDer(DER_CONTEXT_PRIMITIVE, authorityKeyId)])));
  }
  const alternateNames = [
    ...request.dnsNames.map((name) => encodeDer(DER_CONTEXT_PRIMITIVE + 2, name)),
    ...request.ipAddresses.map((address) => encodeDer(DER_CONTEXT_PRIMITIVE + 7, ipAddressBytes(address))),
  ];
  if (alternateNames.length > 0) {
    extensions.push(certificateExtension("2.5.29.17", encodeDerSequence(alternateNames), request.commonName === ""));
  }
  return extensions;
}

function certificateExtension(oid: string, value: Buffer, critical = false): Buffer {
  return encodeDerSequence([
    encodeDerObjectIdentifier(oid),
    ...(critical ? [encodeDer(DER_BOOLEAN, Buffer.from([0xff]))] : []),
    encodeDer(DER_OCTET_STRING, value),
  ]);
}

function encodeBitString(value: Buffer, unusedBits = 0): Buffer {
  return encodeDer(DER_BIT_STRING, Buffer.concat([Buffer.from([unusedBits]), value]));
}

function certificateTime(value: Date): Buffer {
  const digits = value.toISOString().replace(/[-:T]|\.\d+/gu, "");
  return value.getUTCFullYear() < 2050 ? encodeDer(DER_UTC_TIME, digits.slice(2)) : encodeDer(DER_GENERALIZED_TIME, digits);
}

function certificateIssuerFields(certificate: X509Certificate): { readonly subject: Buffer; readonly subjectKeyId: Buffer | undefined } {
  const tbsCertificate = readDerNodes(readDer(certificate.raw).content)[0];
  const fields = tbsCertificate === undefined ? [] : readDerNodes(tbsCertificate.content);
  const subject = fields[fields[0]?.tag === DER_CONTEXT_CONSTRUCTED ? 5 : 4];
  if (!subject) throw new Error("certificate subject is missing");
  const extensions = fields.find((field) => field.tag === DER_CONTEXT_CONSTRUCTED + 3);
  const subjectKeyIdentifier = encodeDerObjectIdentifier("2.5.29.14").subarray(2);
  const extension = (extensions === undefined ? [] : readDerNodes(readDer(extensions.content).content))
    .map((item) => readDerNodes(item.content))
    .find((item) => item[0]?.content.equals(subjectKeyIdentifier));
  const value = extension?.at(-1);
  return { subject: encodeDer(subject.tag, subject.content), subjectKeyId: value === undefined ? undefined : readDer(value.content).content };
}

function ipAddressBytes(value: string): Buffer {
  if (isIP(value) === 4) return Buffer.from(value.split(".").map((octet) => Number(octet)));
  if (isIP(value) !== 6) throw new Error("error parsing ip: " + value);
  let source = value.toLowerCase();
  if (source.includes(".")) {
    const lastColon = source.lastIndexOf(":");
    const ipv4 = source.slice(lastColon + 1).split(".").map(Number);
    if (ipv4.length !== 4) throw new Error("error parsing ip: " + value);
    source = source.slice(0, lastColon + 1) + ((ipv4[0]! << 8) | ipv4[1]!).toString(16) + ":" + ((ipv4[2]! << 8) | ipv4[3]!).toString(16);
  }
  const halves = source.split("::");
  const left = halves[0] === "" ? [] : (halves[0] ?? "").split(":");
  const right = halves.length < 2 || halves[1] === "" ? [] : (halves[1] ?? "").split(":");
  const zeroCount = halves.length === 1 ? 0 : 8 - left.length - right.length;
  if (halves.length > 2 || halves.length === 1 && left.length !== 8 || zeroCount < 0) throw new Error("error parsing ip: " + value);
  const groups = [...left, ...Array.from({ length: zeroCount }, () => "0"), ...right];
  if (groups.length !== 8) throw new Error("error parsing ip: " + value);
  const bytes = Buffer.alloc(16);
  groups.forEach((group, index) => bytes.writeUInt16BE(Number.parseInt(group, 16), index * 2));
  return bytes;
}

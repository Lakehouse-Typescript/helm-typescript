import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { formatGoValue } from "../compat/go-format.js";
import { goStringToBytes } from "../compat/go-string.js";
import { getItems, GoStruct, type GoList } from "../compat/go-values.js";
import type { CertificatePair, CertificateRequest } from "./template-crypto.js";
import type { TemplateFunction } from "./template-exec.js";
import { certificateType, define, type CertificateStruct } from "./template-function.js";

/* Sprig's functions for checksums, passwords, keys and certificates. */

const require = createRequire(import.meta.url);

/** Most charts need none of it, so the module is only loaded when they do. */
function loadCrypto(): typeof import("./template-crypto.js") {
  return require("./template-crypto.js") as typeof import("./template-crypto.js");
}

function defineChecksum(algorithm: string): TemplateFunction {
  return define(["string"], (text) => createHash(algorithm).update(goStringToBytes(text)).digest("hex"));
}

function getAdler32(text: string): string {
  let low = 1;
  let high = 0;
  for (const byte of goStringToBytes(text)) {
    low = (low + byte) % 65_521;
    high = (high + low) % 65_521;
  }
  return String(high * 65_536 + low);
}

function createCertificateStruct({ certificate, key }: CertificatePair): CertificateStruct {
  return new GoStruct(certificateType, { Cert: certificate, Key: key });
}

function toStrings(list: GoList, describe: (item: string) => string): readonly string[] {
  return getItems(list).map((item) => {
    if (typeof item !== "string") throw new Error(describe(formatGoValue(item ?? null)));
    return item;
  });
}

function generate(request: Omit<CertificateRequest, "ipAddresses" | "dnsNames">, addresses: GoList = [], names: GoList = []): CertificateStruct {
  return createCertificateStruct(loadCrypto().generateCertificate({
    ...request,
    ipAddresses: toStrings(addresses, (item) => `error parsing ip: ${item} is not a string`),
    dnsNames: toStrings(names, (item) => `error processing alternate dns name: ${item} is not a string`),
  }));
}

function toPair({ fields }: CertificateStruct): CertificatePair {
  return { certificate: fields.Cert, key: fields.Key };
}

export const secretFunctions: Readonly<Record<string, TemplateFunction>> = {
  sha1sum: defineChecksum("sha1"),
  sha256sum: defineChecksum("sha256"),
  sha512sum: defineChecksum("sha512"),
  adler32sum: define(["string"], getAdler32),
  uuidv4: define([], () => randomUUID()),
  randBytes: define(["int"], (count) => {
    if (count < 0) throw new Error("runtime error: makeslice: len out of range");
    return randomBytes(count).toString("base64");
  }),
  bcrypt: define(["string"], (text) => loadCrypto().bcryptHash(text)),
  htpasswd: define(["string", "string"], (name, password) => loadCrypto().htpasswdEntry(name, password)),
  derivePassword: define(["uint32", "string", "string", "string", "string"], (...args) => loadCrypto().derivePassword(...args)),
  encryptAES: define(["string", "string"], (password, text) => loadCrypto().encryptAes(password, text)),
  decryptAES: define(["string", "string"], (password, text) => loadCrypto().decryptAes(password, text)),
  genPrivateKey: define(["string"], (type) => loadCrypto().generatePrivateKeyPem(type)),
  buildCustomCert: define(["string", "string"], (certificate, key) => createCertificateStruct(loadCrypto().decodeCustomCertificate(certificate, key))),
  genCA: define(["string", "int"], (commonName, daysValid) => generate({ commonName, daysValid, isCertificateAuthority: true })),
  genCAWithKey: define(["string", "int", "string"], (commonName, daysValid, privateKey) => generate({ commonName, daysValid, privateKey, isCertificateAuthority: true })),
  genSelfSignedCert: define(["string", "list", "list", "int"], (commonName, addresses, names, daysValid) =>
    generate({ commonName, daysValid, isCertificateAuthority: false }, addresses, names)),
  genSelfSignedCertWithKey: define(["string", "list", "list", "int", "string"], (commonName, addresses, names, daysValid, privateKey) =>
    generate({ commonName, daysValid, privateKey, isCertificateAuthority: false }, addresses, names)),
  genSignedCert: define(["string", "list", "list", "int", "certificate"], (commonName, addresses, names, daysValid, issuer) =>
    generate({ commonName, daysValid, issuer: toPair(issuer), isCertificateAuthority: false }, addresses, names)),
  genSignedCertWithKey: define(["string", "list", "list", "int", "certificate", "string"], (commonName, addresses, names, daysValid, issuer, privateKey) =>
    generate({ commonName, daysValid, privateKey, issuer: toPair(issuer), isCertificateAuthority: false }, addresses, names)),
};

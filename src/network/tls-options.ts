import { X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";
import { errorMessage, readFile, withErrorPrefix } from "../compat/go-errors.js";

export interface TlsFileOptions {
  readonly certFile?: string;
  readonly keyFile?: string;
  readonly caFile?: string;
  readonly insecureSkipTlsVerify?: boolean;
}

export interface TlsOptions {
  readonly cert?: Buffer;
  readonly key?: Buffer;
  readonly ca?: Buffer;
  readonly rejectUnauthorized: boolean;
}

/** Reads the TLS files of a request. Returns undefined when nothing differs from the defaults. */
export async function loadTlsOptions({ certFile = "", keyFile = "", caFile = "", insecureSkipTlsVerify = false }: TlsFileOptions): Promise<TlsOptions | undefined> {
  if ((certFile === "" || keyFile === "") && caFile === "" && !insecureSkipTlsVerify) return undefined;
  try {
    const { cert, key, ca } = await readTlsFiles(certFile, keyFile, caFile);
    if (cert?.length && key?.length) await withErrorPrefix("unable to load cert from key pair", async () => checkKeyPair(cert, key));
    if (ca?.length) checkCertificates(ca);
    return {
      ...(cert?.length && key?.length ? { cert, key } : {}),
      ...(ca?.length ? { ca } : {}),
      rejectUnauthorized: !insecureSkipTlsVerify,
    };
  } catch (error) {
    throw new Error(`can't create TLS config for client: ${errorMessage(error)}`, { cause: error });
  }
}

/** Reports a problem with the TLS files before any other work, as Helm does when it prepares its registry client. */
export async function checkTlsFiles(options: TlsFileOptions): Promise<void> {
  await withErrorPrefix("missing registry client", () => loadTlsOptions(options));
}

async function readTlsFiles(certFile: string, keyFile: string, caFile: string): Promise<{ cert?: Buffer | undefined; key?: Buffer | undefined; ca?: Buffer | undefined }> {
  const problems: string[] = [];
  const read = async (description: string, filePath: string): Promise<Buffer | undefined> => {
    try {
      return await readFile(filePath);
    } catch (error) {
      problems.push(`${description}: ${JSON.stringify(filePath)}: ${errorMessage(error)}`);
      return undefined;
    }
  };
  const hasKeyPair = certFile !== "" || keyFile !== "";
  const cert = hasKeyPair ? await read("unable to read cert file", certFile) : undefined;
  const key = cert ? await read("unable to read key file", keyFile) : undefined;
  const ca = caFile === "" ? undefined : await read("can't read CA file", caFile);
  if (problems.length > 0) throw new Error(problems.join("\n"));
  return { cert, key, ca };
}

/** Fails when a client can't use this certificate with this key. */
export function checkKeyPair(cert: Buffer | string, key: Buffer | string): void {
  if (!cert.includes("-----BEGIN ")) throw new Error("tls: failed to find any PEM data in certificate input");
  if (!key.includes("-----BEGIN ")) throw new Error("tls: failed to find any PEM data in key input");
  try {
    createSecureContext({ cert, key });
  } catch (error) {
    const message = errorMessage(error);
    throw new Error(/key values mismatch|key type mismatch/u.test(message) ? "tls: private key does not match public key" : message, { cause: error });
  }
}

function checkCertificates(ca: Buffer): void {
  try {
    new X509Certificate(ca);
  } catch (error) {
    throw new Error("failed to append certificates from pem block", { cause: error });
  }
}

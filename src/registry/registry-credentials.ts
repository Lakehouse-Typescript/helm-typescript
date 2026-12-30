import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeFileAtomically } from "../atomic-write.js";
import { decodeJsonValue, goAny, goString, goStringMap, type GoStructType, type GoType } from "../compat/encoding/go-decode.js";
import { errorMessage, hasErrorCode, isMissingFile, readFile } from "../compat/go-errors.js";
import { encodeGoJson, parseGoJson, parseGoJsonPrefix } from "../compat/encoding/go-json.js";
import { quoteGoString } from "../compat/go-quote.js";
import { compareUtf8 } from "../string-order.js";

/** What proves who the user is. An unknown part is empty. */
export interface RegistryCredential {
  readonly username: string;
  readonly password: string;
  readonly refreshToken: string;
  readonly accessToken: string;
}

export const emptyCredential: RegistryCredential = { username: "", password: "", refreshToken: "", accessToken: "" };

export function isEmptyCredential({ username, password, refreshToken, accessToken }: RegistryCredential): boolean {
  return username === "" && password === "" && refreshToken === "" && accessToken === "";
}

/** Keeps credentials in a file with Docker's format, or in the credential helper that the file names. */
export interface CredentialStore {
  readonly get: (server: string) => Promise<RegistryCredential>;
  readonly put: (server: string, credential: RegistryCredential) => Promise<void>;
  readonly delete: (server: string) => Promise<void>;
}

const dockerServer = "https://index.docker.io/v1/";
const helperPrefix = "docker-credential-";
const invalidFormat = "invalid config format";
const rawMap: GoType = { kind: "map", element: goAny, name: "map[string]json.RawMessage" };

/** The name under which the credentials of a registry are stored. */
export function getCredentialServer(registry: string): string {
  return registry === "docker.io" || registry === "registry-1.docker.io" ? dockerServer : registry;
}

/** Opens Helm's store. Credentials that it does not have come from Docker's store. */
export async function openCredentialStore(configPath: string): Promise<CredentialStore> {
  const store = await openStore(configPath);
  let dockerStore: CredentialStore;
  try {
    dockerStore = await openStore(path.join(process.env.DOCKER_CONFIG || path.join(os.homedir(), ".docker"), "config.json"));
  } catch {
    return store;
  }
  return {
    ...store,
    async get(server) {
      const credential = await store.get(server);
      return isEmptyCredential(credential) ? dockerStore.get(server) : credential;
    },
  };
}

interface StoreConfig {
  /** The whole file, because fields that Helm does not know must stay. */
  readonly content: Readonly<Record<string, unknown>>;
  readonly auths: Map<string, unknown>;
  readonly helpers: Readonly<Record<string, string>>;
  readonly defaultHelper: string;
}

async function openStore(configPath: string): Promise<CredentialStore> {
  const { auths, content, defaultHelper, helpers } = await loadConfig(configPath);
  const isConfigured = defaultHelper !== "" || Object.keys(helpers).length > 0 || auths.size > 0;
  const detectedHelper = isConfigured ? "" : await detectHelper();
  const getHelper = (server: string): string => (Object.hasOwn(helpers, server) ? helpers[server] : "") || defaultHelper || detectedHelper;
  const save = async (helper = defaultHelper): Promise<void> => {
    const { credsStore: _credsStore, ...others } = content;
    const saved = sortByKey(Object.entries({
      ...others,
      ...(helper === "" ? {} : { credsStore: helper }),
      auths: sortByKey([...auths]),
    }));
    await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
    await writeFileAtomically(configPath, encodeGoJson(saved, "\t"), 0o600);
  };
  return {
    async get(server) {
      const helper = getHelper(server);
      return helper === "" ? readCredential(auths, server) : getFromHelper(helper, server);
    },
    async put(server, credential) {
      const helper = getHelper(server);
      const { username, password } = credential;
      if (helper !== "") {
        await runHelper(helper, "store", encodeGoJson({ ServerURL: server, Username: username, Secret: password }));
        if (detectedHelper !== "") await save(detectedHelper);
        return;
      }
      if (username.includes(":")) throw new Error("bad credential format: colons(:) are not allowed in username");
      auths.set(server, { auth: Buffer.from(`${username}:${password}`).toString("base64") });
      await save();
    },
    async delete(server) {
      const helper = getHelper(server);
      if (helper !== "") await runHelper(helper, "erase", server);
      else if (auths.delete(server)) await save();
    },
  };
}

async function loadConfig(configPath: string): Promise<StoreConfig> {
  let source: Buffer;
  try {
    source = await readFile(configPath);
  } catch (error) {
    if (!isMissingFile(error)) throw new Error(`failed to open config file at ${configPath}: ${errorMessage(error)}`, { cause: error });
    source = Buffer.alloc(0);
  }
  const isEmpty = source.toString().trim() === "";
  const content = (isEmpty ? {} : readField(`decode config file ${configPath}`, () => decodeJsonValue(parseGoJsonPrefix(source), rawMap)) ?? {}) as StoreConfig["content"];
  return {
    content,
    defaultHelper: (readField("unmarshal creds store field", () => decodeJsonValue(content.credsStore, goString)) ?? "") as string,
    helpers: (readField("unmarshal cred helpers field", () => decodeJsonValue(content.credHelpers, goStringMap)) ?? {}) as StoreConfig["helpers"],
    auths: new Map(Object.entries((readField("unmarshal auths field", () => decodeJsonValue(content.auths, rawMap)) ?? {}) as object)),
  };
}

function readField<T>(action: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new Error(`failed to ${action}: ${invalidFormat}: ${errorMessage(error)}`, { cause: error });
  }
}

function sortByKey(entries: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  return Object.fromEntries([...entries].sort(([left], [right]) => compareUtf8(left, right)));
}

const authType: GoStructType = {
  kind: "struct",
  name: "AuthConfig",
  type: "config.AuthConfig",
  fields: { auth: goString, identitytoken: goString, registrytoken: goString, username: goString, password: goString },
};

function readCredential(auths: ReadonlyMap<string, unknown>, server: string): RegistryCredential {
  const entry = auths.get(server) ?? [...auths].find(([address]) => getHostname(address) === server)?.[1];
  if (entry === undefined) return emptyCredential;
  const fields = readField("unmarshal auth field", () => decodeJsonValue(entry, authType)) as Partial<Record<string, string>> | undefined;
  const { auth = "", identitytoken: refreshToken = "", registrytoken: accessToken = "", username = "", password = "" } = fields ?? {};
  if (auth === "") return { username, password, refreshToken, accessToken };
  return { ...readField("decode auth field", () => decodeAuth(auth)), refreshToken, accessToken };
}

function decodeAuth(auth: string): Pick<RegistryCredential, "username" | "password"> {
  const encoded = auth.replace(/[\r\n]/gu, "");
  const invalidByte = /[^A-Za-z\d+/]/u.exec(encoded.replace(/={1,2}$/u, ""))?.index;
  if (invalidByte !== undefined || encoded.length % 4 !== 0) throw new Error(`illegal base64 data at input byte ${invalidByte ?? encoded.length - encoded.length % 4}`);
  const text = Buffer.from(encoded, "base64").toString();
  const colon = text.indexOf(":");
  if (colon < 0) throw new Error("the auth field does not conform the base64(username:password) format");
  return { username: text.slice(0, colon), password: text.slice(colon + 1) };
}

function getHostname(address: string): string {
  return address.replace(/^http:\/\//u, "").replace(/^https:\/\//u, "").replace(/\/.*$/su, "");
}

async function getFromHelper(helper: string, server: string): Promise<RegistryCredential> {
  let output: string;
  try {
    output = await runHelper(helper, "get", server);
  } catch (error) {
    if (errorMessage(error) === "credentials not found in native keychain") return emptyCredential;
    throw error;
  }
  const { Username = "", Secret = "" } = decodeJsonValue(parseGoJson(output), {
    kind: "struct", name: "dockerCredentials", type: "credentials.dockerCredentials", fields: { ServerURL: goString, Username: goString, Secret: goString },
  }) as Partial<Record<string, string>>;
  return Username === "<token>" ? { ...emptyCredential, refreshToken: Secret } : { ...emptyCredential, username: Username, password: Secret };
}

/** Runs a credential helper. It may ask the user something, so there is no time limit. */
async function runHelper(helper: string, action: "get" | "store" | "erase", input: string): Promise<string> {
  const program = `${helperPrefix}${helper}`;
  return new Promise((resolve, reject) => {
    const child = spawn(program, [action], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    const output: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
    child.stdin.on("error", () => {
      // The helper may stop before it has read everything.
    });
    child.once("error", (error) => {
      if (!hasErrorCode(error, "ENOENT")) return reject(error);
      reject(new Error(program === "docker-credential-desktop.exe"
        ? "credentials store is configured to `desktop.exe` but Docker Desktop seems not running"
        : `exec: ${quoteGoString(program)}: executable file not found in $PATH`));
    });
    child.once("close", (code, signal) => {
      const text = Buffer.concat(output).toString();
      if (code === 0) resolve(text);
      else reject(new Error(text.trim() || (code === null ? `signal: ${signal}` : `exit status ${code}`)));
    });
    child.stdin.end(input);
  });
}

/** Finds the credential helper of the system, which is used when nothing else is set up. */
async function detectHelper(): Promise<string> {
  const helpers: Partial<Record<NodeJS.Platform, string>> = { darwin: "osxkeychain", linux: "secretservice", win32: "wincred" };
  const helper = process.platform === "linux" && await isProgram("pass") ? "pass" : helpers[process.platform];
  return helper !== undefined && await isProgram(`${helperPrefix}${helper}`) ? helper : "";
}

async function isProgram(name: string): Promise<boolean> {
  const extensions = process.platform === "win32" ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  const candidates = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)
    .flatMap((directory) => extensions.map((extension) => path.join(directory, `${name}${extension}`)));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return true;
    } catch {
      // Look in the next directory.
    }
  }
  return false;
}

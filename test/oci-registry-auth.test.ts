import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import "./isolated-home.js";
import { loginOciRegistry, logoutOciRegistry } from "../src/registry/oci-registry.js";

const cliPath = fileURLToPath(new URL("../src/cli.js", import.meta.url));

test("registry login validates Basic credentials and logout removes the saved entry", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-registry-login-"));
  const registry = await startLoginRegistry("writer", "registry-secret");
  try {
    const configPath = path.join(root, "registry", "config.json");
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(configPath, JSON.stringify({ auths: { "other.example": { auth: "b3RoZXI6c2VjcmV0" } }, customField: "preserved" }));
    let output = "";
    await loginOciRegistry(registry.authority, "writer", "registry-secret", {
      registryConfig: configPath,
      plainHttp: true,
      onMessage: (message) => output += message,
    });
    assert.equal(output, "Login Succeeded\n");
    assert.deepEqual(registry.authorizationHeaders, [
      undefined,
      `Basic ${Buffer.from("writer:registry-secret").toString("base64")}`,
    ]);
    const config = JSON.parse(await readFile(configPath, "utf8")) as {
      readonly auths: Record<string, { readonly auth?: string }>;
      readonly customField: string;
    };
    assert.equal(config.auths[registry.authority]?.auth, Buffer.from("writer:registry-secret").toString("base64"));
    assert.equal(config.customField, "preserved");

    output = "";
    await logoutOciRegistry(registry.authority, {
      registryConfig: configPath,
      onMessage: (message) => output += message,
    });
    assert.equal(output, `Removing login credentials for ${registry.authority}\n`);
    const loggedOutConfig = JSON.parse(await readFile(configPath, "utf8")) as {
      readonly auths: Record<string, unknown>;
      readonly customField: string;
    };
    assert.deepEqual(Object.keys(loggedOutConfig.auths), ["other.example"]);
    assert.equal(loggedOutConfig.customField, "preserved");
    const afterFirstLogout = await readFile(configPath, "utf8");
    await logoutOciRegistry(registry.authority, { registryConfig: configPath });
    assert.equal(await readFile(configPath, "utf8"), afterFirstLogout);
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("registry CLI reads login passwords from stdin and accepts registry config paths", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-registry-cli-"));
  const registry = await startLoginRegistry("writer", "stdin-secret");
  try {
    const configPath = path.join(root, "config.json");
    const result = await runNode([
      cliPath,
      "registry",
      "login",
      registry.authority,
      "--username", "writer",
      "--password-stdin",
      "--plain-http",
      "--registry-config", configPath,
    ], process.env, "stdin-secret\n");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "Login Succeeded\n");
    assert.equal(registry.authorizationHeaders.at(-1), `Basic ${Buffer.from("writer:stdin-secret").toString("base64")}`);

    const directPasswordLogin = await runNode([
      cliPath,
      "registry",
      "login",
      registry.authority,
      "--username", "writer",
      "--password", "stdin-secret",
      "--plain-http",
      "--registry-config", configPath,
    ], process.env);
    assert.equal(directPasswordLogin.status, 0, directPasswordLogin.stderr);
    assert.equal(directPasswordLogin.stderr, 'level=WARN msg="using --password via the CLI is insecure. Use --password-stdin"\n');

    const logout = await runNode([
      cliPath,
      "registry",
      "logout",
      registry.authority,
      "--registry-config", configPath,
    ], process.env);
    assert.equal(logout.status, 0, logout.stderr);
    assert.equal(logout.stdout, `Removing login credentials for ${registry.authority}\n`);
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("registry login requests a Bearer token without adding a repository scope to the registry ping", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-registry-bearer-login-"));
  const registry = await startBearerLoginRegistry("writer", "bearer-secret");
  try {
    const configPath = path.join(root, "config.json");
    await loginOciRegistry(registry.authority, "writer", "bearer-secret", { registryConfig: configPath, plainHttp: true });
    // Like Helm, login first asks for a token with a POST request, which this registry does not support.
    assert.equal(registry.tokenRequests, 2);
    assert.equal(registry.tokenScopes[0], null);
    const config = JSON.parse(await readFile(configPath, "utf8")) as {
      readonly auths: Record<string, { readonly auth?: string }>;
    };
    assert.equal(config.auths[registry.authority]?.auth, Buffer.from("writer:bearer-secret").toString("base64"));
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("registry login and logout use configured credential helpers", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-registry-helper-"));
  const registry = await startLoginRegistry("writer", "helper-secret");
  try {
    const helperDirectory = path.join(root, "helpers");
    await mkdir(helperDirectory);
    const helperPath = path.join(helperDirectory, "docker-credential-test");
    const helperStatePath = path.join(root, "helper-state.json");
    await writeFile(helperPath, `#!${process.execPath}\n` +
      `const fs=require('node:fs');let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{if(process.argv[2]==='store')fs.writeFileSync(${JSON.stringify(helperStatePath)},input);if(process.argv[2]==='erase')fs.writeFileSync(${JSON.stringify(helperStatePath)},'erased:'+input);if(process.argv[2]==='get')process.stdout.write(JSON.stringify({ServerURL:input,Username:'writer',Secret:'helper-secret'}));});\n`);
    await chmod(helperPath, 0o755);
    const configPath = path.join(root, "config.json");
    await writeFile(configPath, JSON.stringify({ credHelpers: { [registry.authority]: "test" } }));
    const previousPath = process.env.PATH;
    process.env.PATH = helperDirectory;
    try {
      await loginOciRegistry(registry.authority, "writer", "helper-secret", { registryConfig: configPath, plainHttp: true });
      assert.deepEqual(JSON.parse(await readFile(helperStatePath, "utf8")), {
        ServerURL: registry.authority,
        Username: "writer",
        Secret: "helper-secret",
      });
      const configAfterLogin = JSON.parse(await readFile(configPath, "utf8")) as Record<string, unknown>;
      assert.equal(Object.hasOwn(configAfterLogin, "auths"), false);

      await logoutOciRegistry(registry.authority, { registryConfig: configPath });
      assert.equal(await readFile(helperStatePath, "utf8"), `erased:${registry.authority}`);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

test("registry login detects and records the platform credential helper", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "helm-typescript-registry-default-helper-"));
  const registry = await startLoginRegistry("writer", "native-secret");
  try {
    const helperDirectory = path.join(root, "helpers");
    await mkdir(helperDirectory);
    const helperPath = path.join(helperDirectory, "docker-credential-pass");
    const helperStatePath = path.join(root, "helper-state.json");
    await writeFile(helperPath, `#!${process.execPath}\n` +
      `const fs=require('node:fs');let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>{if(process.argv[2]==='store')fs.writeFileSync(${JSON.stringify(helperStatePath)},input);if(process.argv[2]==='erase')fs.writeFileSync(${JSON.stringify(helperStatePath)},'erased:'+input);});\n`);
    await chmod(helperPath, 0o755);
    // Helm uses this helper only when the "pass" program is installed too.
    await writeFile(path.join(helperDirectory, "pass"), "", { mode: 0o755 });
    const configPath = path.join(root, "config.json");
    const previousPath = process.env.PATH;
    process.env.PATH = helperDirectory;
    try {
      await loginOciRegistry(registry.authority, "writer", "native-secret", { registryConfig: configPath, plainHttp: true });
      const config = JSON.parse(await readFile(configPath, "utf8")) as {
        readonly auths: Record<string, unknown>;
        readonly credsStore: string;
      };
      assert.equal(config.credsStore, "pass");
      assert.deepEqual(config.auths, {});
      assert.deepEqual(JSON.parse(await readFile(helperStatePath, "utf8")), {
        ServerURL: registry.authority,
        Username: "writer",
        Secret: "native-secret",
      });

      await logoutOciRegistry(registry.authority, { registryConfig: configPath });
      assert.equal(await readFile(helperStatePath, "utf8"), `erased:${registry.authority}`);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  } finally {
    await close(registry.server);
    await rm(root, { recursive: true, force: true });
  }
});

interface LoginRegistry {
  readonly server: Server;
  readonly authority: string;
  readonly authorizationHeaders: (string | undefined)[];
}

interface BearerLoginRegistry {
  readonly server: Server;
  readonly authority: string;
  readonly tokenScopes: (string | null)[];
  readonly tokenRequests: number;
}

async function startBearerLoginRegistry(username: string, password: string): Promise<BearerLoginRegistry> {
  let baseUrl = "";
  let tokenRequests = 0;
  const tokenScopes: (string | null)[] = [];
  const expectedBasic = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const server = createServer((request, response) => {
    const requestUrl = new URL(request.url ?? "/", baseUrl || "http://127.0.0.1");
    if (requestUrl.pathname === "/token") {
      tokenRequests += 1;
      tokenScopes.push(requestUrl.searchParams.get("scope"));
      if (request.headers.authorization !== expectedBasic) {
        response.writeHead(401).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ token: "login-token" }));
      return;
    }
    if (requestUrl.pathname !== "/v2/") {
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== "Bearer login-token") {
      response.writeHead(401, {
        "www-authenticate": `Bearer realm="${baseUrl}/token",service="login-registry"`,
      }).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ "docker-distribution-api-version": "registry/2.0" }));
  });
  const address = await new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const bound = server.address();
      if (!bound || typeof bound === "string") reject(new Error("server did not bind to a TCP port"));
      else resolve(`http://127.0.0.1:${bound.port}`);
    });
  });
  baseUrl = address;
  return {
    server,
    authority: new URL(address).host,
    tokenScopes,
    get tokenRequests() { return tokenRequests; },
  };
}

async function startLoginRegistry(username: string, password: string): Promise<LoginRegistry> {
  let baseUrl = "";
  const authorizationHeaders: (string | undefined)[] = [];
  const expected = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const server = createServer((request, response) => {
    authorizationHeaders.push(request.headers.authorization);
    if (request.url !== "/v2/") {
      response.writeHead(404).end();
      return;
    }
    if (request.headers.authorization !== expected) {
      response.writeHead(401, { "www-authenticate": `Basic realm="${baseUrl}/auth"` }).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ "docker-distribution-api-version": "registry/2.0" }));
  });
  const address = await new Promise<string>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const bound = server.address();
      if (!bound || typeof bound === "string") reject(new Error("server did not bind to a TCP port"));
      else resolve(`http://127.0.0.1:${bound.port}`);
    });
  });
  baseUrl = address;
  return { server, authority: new URL(address).host, authorizationHeaders };
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function runNode(
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv,
  input?: string,
): Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, arguments_, { env: environment });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout += chunk);
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr += chunk);
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

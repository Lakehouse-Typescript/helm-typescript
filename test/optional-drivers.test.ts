import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { invokePluginGetter, KubernetesReleaseStorage } from "../src/index.js";

test("SQL storage and Extism plugins report how to install their drivers", async (t) => {
  const hooks = registerHooks({
    resolve(name, context, next) {
      if (name === "postgres" || name === "@extism/extism") {
        throw Object.assign(new Error(`Cannot find package '${name}'`), { code: "ERR_MODULE_NOT_FOUND" });
      }
      return next(name, context);
    },
  });
  t.after(() => hooks.deregister());
  const previous = process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
  t.after(() => {
    if (previous === undefined) delete process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
    else process.env.HELM_DRIVER_SQL_CONNECTION_STRING = previous;
  });
  process.env.HELM_DRIVER_SQL_CONNECTION_STRING = "postgres://127.0.0.1/fixture";
  const storage = new KubernetesReleaseStorage("sql");
  t.after(() => storage.close());
  await assert.rejects(storage.list({ namespace: "example" }), /npm install postgres/u);

  const pluginsDirectory = await mkdtemp(join(tmpdir(), "helm-optional-"));
  t.after(() => rm(pluginsDirectory, { recursive: true, force: true }));
  const path = join(pluginsDirectory, "fixture");
  await mkdir(path);
  await writeFile(join(path, "plugin.yaml"), [
    "apiVersion: v1", "name: fixture", "version: 1.0.0", "type: getter/v1",
    "runtime: extism/v1", "config:", "  protocols: [sample]",
    "runtimeConfig:", "  entryFuncName: helm_getter_main", "",
  ].join("\n"));
  await writeFile(join(path, "plugin.wasm"), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  await assert.rejects(invokePluginGetter("sample://example/chart", { pluginsDirectory }), /npm install @extism\/extism/u);
});

/**
 * Import this module first in a test file. It gives the tests, and the commands that they start, an empty Helm home
 * and no kubeconfig, so that they neither depend on nor change the settings, plugins, cached charts and clusters of
 * the person who runs them.
 */
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Only the storage integration test needs this setting. Keep it out of child processes.
export const testPostgresConnectionString = process.env.HELM_TEST_POSTGRES_CONNECTION_STRING;

for (const name of Object.keys(process.env)) {
  if (name.startsWith("HELM_") || name.startsWith("KUBERNETES_")) delete process.env[name];
}

const home = mkdtempSync(path.join(os.tmpdir(), "helm-typescript-home-"));
process.env.HELM_CACHE_HOME = path.join(home, "cache");
process.env.HELM_CONFIG_HOME = path.join(home, "config");
process.env.HELM_DATA_HOME = path.join(home, "data");
process.env.KUBECONFIG = path.join(home, "kubeconfig");
process.once("exit", () => rmSync(home, { recursive: true, force: true }));

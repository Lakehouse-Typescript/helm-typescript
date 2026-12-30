import type { Sql, TransactionSql } from "postgres";
import { ReleaseNotFoundError } from "../error-definitions.js";
import { errorMessage } from "../compat/go-errors.js";
import { loadOptionalDriver } from "../optional-driver.js";
import { isRecord } from "../record.js";
import { createStorageLabels, decodeReleaseRecord, encodeHelmReleaseRecord, helmReleaseStorageKey, getUserLabels, type HelmReleaseStorageRecord, type HelmStoredRelease } from "./release-record.js";
import type { ReleaseLabels, StorageDriver } from "./release-storage.js";

/** Keeps releases in the tables that Helm creates in a PostgreSQL database. */
export class SqlDriver implements StorageDriver {
  private client: Promise<Sql> | undefined;

  async query(labels: ReleaseLabels, namespace: string): Promise<readonly HelmStoredRelease[]> {
    return this.find(namespace, labels);
  }

  async get(key: string, namespace: string): Promise<HelmStoredRelease | undefined> {
    return (await this.find(namespace, { key })).at(0);
  }

  private async find(namespace: string, { key, name, status }: Readonly<Record<string, string | undefined>>): Promise<HelmStoredRelease[]> {
    const client = await this.getClient();
    const rows = await client`SELECT key, namespace, body FROM releases_v1 WHERE owner = 'helm'
      ${namespace === "" ? client`` : client`AND namespace = ${namespace}`}
      ${key === undefined ? client`` : client`AND key = ${key}`}
      ${name === undefined ? client`` : client`AND name = ${name}`}
      ${status === undefined ? client`` : client`AND status = ${status}`}`;
    if (rows.length === 0) return [];
    const labelRows = await client`SELECT releaseKey AS release_key, releaseNamespace AS release_namespace, key, value FROM custom_labels_v1
      ${namespace === "" ? client`` : client`WHERE releaseNamespace = ${namespace}`}`;
    return rows.flatMap((row) => {
      try {
        const release = decodeReleaseRecord(String(row.body));
        const userLabels = labelRows
          .filter((label) => label.release_key === row.key && label.release_namespace === row.namespace)
          .map((label) => [String(label.key), String(label.value)] as const);
        return [{
          ...release,
          namespace: release.namespace || String(row.namespace),
          labels: { ...getUserLabels(Object.fromEntries(userLabels)), name: release.name, owner: "helm", status: release.status, version: String(release.revision) },
        }];
      } catch {
        return [];
      }
    });
  }

  async create(release: HelmReleaseStorageRecord, namespace: string): Promise<void> {
    const client = await this.getClient();
    const { name, revision, status } = release;
    const key = helmReleaseStorageKey(name, revision);
    const createdAt = Number(createStorageLabels(release, "createdAt").createdAt);
    try {
      await client.begin(async (transaction) => {
        await transaction`INSERT INTO releases_v1 (key, type, body, name, namespace, version, status, owner, createdAt)
          VALUES (${key}, 'helm.sh/release.v1', ${encodeHelmReleaseRecord(release)}, ${name}, ${namespace}, ${revision}, ${status}, 'helm', ${createdAt})`;
        await insertLabels(transaction, key, namespace, release.labels);
      });
    } catch (error) {
      if (isRecord(error) && error.code === uniqueViolation) throw new Error("release: already exists", { cause: error });
      throw new Error(`create: failed to create: ${errorMessage(error)}`, { cause: error });
    }
  }

  async update(release: HelmReleaseStorageRecord, namespace: string): Promise<void> {
    const client = await this.getClient();
    const { name, revision, status } = release;
    const key = helmReleaseStorageKey(name, revision);
    const modifiedAt = Number(createStorageLabels(release, "modifiedAt").modifiedAt);
    try {
      await client.begin(async (transaction) => {
        const result = await transaction`UPDATE releases_v1
          SET body = ${encodeHelmReleaseRecord(release)}, name = ${name}, version = ${revision}, status = ${status}, owner = 'helm', modifiedAt = ${modifiedAt}
          WHERE key = ${key} AND namespace = ${namespace}`;
        if (result.count === 0) throw new ReleaseNotFoundError();
        await transaction`DELETE FROM custom_labels_v1 WHERE releaseKey = ${key} AND releaseNamespace = ${namespace}`;
        await insertLabels(transaction, key, namespace, release.labels);
      });
    } catch (error) {
      throw new Error(`update: failed to update: ${errorMessage(error)}`, { cause: error });
    }
  }

  async delete(key: string, namespace: string): Promise<void> {
    const client = await this.getClient();
    await client.begin(async (transaction) => {
      await transaction`DELETE FROM custom_labels_v1 WHERE releaseKey = ${key} AND releaseNamespace = ${namespace}`;
      const result = await transaction`DELETE FROM releases_v1 WHERE key = ${key} AND namespace = ${namespace}`;
      if (result.count === 0) throw new ReleaseNotFoundError();
    });
  }

  async close(): Promise<void> {
    const { client } = this;
    this.client = undefined;
    await (await client)?.end({ timeout: 5 });
  }

  private getClient(): Promise<Sql> {
    if (this.client === undefined) {
      const client = connect();
      this.client = client;
      client.catch(() => {
        if (this.client === client) this.client = undefined;
      });
    }
    return this.client;
  }
}

const uniqueViolation = "23505";

async function connect(): Promise<Sql> {
  const connectionString = process.env.HELM_DRIVER_SQL_CONNECTION_STRING;
  if (!connectionString) throw new Error("SQL release storage requires HELM_DRIVER_SQL_CONNECTION_STRING");
  const { default: postgres } = await loadOptionalDriver("postgres", "SQL release storage", import("postgres"));
  const client = postgres(connectionString, {
    max: 1,
    idle_timeout: 5,
    connect_timeout: 30,
    prepare: false,
    unref_sockets: true,
    onnotice: () => undefined,
  });
  try {
    await createTables(client);
  } catch (error) {
    await client.end({ timeout: 5 });
    throw new Error(`unable to instantiate SQL driver: ${errorMessage(error)}`, { cause: error });
  }
  return client;
}

/** Creates what Helm's own migrations create, and marks them as done. */
async function createTables(client: Sql): Promise<void> {
  await client.begin(async (transaction) => {
    await transaction`CREATE TABLE IF NOT EXISTS gorp_migrations (
      id VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMP WITH TIME ZONE NOT NULL
    )`;
    await transaction`CREATE TABLE IF NOT EXISTS releases_v1 (
      key VARCHAR(90),
      type VARCHAR(64) NOT NULL,
      body TEXT NOT NULL,
      name VARCHAR(64) NOT NULL,
      namespace VARCHAR(64) NOT NULL,
      version INTEGER NOT NULL,
      status TEXT NOT NULL,
      owner TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      modifiedAt INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (key, namespace)
    )`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_key_namespace_idx ON releases_v1 (key, namespace)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_version_idx ON releases_v1 (version)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_status_idx ON releases_v1 (status)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_owner_idx ON releases_v1 (owner)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_created_at_idx ON releases_v1 (createdAt)`;
    await transaction`CREATE INDEX IF NOT EXISTS releases_v1_modified_at_idx ON releases_v1 (modifiedAt)`;
    await transaction`GRANT ALL ON TABLE releases_v1 TO PUBLIC`;
    await transaction`ALTER TABLE releases_v1 ENABLE ROW LEVEL SECURITY`;
    await transaction`CREATE TABLE IF NOT EXISTS custom_labels_v1 (
      releaseKey VARCHAR(128),
      releaseNamespace VARCHAR(67),
      key VARCHAR(316),
      value VARCHAR(63)
    )`;
    await transaction`ALTER TABLE custom_labels_v1 ALTER COLUMN releaseKey TYPE VARCHAR(128)`;
    await transaction`CREATE INDEX IF NOT EXISTS custom_labels_v1_release_idx ON custom_labels_v1 (releaseKey, releaseNamespace)`;
    await transaction`GRANT ALL ON TABLE custom_labels_v1 TO PUBLIC`;
    await transaction`ALTER TABLE custom_labels_v1 ENABLE ROW LEVEL SECURITY`;
    await transaction`INSERT INTO gorp_migrations (id, applied_at)
      VALUES ('init', NOW()), ('custom_labels', NOW()) ON CONFLICT (id) DO NOTHING`;
  });
}

async function insertLabels(transaction: TransactionSql, key: string, namespace: string, labels: ReleaseLabels): Promise<void> {
  for (const [name, value] of Object.entries(getUserLabels(labels))) {
    await transaction`INSERT INTO custom_labels_v1 (releaseKey, releaseNamespace, key, value) VALUES (${key}, ${namespace}, ${name}, ${value})`;
  }
}

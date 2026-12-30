import { errorMessage } from "../compat/go-errors.js";
import { quoteGoString } from "../compat/go-quote.js";
import type { KubeVersion } from "./kube-version.js";
import { isNotFound, type KubernetesClient } from "./kubernetes-http.js";
import { isRecord } from "../record.js";
import { compareUtf8 } from "../string-order.js";

/** Where the API server keeps the objects of a kind. */
export interface ResourceMapping {
  readonly group: string;
  readonly version: string;
  readonly kind: string;
  /** The name of the kind in URLs, such as "deployments". */
  readonly resource: string;
  readonly isNamespaced: boolean;
}

/** The kinds that a cluster serves. */
export interface ApiListing {
  readonly groups: readonly ApiGroup[];
  /** The resources of each group and version, such as "apps/v1". */
  readonly resources: ReadonlyMap<string, readonly ApiResource[]>;
  /** The groups and versions that the cluster could not describe, with the reason. */
  readonly failures: ReadonlyMap<string, string>;
}

interface ApiGroup {
  readonly name: string;
  readonly preferredVersion: string;
  readonly versions: readonly string[];
}

interface ApiResource {
  readonly name: string;
  readonly kind: string;
  readonly isNamespaced: boolean;
}

/** The cluster doesn't know a kind. @internal */
export class UnknownKindError extends Error {
  constructor(group: string, kind: string, version?: string) {
    const place = version === undefined ? `group ${quoteGoString(group)}` : `version ${quoteGoString(joinGroupVersion(group, version))}`;
    super(`no matches for kind ${quoteGoString(kind)} in ${place}`);
    this.name = "UnknownKindError";
  }
}

const aggregatedList = "application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList,application/json";
const maxAttempts = 2;

export const joinGroupVersion = (group: string, version: string): string => group === "" ? version : `${group}/${version}`;

export function splitApiVersion(apiVersion: string): { readonly group: string; readonly version: string } {
  const slash = apiVersion.indexOf("/");
  return slash === -1 ? { group: "", version: apiVersion } : { group: apiVersion.slice(0, slash), version: apiVersion.slice(slash + 1) };
}

/** Finds out what a cluster can do. The answers are kept until `forget` is called. */
export class KubernetesDiscovery {
  private listing: Promise<ApiListing> | undefined;

  constructor(private readonly client: KubernetesClient, private readonly signal?: AbortSignal) {}

  async getServerVersion(): Promise<KubeVersion> {
    const { body } = await this.client.request({ path: "/version", ignoresErrorText: true, ...this.getSignal() });
    const { gitVersion = "", major = "", minor = "" } = (isRecord(body) ? body : {}) as { readonly gitVersion?: string; readonly major?: string; readonly minor?: string };
    return { version: gitVersion, major, minor };
  }

  /** Lists the kinds of the cluster. Groups that fail, such as those of a broken extension, only show up in `failures`. */
  getListing(): Promise<ApiListing> {
    if (this.listing === undefined) {
      const listing = this.load();
      this.listing = listing;
      listing.catch(() => {
        if (this.listing === listing) this.listing = undefined;
      });
    }
    return this.listing;
  }

  /** Lists the kinds of one group and version, even if the cluster leaves it out of its listing. */
  async getResources(groupVersion: string): Promise<readonly ApiResource[]> {
    return (await this.getListing()).resources.get(groupVersion) ?? this.loadResources(groupVersion);
  }

  /** Makes the next call ask the cluster again, for example after new kinds were installed. */
  forget(): void {
    this.listing = undefined;
  }

  /** Finds the resource for a kind, in the version that the cluster prefers unless one is given. */
  async findMapping(group: string, kind: string, version?: string): Promise<ResourceMapping> {
    const { groups, resources } = await this.getListing();
    for (const candidate of groups) {
      if (candidate.name !== group) continue;
      const { preferredVersion, versions } = candidate;
      const searched = version === undefined ? [preferredVersion, ...versions.filter((name) => name !== preferredVersion)] : versions.filter((name) => name === version);
      for (const name of searched) {
        const mapping = findResource(resources.get(joinGroupVersion(group, name)) ?? [], kind);
        if (mapping !== undefined) return { group, version: name, kind, ...mapping };
      }
    }
    throw new UnknownKindError(group, kind, version);
  }

  private async load(): Promise<ApiListing> {
    for (let attempt = 1; ; attempt += 1) {
      const listing = await this.loadOnce();
      if (listing.failures.size === 0 || attempt === maxAttempts) return listing;
    }
  }

  private async loadOnce(): Promise<ApiListing> {
    const [core, others] = await Promise.all([this.loadCore(), this.loadGroups()]);
    const groups = [...core.groups, ...others.groups];
    const resources = new Map([...core.resources, ...others.resources]);
    const failures = new Map([...core.failures, ...others.failures]);
    const missing = groups.flatMap(({ name, versions }) => versions.map((version) => joinGroupVersion(name, version))).filter((name) => !resources.has(name));
    await Promise.all(missing.map(async (groupVersion) => {
      try {
        resources.set(groupVersion, await this.loadResources(groupVersion));
      } catch (error) {
        this.signal?.throwIfAborted();
        failures.set(groupVersion, errorMessage(error));
      }
    }));
    return { groups, resources, failures };
  }

  private async loadCore(): Promise<ApiListing> {
    try {
      const { body } = await this.client.request({ path: "/api", accept: aggregatedList, ...this.getSignal() });
      if (isAggregated(body)) return readAggregatedList(body);
      const versions = (isRecord(body) && Array.isArray(body.versions) ? body.versions : []).map(String);
      return { ...emptyListing, groups: [{ name: "", preferredVersion: versions[0] ?? "", versions }] };
    } catch (error) {
      if (isNotFound(error)) return emptyListing;
      throw error;
    }
  }

  private async loadGroups(): Promise<ApiListing> {
    const { body } = await this.client.request({ path: "/apis", accept: aggregatedList, ...this.getSignal() });
    if (isAggregated(body)) return readAggregatedList(body);
    const { groups = [] } = (isRecord(body) ? body : {}) as { readonly groups?: readonly LegacyGroup[] | null };
    return {
      ...emptyListing,
      groups: (groups ?? []).map(({ name = "", versions, preferredVersion }) => ({
        name,
        preferredVersion: preferredVersion?.version ?? "",
        versions: (versions ?? []).map(({ version = "" }) => version),
      })),
    };
  }

  private async loadResources(groupVersion: string): Promise<readonly ApiResource[]> {
    try {
      const { body } = await this.client.request({ path: groupVersion === "v1" ? "/api/v1" : `/apis/${groupVersion}`, ...this.getSignal() });
      const { resources } = (isRecord(body) ? body : {}) as { readonly resources?: readonly { readonly name?: string; readonly kind?: string; readonly namespaced?: boolean }[] };
      return (resources ?? []).map(({ name = "", kind = "", namespaced = false }) => ({ name, kind, isNamespaced: namespaced }));
    } catch (error) {
      if (groupVersion === "v1" && isNotFound(error)) return [];
      throw error;
    }
  }

  private getSignal(): { readonly signal?: AbortSignal } {
    return this.signal === undefined ? {} : { signal: this.signal };
  }
}

/** The groups, versions and kinds of a cluster, as in `.Capabilities.APIVersions`. Undefined when it lists none. */
export function listApiVersions({ groups, resources }: ApiListing): readonly string[] | undefined {
  if (groups.length === 0 && resources.size === 0) return undefined;
  const names = new Set(groups.flatMap(({ name, versions }) => versions.map((version) => joinGroupVersion(name, version))));
  for (const [groupVersion, list] of resources) for (const { kind } of list) names.add(kind === "" ? groupVersion : `${groupVersion}/${kind}`);
  return [...names].sort(compareUtf8);
}

/** Explains which groups the cluster could not describe. Undefined when there are none. */
export function describeDiscoveryFailures({ failures }: ApiListing): string | undefined {
  if (failures.size === 0) return undefined;
  const problems = [...failures].map(([groupVersion, problem]) => `${groupVersion}: ${problem}`).sort(compareUtf8);
  return `unable to retrieve the complete list of server APIs: ${problems.join(", ")}`;
}

function findResource(resources: readonly ApiResource[], kind: string): Pick<ResourceMapping, "resource" | "isNamespaced"> | undefined {
  // Clusters also accept the lists of a kind, which are not resources of their own.
  if (kind === "List") return { resource: "lists", isNamespaced: false };
  for (const { name, kind: candidate, isNamespaced } of resources.toReversed()) {
    if (name.includes("/")) continue;
    if (candidate === kind || candidate.toLowerCase() === kind) return { resource: name, isNamespaced };
    if (`${candidate}List` === kind) return { resource: `${candidate.toLowerCase()}lists`, isNamespaced };
  }
  return undefined;
}

const emptyListing: ApiListing = { groups: [], resources: new Map(), failures: new Map() };

interface LegacyGroup {
  readonly name?: string;
  readonly preferredVersion?: { readonly version?: string };
  readonly versions?: readonly { readonly version?: string }[] | null;
}

// Newer clusters describe everything in one answer.

interface AggregatedList {
  readonly items?: readonly {
    readonly metadata?: { readonly name?: string };
    readonly versions?: readonly {
      readonly version?: string;
      readonly freshness?: string;
      readonly resources?: readonly AggregatedResource[];
    }[];
  }[];
}

interface AggregatedResource {
  readonly resource?: string;
  readonly responseKind?: { readonly kind?: string };
  readonly scope?: string;
  readonly subresources?: readonly { readonly subresource?: string; readonly responseKind?: { readonly kind?: string } }[];
}

function isAggregated(body: unknown): body is AggregatedList {
  return isRecord(body) && body.kind === "APIGroupDiscoveryList";
}

function readAggregatedList({ items = [] }: AggregatedList): ApiListing {
  const resources = new Map<string, readonly ApiResource[]>();
  const groups = items.map(({ metadata, versions = [] }) => {
    const name = metadata?.name ?? "";
    const known = versions.map(({ version = "", freshness, resources: list = [] }) => {
      // What the cluster remembers of an extension that gives no answer may be wrong. It is asked for separately.
      if (freshness !== "Stale") resources.set(joinGroupVersion(name, version), list.flatMap(readAggregatedResource));
      return version;
    });
    return { name, preferredVersion: known[0] ?? "", versions: known };
  });
  return { ...emptyListing, groups, resources };
}

function readAggregatedResource({ resource = "", responseKind, scope, subresources = [] }: AggregatedResource): ApiResource[] {
  const isNamespaced = scope === "Namespaced";
  return [
    ...(responseKind?.kind ? [{ name: resource, kind: responseKind.kind, isNamespaced }] : []),
    ...subresources.flatMap(({ subresource = "", responseKind: kind }) => kind?.kind ? [{ name: `${resource}/${subresource}`, kind: kind.kind, isNamespaced }] : []),
  ];
}

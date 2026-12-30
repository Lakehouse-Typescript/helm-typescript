import { getHelmEnvironment } from "../cli/environment.js";
import { errorMessage } from "../compat/go-errors.js";
import { HelmLog } from "../helm-log.js";
import type { KubeVersion } from "../kubernetes/kube-version.js";
import { describeDiscoveryFailures, listApiVersions, type ApiListing } from "../kubernetes/kubernetes-discovery.js";
import { getKubernetesClient } from "../kubernetes/kubernetes-http.js";
import { KubernetesObjects } from "../kubernetes/kubernetes-resources.js";
import type { HelmWaitStrategy } from "../kubernetes/kubernetes-wait.js";
import { ReleaseRecords } from "./release-records.js";
import type { HelmReleaseStorageOptions, WritableReleaseStorage } from "./release-storage.js";

/** What templates can find out about a cluster. */
export interface ClusterCapabilities {
  readonly kubeVersion: KubeVersion;
  /** Undefined when the cluster lists nothing. Then Helm's own list counts. */
  readonly apiVersions?: readonly string[];
}

/** The parts that work with a cluster have in common. */
export class ClusterSession {
  readonly namespace: string;
  readonly log: HelmLog;
  private cluster: { readonly objects: KubernetesObjects; version?: KubeVersion } | undefined;

  constructor(readonly options: HelmReleaseStorageOptions) {
    this.namespace = options.namespace ?? (getHelmEnvironment(options).HELM_NAMESPACE || "default");
    this.log = new HelmLog(options);
  }

  /** The connection is only set up when an action needs it. */
  get objects(): KubernetesObjects {
    return this.getCluster().objects;
  }

  async checkReachable(): Promise<void> {
    try {
      const cluster = this.getCluster();
      cluster.version = await cluster.objects.discovery.getServerVersion();
    } catch (error) {
      this.options.signal?.throwIfAborted();
      throw new Error(`kubernetes cluster unreachable: ${errorMessage(error)}`, { cause: error });
    }
  }

  async getCapabilities(): Promise<ClusterCapabilities> {
    const cluster = this.getCluster();
    if (cluster.version === undefined) await this.checkReachable();
    let listing: ApiListing;
    try {
      listing = await cluster.objects.discovery.getListing();
    } catch (error) {
      this.options.signal?.throwIfAborted();
      const prefix = "could not get apiVersions from Kubernetes";
      throw new Error(`${prefix}: ${prefix}: ${errorMessage(error)}`, { cause: error });
    }
    const failures = describeDiscoveryFailures(listing);
    if (failures !== undefined) {
      this.log.warn("the kubernetes server has an orphaned API service", ["error", failures]);
      this.log.warn("to fix this, kubectl delete apiservice <service-name>");
    }
    const apiVersions = listApiVersions(listing);
    return { kubeVersion: cluster.version as KubeVersion, ...(apiVersions === undefined ? {} : { apiVersions }) };
  }

  private getCluster(): { readonly objects: KubernetesObjects; version?: KubeVersion } {
    this.cluster ??= { objects: new KubernetesObjects(getKubernetesClient(this.options), this.options.signal) };
    return this.cluster;
  }
}

/** The parts that the actions on releases work with: the cluster, the stored releases and the log. */
export class ReleaseSession extends ClusterSession {
  readonly records: ReleaseRecords;

  constructor(options: HelmReleaseStorageOptions, readonly storage: WritableReleaseStorage) {
    super(options);
    this.records = new ReleaseRecords(storage, { ...options, namespace: this.namespace }, this.log);
  }

  /** Returns a session for cleaning up, which goes on after the caller has cancelled the action. */
  withoutSignal(): ReleaseSession {
    if (this.options.signal === undefined) return this;
    const { signal: _signal, ...options } = this.options;
    return new ReleaseSession({ ...options, namespace: this.namespace }, this.storage);
  }
}

/** Fails when the cluster gives no answer. */
export async function checkKubernetesClusterReachability(options: HelmReleaseStorageOptions = {}): Promise<void> {
  await new ClusterSession(options).checkReachable();
}

/** Waiting can be switched on, off, or done in a certain way. */
export type HelmWaitSetting = boolean | HelmWaitStrategy;

/** Cleaning up after a failure only makes sense for actions that wait for the result. */
export function resolveHelmWaitStrategy(wait: HelmWaitSetting = false, rollbackOnFailure = false): HelmWaitStrategy {
  if (typeof wait === "string") return wait === "hookOnly" && rollbackOnFailure ? "watcher" : wait;
  return wait || rollbackOnFailure ? "watcher" : "hookOnly";
}

export const defaultTimeout = 300_000;

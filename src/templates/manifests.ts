import { errorMessage } from "../compat/go-errors.js";
import path from "node:path";
import { decodeHelmYaml, goString, goStringMap, type GoType } from "../compat/encoding/go-decode.js";
import { formatHelmLog } from "../helm-log.js";
import { trimGoSpace, trimGoSpaceStart } from "../compat/go-string.js";
import { compareUtf8 } from "../string-order.js";

/*
 * Splits rendered templates into documents and sorts them into hooks and resources. This follows
 * Helm's pkg/release/v1/util package, and rendering, installs, upgrades and rollbacks all use it.
 */

export interface ManifestHead {
  readonly apiVersion?: string;
  readonly kind?: string;
  readonly metadata?: {
    readonly name?: string;
    readonly annotations?: Readonly<Record<string, string>>;
  };
}

/** One rendered resource that is not a hook. */
export interface RenderedManifest {
  /** The template that the document came from. */
  readonly source: string;
  readonly content: string;
  readonly head: ManifestHead;
}

/** One rendered hook, with the field names that Helm stores in a release. */
export interface RenderedHook extends Readonly<Record<string, unknown>> {
  readonly name: string;
  readonly kind: string;
  readonly path: string;
  readonly manifest: string;
  readonly events: readonly string[];
  readonly weight: number;
  readonly delete_policies: readonly string[];
  readonly output_log_policies: readonly string[];
}

export interface SortedManifests {
  readonly hooks: readonly RenderedHook[];
  readonly manifests: readonly RenderedManifest[];
}

export interface SortManifestsOptions {
  readonly onWarning?: (message: string) => void;
}

const manifestHeadType: GoType = {
  kind: "struct",
  name: "SimpleHead",
  type: "util.SimpleHead",
  fields: {
    apiVersion: goString,
    kind: goString,
    metadata: {
      kind: "struct",
      name: "",
      type: 'struct { Name string "json:\\"name\\""; Annotations map[string]string "json:\\"annotations\\"" }',
      fields: { name: goString, annotations: goStringMap },
    },
  },
};

const hookEvents: ReadonlyMap<string, string> = new Map([
  "pre-install", "post-install", "pre-delete", "post-delete", "pre-upgrade", "post-upgrade", "pre-rollback", "post-rollback", "test",
].map((event) => [event, event]).concat([["test-success", "test"]]) as [string, string][]);

const documentSeparator = /(?<![^\n])---[ \t]*/u;

/** Splits a stream of documents at each line that begins with three dashes, whatever follows them. */
export function splitManifests(source: string): string[] {
  return trimGoSpaceStart(source).split(documentSeparator)
    .map(trimGoSpaceStart)
    .filter((document) => document !== "");
}

export function parseManifestHead(document: string): ManifestHead {
  return (decodeHelmYaml(document, manifestHeadType) ?? {}) as ManifestHead;
}

/** Helm visits files by path, skipping partial templates. */
export function manifestFiles(files: ReadonlyMap<string, string>): [string, string][] {
  return [...files].filter(([source]) => !path.posix.basename(source).startsWith("_"))
    .sort(([left], [right]) => compareUtf8(left, right));
}

/**
 * Splits rendered files into resources and hooks, each in Helm's install order. Files whose name
 * starts with an underscore and empty documents are skipped, and so are hooks for unknown events.
 */
export function sortManifests(files: ReadonlyMap<string, string>, options: SortManifestsOptions = {}): SortedManifests {
  const hooks: RenderedHook[] = [];
  const manifests: RenderedManifest[] = [];
  for (const [source, content] of manifestFiles(files)) {
    for (const document of splitManifests(content)) {
      let head: ManifestHead;
      try {
        head = parseManifestHead(document);
      } catch (error) {
        throw new Error(`YAML parse error on ${source}: ${errorMessage(error)}`, { cause: error });
      }
      const annotations = head.metadata?.annotations ?? {};
      const hookTypes = getAnnotation(annotations, "helm.sh/hook");
      if (hookTypes === undefined) {
        manifests.push({ source, content: document, head });
        continue;
      }
      const events = hookTypes.split(",").map((event) => hookEvents.get(trimGoSpace(event).toLowerCase()));
      if (!events.every((event) => event !== undefined)) {
        (options.onWarning ?? ((message: string) => process.stderr.write(message)))(
          formatHelmLog("INFO", "skipping unknown hooks", [["hookTypes", hookTypes]]),
        );
        continue;
      }
      hooks.push({
        name: head.metadata?.name ?? "",
        kind: head.kind ?? "",
        path: source,
        manifest: document,
        events,
        weight: parseHookWeight(getAnnotation(annotations, "helm.sh/hook-weight") ?? ""),
        delete_policies: annotationValues(annotations, "helm.sh/hook-delete-policy"),
        output_log_policies: annotationValues(annotations, "helm.sh/hook-output-log-policy"),
      });
    }
  }
  return {
    hooks: sortByKind(hooks, (hook) => hook.kind, installRank),
    manifests: sortByKind(manifests, (manifest) => manifest.head.kind ?? "", installRank),
  };
}

/** Formats one document the way Helm prints and stores it. */
export function formatManifest(source: string, content: string): string {
  return `---\n# Source: ${source}\n${content}\n`;
}

function getAnnotation(annotations: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.hasOwn(annotations, name) ? annotations[name] : undefined;
}

function annotationValues(annotations: Readonly<Record<string, string>>, name: string): string[] {
  return getAnnotation(annotations, name)?.split(",").map((value) => trimGoSpace(value).toLowerCase()) ?? [];
}

/** Go's strconv.Atoi, with 0 for anything that is not a plain 64-bit integer. */
function parseHookWeight(value: string): number {
  if (!/^[+-]?[0-9]+$/u.test(value)) return 0;
  const weight = BigInt(value.replace(/^\+/u, ""));
  return weight >= -(2n ** 63n) && weight < 2n ** 63n ? Number(weight) : 0;
}

const installOrder = [
  "PriorityClass", "Namespace", "NetworkPolicy", "ResourceQuota", "LimitRange", "PodSecurityPolicy",
  "PodDisruptionBudget", "ServiceAccount", "Secret", "SecretList", "ConfigMap", "StorageClass",
  "PersistentVolume", "PersistentVolumeClaim", "CustomResourceDefinition", "ClusterRole", "ClusterRoleList",
  "ClusterRoleBinding", "ClusterRoleBindingList", "Role", "RoleList", "RoleBinding", "RoleBindingList",
  "Service", "DaemonSet", "Pod", "ReplicationController", "ReplicaSet", "Deployment", "HorizontalPodAutoscaler",
  "StatefulSet", "Job", "CronJob", "IngressClass", "Ingress", "APIService", "MutatingWebhookConfiguration",
  "ValidatingWebhookConfiguration",
];

const uninstallOrder = [
  "ValidatingWebhookConfiguration", "MutatingWebhookConfiguration", "APIService", "Ingress", "IngressClass",
  "Service", "CronJob", "Job", "StatefulSet", "HorizontalPodAutoscaler", "Deployment", "ReplicaSet",
  "ReplicationController", "Pod", "DaemonSet", "RoleBindingList", "RoleBinding", "RoleList", "Role",
  "ClusterRoleBindingList", "ClusterRoleBinding", "ClusterRoleList", "ClusterRole", "CustomResourceDefinition",
  "PersistentVolumeClaim", "PersistentVolume", "StorageClass", "ConfigMap", "SecretList", "Secret",
  "ServiceAccount", "PodDisruptionBudget", "PodSecurityPolicy", "LimitRange", "ResourceQuota", "NetworkPolicy",
  "Namespace", "PriorityClass",
];

export const installRank: ReadonlyMap<string, number> = new Map(installOrder.map((kind, index) => [kind, index]));
export const uninstallRank: ReadonlyMap<string, number> = new Map(uninstallOrder.map((kind, index) => [kind, index]));

/** Sorts by kind and keeps the order within a kind. Unknown kinds come last, in alphabetical order. */
export function sortByKind<T>(items: readonly T[], kindOf: (item: T) => string, ranks: ReadonlyMap<string, number>): T[] {
  return [...items].sort((left, right) => {
    const leftKind = kindOf(left);
    const rightKind = kindOf(right);
    const leftRank = ranks.get(leftKind);
    const rightRank = ranks.get(rightKind);
    if (leftRank === undefined && rightRank === undefined) return compareUtf8(leftKind, rightKind);
    return (leftRank ?? ranks.size) - (rightRank ?? ranks.size);
  });
}

import type { FakeObject, FakeRequest, JsonObject, Refusal } from "./fake-cluster.js";
import type { Scenario } from "./release-scenario-runner.js";

/* What helm-typescript has to do like Helm. scripts/record-release-scenarios.mjs records these scenarios with the real Helm. */

type Files = Readonly<Record<string, string>>;

function chart(templates: Files, { values = { a: "1" }, metadata = {}, files = {} }: { values?: JsonObject; metadata?: JsonObject; files?: Files } = {}): Files {
  return {
    "web/Chart.yaml": JSON.stringify({ apiVersion: "v2", name: "web", version: "1.2.3", appVersion: "9", ...metadata }),
    "web/values.yaml": JSON.stringify(values),
    ...Object.fromEntries(Object.entries({ ...files, ...Object.fromEntries(Object.entries(templates).map(([name, text]) => [`templates/${name}`, text])) }).map(([name, text]) => [`web/${name}`, text])),
  };
}

const configMap = (name: string, data = "{a: '{{ .Values.a }}'}", metadata = ""): string => `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\n${metadata}data: ${data}\n`;

const deployment = (name = "web"): string => `apiVersion: apps/v1
kind: Deployment
metadata: {name: ${name}}
spec:
  replicas: {{ .Values.replicas | default 1 }}
  selector: {matchLabels: {app: ${name}}}
  template:
    metadata: {labels: {app: ${name}}}
    spec: {containers: [{name: app, image: "app:{{ .Values.tag | default "1" }}"}]}
`;

const podSpec = "{restartPolicy: Never, containers: [{name: main, image: img}]}";
const bodies = { Job: `spec: {template: {spec: ${podSpec}}}`, Pod: `spec: ${podSpec}`, ConfigMap: "data: {a: b}" };

interface HookOptions {
  readonly kind?: keyof typeof bodies;
  readonly weight?: number;
  readonly policy?: string;
  readonly logs?: string;
}

function hook(name: string, events: string, { kind = "Job", weight, policy, logs }: HookOptions = {}): string {
  const annotations = [
    `hook: ${events}`, ...(weight === undefined ? [] : [`hook-weight: "${weight}"`]), ...(policy === undefined ? [] : [`hook-delete-policy: ${policy}`]),
    ...(logs === undefined ? [] : [`hook-output-log-policy: ${logs}`]),
  ].map((text) => `    helm.sh/${text}\n`).join("");
  return `apiVersion: ${kind === "Job" ? "batch/v1" : "v1"}\nkind: ${kind}\nmetadata:\n  name: ${name}\n  annotations:\n${annotations}${bodies[kind]}\n`;
}

const customKind = (plural: string, kind: string): string => `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata: {name: ${plural}.example.com}
spec:
  group: example.com
  scope: Namespaced
  names: {plural: ${plural}, singular: ${kind.toLowerCase()}, kind: ${kind}, listKind: ${kind}List}
  versions: [{name: v1, served: true, storage: true, schema: {openAPIV3Schema: {type: object, x-kubernetes-preserve-unknown-fields: true}}}]
`;

const service = "apiVersion: v1\nkind: Service\nmetadata: {name: web}\nspec: {ports: [{port: 80}], selector: {app: web}}\n";
const keep = "  annotations: {helm.sh/resource-policy: keep}\n";

const basic = chart({ "cm.yaml": configMap("one"), "deploy.yaml": deployment(), "svc.yaml": service, "NOTES.txt": "Hello {{ .Release.Name }} rev {{ .Release.Revision }}\n" });
const simple = chart({ "cm.yaml": configMap("one") });
const pair = chart({ "one.yaml": configMap("one"), "two.yaml": configMap("two") });
const workloads = chart({ "cm.yaml": configMap("one"), "deploy.yaml": deployment(), "job.yaml": `apiVersion: batch/v1\nkind: Job\nmetadata: {name: work}\n${bodies.Job}\n` });
const versioned = chart({
  "cm.yaml": configMap("one", '{a: x{{ if eq .Values.v "v1" }}, gone: "z"{{ end }}}'),
  "policy.yaml": "apiVersion: networking.k8s.io/v1\nkind: NetworkPolicy\nmetadata: {name: web}\nspec:\n  podSelector: {}\n  ingress:\n  - from: [{podSelector: {matchLabels: {app: x}}}]\n    ports: [{port: 80, protocol: TCP}]\n",
  "scaler.yaml": "apiVersion: autoscaling/{{ .Values.v }}\nkind: HorizontalPodAutoscaler\nmetadata: {name: web}\nspec:\n  maxReplicas: 3\n  scaleTargetRef: {apiVersion: apps/v1, kind: Deployment, name: web}\n{{- if eq .Values.v \"v1\" }}\n  targetCPUUtilizationPercentage: 80\n{{- end }}\n",
}, { values: { v: "v1" } });
const withStuckOption = chart({ "cm.yaml": configMap("one"), "new.yaml": `{{ if .Values.new }}\n${configMap("new")}{{ end }}\n`, "deploy.yaml": deployment("{{ .Values.name }}") }, { values: { a: "1", name: "web" } });
const withSecret = chart({ "cm.yaml": configMap("one"), "secret.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: s}\nstringData: {p: q}\n", "hook.yaml": hook("hs", "pre-install", { kind: "ConfigMap" }), "NOTES.txt": "note" });
const custom = chart(
  { "thing.yaml": "apiVersion: example.com/v1\nkind: Thing\nmetadata: {name: t}\nspec: {list: [{a: {{ .Values.a }}}], known: {{ .Capabilities.APIVersions.Has \"example.com/v1/Thing\" }}}\n" },
  { values: { a: 1 }, files: { "crds/thing.yaml": customKind("things", "Thing"), "crds/others.yaml": `${customKind("others", "Other")}---\n${customKind("more", "More")}` } },
);
const hooks = chart({
  "cm.yaml": configMap("one"), "prepare.yaml": hook("prepare", "pre-install,pre-upgrade", { weight: 5 }),
  "early.yaml": hook("early", "pre-install", { weight: -5, policy: "hook-succeeded", logs: "hook-succeeded" }), "first.yaml": hook("first", "pre-install", { kind: "ConfigMap", weight: -9 }),
  "after.yaml": hook("after", "post-install,post-upgrade", { policy: "before-hook-creation,hook-succeeded" }),
  "pod.yaml": hook("pod", "post-install", { kind: "Pod", policy: "hook-succeeded", logs: "hook-succeeded,hook-failed" }),
  "bye.yaml": hook("bye", "pre-delete"), "gone.yaml": hook("gone", "post-delete", { policy: "hook-succeeded" }), "back.yaml": hook("back", "pre-rollback"),
});
const failingHook = (events: string, options: HookOptions = {}): Files =>
  chart({ "cm.yaml": configMap("one"), "good.yaml": hook("good", events, { weight: -1, policy: "hook-succeeded" }), "bad.yaml": hook("fail-it", events, options) });
const suite = (failing = false): Files => chart({
  "cm.yaml": configMap("one"), "tests/a.yaml": hook("test-a", "test", { kind: "Pod" }), "tests/b.yaml": hook(failing ? "test-fail" : "test-b", "test", { kind: "Pod", weight: 1, policy: failing ? "hook-failed" : "hook-succeeded" }),
  "tests/c.yaml": hook("test-c", "test", { weight: 3 }), "NOTES.txt": "x",
});
const withSubcharts: Files = {
  "web/Chart.yaml": `apiVersion: v2\nname: web\nversion: 1.0.0\ndescription: d\nmaintainers: [{name: m, email: e}]\nkeywords: [k]\nannotations: {b: c, a: d}
dependencies:\n- {name: sub, version: 1.x, repository: '', condition: sub.enabled, tags: [t]}\n- {name: sub, version: 1.x, repository: '', alias: other}\n`,
  "web/values.yaml": "sub: {enabled: true, x: 5}\nother: {y: 2}\nglobal: {g: 1}\n",
  "web/values.schema.json": '{"type":"object","properties":{"num":{"type":"integer"}}}',
  "web/README.md": "hi\n",
  "web/templates/cm.yaml": configMap("main", "{v: '{{ .Values.sub.x }}', schema: '{{ .Files.Get \"values.schema.json\" }}'}"),
  "web/templates/NOTES.txt": "parent",
  "web/charts/sub/Chart.yaml": "apiVersion: v2\nname: sub\nversion: 1.2.0\n",
  "web/charts/sub/values.yaml": "x: 1\ny: 1\n",
  "web/charts/sub/templates/cm.yaml": configMap("'{{ .Chart.Name }}'", "{x: '{{ .Values.x }}', y: '{{ .Values.y }}', g: '{{ .Values.global.g }}'}"),
};

const withNotesInSubchart: Files = {
  ...chart({ "cm.yaml": configMap("one"), "NOTES.txt": "parent of {{ .Release.Name }}\n" }, { metadata: { dependencies: [{ name: "sub", version: "1.0.0" }] } }),
  "web/charts/sub/Chart.yaml": "apiVersion: v2\nname: sub\nversion: 1.0.0\n",
  "web/charts/sub/templates/NOTES.txt": "{{ .Chart.Name }} of {{ .Release.Name }}\n",
};
const withLocalDependency: Files = {
  "web/Chart.yaml": "apiVersion: v2\nname: web\nversion: 1.0.0\ndependencies: [{name: dep, version: ^1.0.0, repository: 'file://../dep'}]\n",
  "dep/Chart.yaml": "apiVersion: v2\nname: dep\nversion: 1.2.0\n",
  "dep/values.yaml": "a: from the dependency\n",
  "dep/templates/cm.yaml": configMap("dep"),
};
/** A plugin that changes manifests, and shows its arguments. With "break" it returns text that is not a manifest. */
const postRenderer: Files = {
  "data/plugins/marker/plugin.yaml": `apiVersion: v1\nname: marker\nversion: 1.0.0\ntype: postrenderer/v1\nruntime: subprocess\nconfig: {}
runtimeConfig:\n  platformCommand:\n  - {command: sh, args: ["$HELM_PLUGIN_DIR/render.sh"]}\n`,
  "data/plugins/marker/render.sh": `case " $* " in
*" break "*) echo 'a: b: c' ;;
*" fail "*) exit 3 ;;
*) sed "s/a: '1'/a: 'changed'/"; echo "# marker $*" ;;
esac
`,
};

const install = ["install", "rel", "web"], upgrade = ["upgrade", "rel", "web"], rollback = ["rollback", "rel"], uninstall = ["uninstall", "rel"];
const history = ["history", "rel"], status = ["status", "rel"];

/** Objects with "fail" in their name fail, and those with "stuck" never become ready. */
function getOddStatus({ kind, metadata: { name, generation } }: FakeObject): JsonObject | undefined {
  if (name.includes("fail")) {
    return kind === "Job"
      ? { failed: 1, conditions: [{ type: "Failed", status: "True", reason: "BackoffLimitExceeded", message: "Job has reached the specified backoff limit" }] }
      : { phase: "Failed", containerStatuses: [{ name: "main", state: { terminated: { exitCode: 1, reason: "Error" } } }] };
  }
  if (!name.includes("stuck")) return undefined;
  return kind === "Job" ? { active: 1 } : { observedGeneration: generation, replicas: 1, updatedReplicas: 1, conditions: [] };
}

const refuse = (isRefused: (request: FakeRequest) => boolean, code: number, reason: string, message: string, details?: JsonObject) =>
  (request: FakeRequest): Refusal | undefined => isRefused(request) ? { code, reason, message, ...(details === undefined ? {} : { details }) } : undefined;
const forbid = (isRefused: (request: FakeRequest) => boolean, action: string) =>
  refuse(isRefused, 403, "Forbidden", `${action.split(" ").slice(1).join(" ")} is forbidden: User "me" cannot ${action} in the namespace "default"`);
const isReleaseRequest = ({ path }: FakeRequest): boolean => path.includes("/secrets");
const isChange = (path: string) => (request: FakeRequest): boolean => request.method === "PATCH" && request.path.includes(path);

const foreignConfigMap = (metadata: Partial<FakeObject["metadata"]> = {}): FakeObject => ({ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "one", namespace: "default", ...metadata }, data: { a: "old", z: "keep" } });
const ownedBy = (release: string): Partial<FakeObject["metadata"]> => ({
  labels: { "app.kubernetes.io/managed-by": "Helm" }, annotations: { "meta.helm.sh/release-name": release, "meta.helm.sh/release-namespace": "default" },
});
const badValue = (text: string): string[] => ["--set-string", `text=${text}`];

export const scenarios: Readonly<Record<string, Scenario>> = {
  "a release from start to end": { files: basic, steps: [
    install, status, ["list"], ["get", "all", "rel"], history, [...upgrade, "--set", "a=2,tag=5"], upgrade, [...rollback, "1"], rollback, history, uninstall, ["list", "-a"],
  ] },
  "client-side apply": { files: basic, steps: [
    [...install, "--server-side=false"], [...upgrade, "--set", "a=2,tag=5"], [...upgrade, "--set", "a=3", "--server-side=true"], [...rollback, "1"], [...uninstall, "--keep-history"],
  ] },
  "a name that is in use": { files: basic, steps: [install, install, [...install, "--replace"]] },
  "upgrade --install": { files: basic, steps: [["upgrade", "-i", "rel", "web"], ["upgrade", "-i", "rel", "web", "--set", "a=2"]] },

  "hooks": { files: hooks, steps: [install, [...upgrade, "--set", "a=2"], rollback, ["get", "hooks", "rel"], status, uninstall] },
  "hooks with client-side apply": { files: hooks, steps: [[...install, "--server-side=false"], [...upgrade, "--set", "a=2"], uninstall] },
  "no hooks": { files: hooks, steps: [install, upgrade, rollback, uninstall].map((args) => [...args, "--no-hooks"]) },
  "a hook fails before an installation": { files: failingHook("pre-install"), cluster: { getStatus: getOddStatus }, steps: [install, status, ["list", "-a"], install, [...upgrade, "--no-hooks"]] },
  "a hook that is deleted when it fails": { files: failingHook("pre-install", { policy: "hook-failed", logs: "hook-failed" }), cluster: { getStatus: getOddStatus }, steps: [install] },
  "a hook fails after an installation": { files: failingHook("post-install"), cluster: { getStatus: getOddStatus }, steps: [install, uninstall] },
  "a hook fails after an upgrade": { files: failingHook("post-upgrade"), cluster: { getStatus: getOddStatus }, steps: [install, [...upgrade, "--set", "a=2"], history, [...rollback, "1"]] },
  "a hook fails before an upgrade": { files: failingHook("pre-upgrade"), cluster: { getStatus: getOddStatus }, steps: [install, [...upgrade, "--set", "a=2"], [...upgrade, "--set", "a=3", "--rollback-on-failure"], history] },
  "a hook fails when a release is deleted": { files: failingHook("pre-delete"), cluster: { getStatus: getOddStatus }, steps: [install, uninstall, status, [...uninstall, "--no-hooks"]] },
  "a hook fails after a release is deleted": { files: failingHook("post-delete"), cluster: { getStatus: getOddStatus }, steps: [install, uninstall, status] },
  "a hook fails with rollback on failure": { files: failingHook("pre-install"), cluster: { getStatus: getOddStatus }, steps: [[...install, "--rollback-on-failure"], ["list", "-a"]] },
  "hooks that never end": { files: chart({ "cm.yaml": configMap("one"), "hook.yaml": hook("stuck", "pre-install,test,pre-delete") }), cluster: { getStatus: getOddStatus }, steps: [
    [...install, "--timeout", "1s"], history, [...uninstall, "--timeout", "1s"], [...uninstall, "--no-hooks"],
  ] },

  "definitions of kinds": { files: custom, steps: [install, ["get", "manifest", "rel"], uninstall, install, [...upgrade, "--set", "a=2"]] },
  "definitions of kinds with client-side apply": { files: custom, steps: [[...install, "--server-side=false"], [...upgrade, "--set", "a=2"]] },
  "definitions of kinds in a dry run": { files: custom, steps: [
    [...install, "--skip-crds"], [...install, "--dry-run=server"], [...install, "--dry-run=client"], ["template", "web", "--include-crds"], ["template", "rel", "web", "--dry-run=server"],
  ] },
  "aggregated discovery": { files: custom, cluster: { aggregatedDiscovery: true }, steps: [install, status, [...upgrade, "--set", "a=2"]] },

  "an object that exists already": { files: simple, cluster: { objects: [foreignConfigMap()] }, steps: [install, [...install, "--take-ownership"], ["get", "manifest", "rel"], uninstall] },
  "an object of another release": { files: simple, cluster: { objects: [foreignConfigMap(ownedBy("other"))] }, steps: [
    install, [...install, "--take-ownership", "--server-side=false"], [...upgrade, "--server-side=false", "--set", "a=9"],
  ] },
  "an object that the release may adopt": { files: simple, cluster: { objects: [foreignConfigMap(ownedBy("rel"))] }, steps: [install, upgrade] },
  "force": { files: simple, steps: [
    [...install, "--server-side=false"], [...upgrade, "--force-replace", "--set", "a=2"], [...upgrade, "--force-conflicts", "--server-side=true", "--set", "a=3"], [...upgrade, "--set", "a=4"],
    [...rollback, "1", "--force-replace"], [...upgrade, "--force-conflicts", "--force-replace"],
  ] },

  "wait": { files: workloads, cluster: { statusDelayMs: 200 }, steps: [[...install, "--wait"], [...upgrade, "--wait", "--wait-for-jobs", "--set", "a=2,tag=7"], [...rollback, "--wait"], [...uninstall, "--wait"]] },
  "wait in the old way": { files: basic, cluster: { statusDelayMs: 200, deleteDelayMs: 200 }, steps: [[...install, "--wait=hookOnly"], [...uninstall, "--wait=legacy"]] },
  "wait in an unknown way": { files: simple, steps: [[...install, "--wait=nope"]] },
  "waiting takes too long": { files: withStuckOption, cluster: { getStatus: getOddStatus }, steps: [
    [...install, "--wait", "--timeout", "1s", "--set", "name=stuck"], status, history, [...install, "--replace", "--rollback-on-failure", "--timeout", "1s", "--set", "name=stuck"], ["list", "-a"],
  ] },
  "waiting takes too long in the old way": { files: withStuckOption, cluster: { getStatus: getOddStatus }, steps: [[...install, "--wait=legacy", "--timeout", "2s", "--set", "name=stuck"]] },
  "an upgrade that is rolled back": { files: withStuckOption, cluster: { getStatus: getOddStatus }, steps: [
    install, [...upgrade, "--rollback-on-failure", "--timeout", "1s", "--set", "name=stuck,new=1"], history, ["get", "manifest", "rel"],
  ] },
  "an upgrade that cleans up": { files: withStuckOption, cluster: { getStatus: getOddStatus }, steps: [
    install, [...upgrade, "--cleanup-on-fail", "--wait", "--timeout", "1s", "--set", "name=stuck,new=1"], history, [...upgrade, "--set", "a=8"],
  ] },
  "an interrupted installation": { files: withStuckOption, cluster: { getStatus: getOddStatus }, steps: [
    { args: [...install, "--wait", "--set", "name=stuck"], interruptAfter: isChange("/deployments/") }, history,
  ] },
  "an interrupted installation with rollback on failure": { files: withStuckOption, cluster: { getStatus: getOddStatus }, steps: [
    { args: [...install, "--rollback-on-failure", "--set", "name=stuck"], interruptAfter: isChange("/deployments/") }, ["list", "-a"],
  ] },
  "an interrupted hook": { files: chart({ "cm.yaml": configMap("one"), "hook.yaml": hook("stuck", "pre-install") }), cluster: { getStatus: getOddStatus }, steps: [{ args: install, interruptAfter: isChange("/jobs/") }, history] },
  "an interrupted upgrade": { files: withStuckOption, cluster: { getStatus: getOddStatus }, steps: [
    install, { args: [...upgrade, "--wait", "--set", "name=stuck"], interruptAfter: isChange("/deployments/stuck") }, history,
    { args: [...upgrade, "--rollback-on-failure", "--set", "name=stuck"], interruptAfter: isChange("/deployments/stuck") }, history,
  ] },

  "dry runs": { files: withSecret, steps: [
    [...install, "--dry-run=client"], [...install, "--dry-run=server"], [...install, "--dry-run"], [...install, "--dry-run=server", "--hide-secret", "-o", "yaml"], [...install, "--hide-secret"], install,
    [...upgrade, "--dry-run=client", "--set", "a=2"], [...upgrade, "--dry-run=server", "--description", "words"], [...upgrade, "--dry-run=server", "--hide-secret", "-o", "json"],
    [...rollback, "1", "--dry-run=client"], [...uninstall, "--dry-run"], history,
  ] },
  "dry runs with old values": { files: simple, steps: [
    [...install, "--dry-run=1"], [...install, "--dry-run=true"], [...install, "--dry-run=none"], [...install, "--dry-run=maybe"], [...upgrade, "-i", "--dry-run=t"], [...upgrade, "--dry-run"], [...rollback, "--dry-run=f"],
    ["template", "web", "--dry-run=true"], ["template", "web", "--dry-run=false"], ["template", "web", "--dry-run=none"],
  ] },
  "flags that exclude each other": { files: simple, steps: [
    [...install, "--force-replace"], [...install, "--force-replace", "--force-conflicts"], [...install, "--force", "--server-side=false", "--dry-run=client"], [...install, "--hide-secret", "--dry-run=none"],
    [...upgrade, "--reuse-values", "--reset-values"], [...install, "--server-side=maybe"], ["install"], ["install", "a", "b", "c"], [...install, "-o", "nope"],
  ] },
  "output formats": { files: withSecret, steps: [
    [...install, "-o", "json", "--set", "x.y=1.50,b=true"], [...upgrade, "-o", "yaml", "--reset-values"], [...status, "-o", "yaml"], [...status, "-o", "json"], ["list", "-o", "json"], ["list", "-o", "yaml"],
    [...history, "-o", "json"], ["get", "values", "rel", "-o", "json"], ["get", "values", "rel", "-a"], ["get", "metadata", "rel"], ["get", "metadata", "rel", "-o", "json"], ["get", "metadata", "rel", "-o", "yaml"],
    ["get", "notes", "rel"], ["get", "values", "rel", "--revision", "1"], ["get", "all", "rel", "--revision", "7"],
  ] },
  "a chart with subcharts": { files: withSubcharts, steps: [
    install, ["get", "metadata", "rel"], ["get", "metadata", "rel", "-o", "yaml"], ["get", "values", "rel", "-a"], [...upgrade, "--set", "sub.enabled=false,num=7"], [...upgrade, "--set", "num=x"],
    [...upgrade, "--set", "num=x", "--skip-schema-validation"], status, [...rollback, "1"], ["get", "all", "rel"],
  ] },
  "a chart without values": { files: { "web/Chart.yaml": "apiVersion: v2\nname: web\nversion: 1.0.0\n", "web/templates/cm.yaml": configMap("one", "{a: b}") }, steps: [
    install, upgrade, ["get", "values", "rel"], ["get", "values", "rel", "-a"], ["get", "all", "rel"], ["list"],
  ] },
  "a chart without templates": { files: { "web/Chart.yaml": "apiVersion: v2\nname: web\nversion: 1.0.0\n" }, steps: [install, upgrade, ["get", "manifest", "rel"], rollback, uninstall, [...install, "--wait"]] },
  "a library chart": { files: chart({ "cm.yaml": configMap("one") }, { metadata: { type: "library" } }), steps: [install, ["template", "web"]] },
  "a deprecated chart": { files: chart({ "cm.yaml": configMap("one") }, { metadata: { deprecated: true } }), steps: [install, upgrade] },
  "notes": { files: chart({ "cm.yaml": configMap("one"), "NOTES.txt": "rev {{ .Release.Revision }}" }), steps: [
    install, ["get", "notes", "rel"], [...upgrade, "--hide-notes"], status, [...upgrade, "--description", "why not"], [...status, "--revision", "1"], [...status, "--revision", "x"], [...status, "--revision", "9"],
  ] },

  "notes of subcharts": { files: withNotesInSubchart, steps: [install, upgrade, ["get", "notes", "rel"], ["template", "web", "--render-subchart-notes"]] },
  "values from files and flags": { files: {
    ...chart({ "cm.yaml": configMap("one", "{{ toYaml .Values | nindent 2 }}") }, { values: { a: "1", list: ["x"], map: { k: "v", gone: "1" } } }),
    "first.yaml": "a: 2\nmap: {k: w, gone: null}\n", "second.yaml": "a: 3\nb: '4'\n", "text.txt": "from a file\n",
  }, steps: [
    [...install, "-f", "first.yaml", "-f", "second.yaml", "--set", "b=5,list[1]=y", "--set-string", "n=1", "--set-json", 'j={"x":[1,2.50]}', "--set-file", "t=text.txt", "--set-literal", "l=a,b=c"],
    ["get", "values", "rel"], ["get", "values", "rel", "-a", "-o", "json"], [...install, "-f", "missing.yaml"], [...install, "--set", "a.b.c"], [...install, "--set-json", "a={"], [...install, "--set", "list[x]=1"],
  ] },
  "a post-renderer": { files: { ...chart({ "cm.yaml": configMap("one"), "hook.yaml": hook("first", "pre-install", { kind: "ConfigMap" }) }), ...postRenderer }, steps: [
    [...install, "--post-renderer", "marker", "--post-renderer-args", "x", "--post-renderer-args", "y z"], ["get", "manifest", "rel"], ["get", "hooks", "rel"], [...upgrade, "--post-renderer", "marker"],
    ["template", "web", "--post-renderer-args", "before", "--post-renderer", "marker"], ["template", "web", "--post-renderer", "marker", "--show-only", "templates/cm.yaml"], ["template", "web", "--post-renderer-args", "alone"],
    [...upgrade, "--post-renderer", "marker", "--post-renderer-args", "break"], [...upgrade, "--post-renderer", "marker", "--post-renderer-args", "fail"], [...upgrade, "--post-renderer", "nope"],
    ["template", "web", "--post-renderer", "marker", "--post-renderer", "marker"],
  ] },
  "a dependency that is downloaded": { files: withLocalDependency, steps: [install, [...install, "--dependency-update"], ["get", "values", "rel", "-a"], upgrade, ["template", "web"]] },

  "a context with a namespace": { files: simple, steps: [
    [...install, "--create-namespace", "--kube-context", "preview"], ["list"], ["list", "--kube-context", "preview"], [...status, "--kube-context", "preview", "-n", "default"], ["template", "web", "--kube-context", "preview"],
  ] },
  "another user": { files: simple, steps: [
    [...install, "--kube-as-user", "someone", "--kube-as-group", "team:blue", "--kube-as-group", "team:green"], [...uninstall, "--kube-as-group", "alone"],
  ] },
  "namespaces": { files: simple, steps: [
    [...install, "-n", "other"], [...install, "-n", "other", "--create-namespace"], [...install, "-n", "other", "--create-namespace"], [...upgrade, "-n", "other"], ["list", "-A"], ["list"],
    ["list", "-n", "other", "-q"], status, ["upgrade", "-i", "two", "web", "-n", "third", "--create-namespace"], [...uninstall, "-n", "other"],
  ] },
  "values of the last revision": { files: simple, steps: [
    [...install, "--set", "a=5,b.c=1,b.d=2"], [...upgrade, "--set", "z=1"], [...upgrade, "--reuse-values", "--set", "b.c=3,b.d=null"], [...upgrade, "--reset-then-reuse-values", "--set", "q=4"], upgrade,
    [...upgrade, "--reset-values"], ["get", "values", "rel", "--revision", "3"], ["get", "values", "rel", "-a", "--revision", "4"], ["get", "values", "rel"], [...rollback, "3"], ["get", "values", "rel"],
  ] },
  "a limited history": { files: simple, steps: [
    install, upgrade, upgrade, [...upgrade, "--history-max", "2"], history, [...rollback, "3", "--history-max", "2"], [...history, "--max", "1"], [...rollback, "9"], [...rollback, "x"], ["rollback", "nope"],
  ] },
  "a history that is kept": { files: simple, steps: [
    install, upgrade, [...uninstall, "--keep-history", "--description", "bye bye"], status, ["list"], ["list", "--uninstalled"], history, upgrade, install, [...uninstall, "--keep-history"],
    ["upgrade", "-i", "rel", "web"], history, [...uninstall, "--keep-history"], [...install, "--replace"], [...uninstall, "--keep-history"], [...rollback, "1"], uninstall, uninstall, [...uninstall, "--ignore-not-found"],
  ] },
  "an object with a new API version": { files: versioned, steps: [install, [...upgrade, "--set", "v=v2"], rollback, uninstall] },
  "an object with a new API version, by the client": { files: versioned, steps: [[...install, "--server-side=false"], [...upgrade, "--set", "v=v2"], rollback, uninstall] },
  "objects that are kept": { files: chart({
    "cm.yaml": configMap("one"), "kept.yaml": configMap("kept", "{a: b}", keep), "more.yaml": `{{ if .Values.more }}\n${configMap("more", "{a: b}", keep)}---\n${configMap("less", "{a: b}")}{{ end }}\n`,
  }, { values: { a: "1", more: true } }), steps: [install, [...upgrade, "--set", "more=false"], upgrade, [...uninstall, "--dry-run"], uninstall] },
  "deleting without waiting for dependents": { files: workloads, steps: [
    install, [...uninstall, "--cascade", "foreground"], install, [...uninstall, "--cascade", "orphan"], ["uninstall", "a", "--cascade", "x"], ["uninstall", "a", "b"],
  ] },

  "tests": { files: suite(), steps: [install, ["test", "rel"], ["test", "rel", "--logs"], status, ["test", "nope"]] },
  "a test that fails": { files: suite(true), cluster: { getStatus: getOddStatus }, steps: [install, ["test", "rel", "--logs"], status] },

  "lookup": { files: chart({ "cm.yaml": configMap("one", `
  found: '{{ (lookup "v1" "ConfigMap" "default" "old").data }}'
  none: '{{ lookup "v1" "ConfigMap" "default" "nope" }}'
  all: '{{ len (lookup "v1" "ConfigMap" "" "").items }}'
  generation: '{{ add 1 (lookup "v1" "ConfigMap" "default" "old").metadata.generation }}'`) }), cluster: { objects: [{ apiVersion: "v1", kind: "ConfigMap", metadata: { name: "old", namespace: "default" }, data: { k: "v" } }] }, steps: [
    install, ["get", "manifest", "rel"], ["template", "web", "--dry-run=server"], ["template", "web"], [...upgrade, "--dry-run=client"],
  ] },
  "lookup of an unknown kind": { files: chart({ "cm.yaml": configMap("one", "{a: '{{ lookup \"none.io/v1\" \"Foo\" \"\" \"\" }}'}") }), steps: [install] },
  "capabilities": { files: chart({ "cm.yaml": configMap("one", `
  version: '{{ .Capabilities.KubeVersion }}'
  minor: '{{ .Capabilities.KubeVersion.Minor }}'
  jobs: '{{ .Capabilities.APIVersions.Has "batch/v1/Job" }}'
  other: '{{ .Capabilities.APIVersions.Has "batch/v2" }}'
  install: '{{ .Release.IsInstall }}'`) }, { metadata: { kubeVersion: ">=1.30.0" } }), cluster: { version: "v1.31.4-gke.100" }, steps: [
    install, ["get", "manifest", "rel"], ["template", "web", "--validate", "--is-upgrade"], ["template", "web", "--kube-version", "1.29"], ["template", "web", "--kube-version", "1.35", "-a", "batch/v2"],
  ] },

  "ConfigMaps instead of Secrets": { files: simple, env: { HELM_DRIVER: "configmap" }, steps: [install, upgrade, history, rollback, uninstall] },
  "labels": { files: simple, steps: [
    [...install, "--labels", "a=b,c=d"], [...upgrade, "--labels", "a=null,e=f"], ["get", "metadata", "rel"], ["list", "-l", "e=f"], ["list", "-l", "a=b"], ["list", "-l", "=="],
    [...upgrade, "--labels", "owner=x"], [...rollback, "1"], ["get", "metadata", "rel"],
  ] },
  "lists": { files: simple, steps: [
    ["install", "b", "web", "--set", "a=1"], ["install", "a1", "web", "--description", "hello"], ["list"], ["list", "-r"], ["list", "-d"], ["list", "-f", "^a"], ["list", "-m", "1"], ["list", "--offset", "1"], ["list", "-q"],
    ["list", "--no-headers"], ["list", "--failed"], ["list", "--pending", "--deployed"], ["list", "-f", "["], ["list", "-q", "-o", "json"], ["list", "-q", "-o", "yaml"], ["list", "--time-format", "2006"],
  ] },
  "names": { files: simple, steps: [
    ["install", "web", "--generate-name"], ["install", "Bad_Name", "web"], ["install", "web"], ["install", "web", "--name-template", "x-{{ add 1 2 }}"], ["install", "a", "web", "--generate-name"], ["install", "", "web"],
    ["install", "a", "missing"], ["install", "a".repeat(54), "web"], ["upgrade", "Bad_Name", "web"], ["upgrade", "nope", "web"], ["status", "Bad_Name"], ["history", "Bad_Name"], ["history", "nope"],
    ["get", "values", "nope"], ["uninstall", "Bad_Name"], ["test", "Bad_Name"], ["rollback", "Bad_Name"], ["get", "all", "Bad_Name"], ["upgrade", "-i", "Bad_Name", "web"],
  ] },
  "manifests that cannot be used": { files: chart({ "any.yaml": "{{ .Values.text }}" }, { values: { text: "" } }), steps: [
    [...install, ...badValue("text")], [...install, ...badValue("kind: X")], [...install, ...badValue("apiVersion: v1\nkind: Nope\nmetadata: {name: x}")], [...install, ...badValue("apiVersion: v1\nkind: ConfigMap\nmetadata: {}")],
    ["template", "web", ...badValue("kind: X"), "--validate"], [...install, "--dry-run=client", ...badValue("kind: X")], install, [...upgrade, ...badValue("apiVersion: v1\nkind: Nope\nmetadata: {name: x}")],
    [...upgrade, ...badValue("a: b: c")],
  ] },
  "lists of objects": { files: chart({
    "list.yaml": "apiVersion: v1\nkind: List\nitems:\n- {apiVersion: v1, kind: ConfigMap, metadata: {name: a}, data: {x: z}}\n- {apiVersion: v1, kind: Secret, metadata: {name: b}}\n",
    "namespace.yaml": "apiVersion: v1\nkind: Namespace\nmetadata: {name: extra}\n", "far.yaml": "apiVersion: v1\nkind: ConfigMap\nmetadata: {name: far, namespace: extra}\n",
    "role.yaml": "apiVersion: rbac.authorization.k8s.io/v1\nkind: ClusterRole\nmetadata: {name: cr}\nrules: []\n",
  }), steps: [install, status, uninstall] },
  "a kind that changes": { files: simple, steps: [
    install, { args: upgrade, files: { "web/templates/cm.yaml": "apiVersion: v1\nkind: Secret\nmetadata: {name: one}\nstringData: {a: b}\n" } }, rollback, uninstall,
  ] },
  "objects that someone else changes": { files: simple, steps: [
    [...install, "--server-side=false"],
    { args: [...upgrade, "--set", "a=2"], change: (cluster) => cluster.changeObject("ConfigMap", "default", "one", (object) => { object.data = { a: "other", extra: "1" }; }) },
    { args: [...upgrade, "--set", "a=3"], change: (cluster) => cluster.removeObject("ConfigMap", "default", "one") },
    { args: [...uninstall, "--dry-run"], change: (cluster) => cluster.changeObject("ConfigMap", "default", "one", ({ metadata }) => { metadata.annotations = {}; }) },
    { args: uninstall, change: (cluster) => cluster.removeObject("ConfigMap", "default", "one") },
  ] },
  "a release that is in use": { files: simple, steps: [install, { args: upgrade, change: (cluster) => cluster.changeObject("Secret", "default", "sh.helm.release.v1.rel.v1", ({ metadata }) => { metadata.labels = { ...metadata.labels, status: "pending-upgrade" }; }) }] },
  "a dependency that is missing": { files: { ...simple, "web/Chart.yaml": "apiVersion: v2\nname: web\nversion: 1.0.0\ndependencies: [{name: gone, version: 1.x, repository: 'file://../gone'}]\n" }, steps: [
    install, ["template", "web"], ["upgrade", "-i", "rel", "web"],
  ] },
  "debug output": { files: hooks, steps: [
    [...install, "--debug"], [...upgrade, "--debug", "--set", "a=2"], ["list", "--debug"], [...status, "--debug"], [...rollback, "--debug"], ["get", "values", "rel", "--debug"], [...history, "--debug"], [...uninstall, "--debug"],
  ] },

  "an object that may not be created": { files: pair, cluster: { refuse: forbid(isChange("/two"), "patch configmaps \"two\"") }, steps: [install, status, [...upgrade, "--set", "a=3"], uninstall] },
  "an object that may not be deleted": { files: pair, cluster: { refuse: forbid(({ method, path }) => method === "DELETE" && path.includes("/one"), "delete configmaps \"one\"") }, steps: [install, uninstall, status, [...uninstall, "--keep-history"]] },
  "an object that may not be read": { files: simple, cluster: { refuse: forbid(({ method, path }) => method === "GET" && path.includes("/configmaps/one"), "get configmaps \"one\"") }, steps: [install] },
  "releases that may not be read": { files: simple, cluster: { refuse: forbid(isReleaseRequest, "list secrets") }, steps: [
    install, ["list"], status, upgrade, ["upgrade", "-i", "rel", "web"], uninstall, history, rollback, ["get", "values", "rel"], ["test", "rel"], ["get", "values", "rel", "--revision", "2"],
  ] },
  "a release that is too large": { files: simple, cluster: { refuse: refuse((request) => isReleaseRequest(request) && request.method === "POST", 422, "Invalid", 'Secret "x" is invalid: data: Too long: must have at most 1048576 bytes') }, steps: [install] },
  "a release that cannot be updated": { files: simple, cluster: { refuse: refuse((request) => isReleaseRequest(request) && request.method === "PUT", 500, "InternalError", "etcdserver: request timed out") }, steps: [install, status, upgrade, uninstall] },
  "a field that belongs to someone else": {
    files: simple,
    cluster: { refuse: refuse(({ method, body }) => method === "PATCH" && JSON.stringify(body).includes('"a":"3"'), 409, "Conflict", 'Apply failed with 1 conflict: conflict with "kubectl": .data.a', { causes: [{ reason: "FieldManagerConflict", message: 'conflict with "kubectl"', field: ".data.a" }] }) },
    steps: [install, [...upgrade, "--set", "a=3"], history, [...upgrade, "--set", "a=3", "--rollback-on-failure"], history, [...upgrade, "--set", "a=4", "--force-conflicts"]],
  },
  "a webhook that refuses objects": { files: simple, cluster: { refuse: refuse(({ method }) => method === "PATCH", 400, "BadRequest", 'admission webhook "x.y" denied the request: no') }, steps: [install, ["list", "--failed"]] },
  "a cluster that is not available": { files: simple, cluster: { refuse: refuse(({ path }) => path === "/version", 503, "ServiceUnavailable", "the server is currently unable to handle the request") }, steps: [install, ["list"], upgrade, ["template", "rel", "web", "--validate"]] },
  "a cluster that wants credentials": { files: simple, cluster: { refuse: refuse(() => true, 401, "Unauthorized", "Unauthorized") }, steps: [install, ["list"], upgrade, status, uninstall] },
  "a cluster that cannot be reached": { files: simple, steps: [
    ["list", "--kube-apiserver", "http://127.0.0.1:1"], [...install, "--kube-apiserver", "http://127.0.0.1:1"],
    ...[["list"], install, upgrade, ["upgrade", "-i", "rel", "web"], uninstall, status, rollback, ["test", "rel"], ["get", "all", "rel"], history].map((args) => [...args, "--kube-context", "nope"]),
  ] },
};

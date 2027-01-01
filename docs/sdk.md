# TypeScript SDK

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

[Create and render](#create-and-render) · [Render files from a Git revision](#render-files-from-a-git-revision) · [Pass rendered resources to a Kubernetes client](#pass-rendered-resources-to-a-kubernetes-client) · [Export reference](#export-reference) · [Warnings and progress](#warnings-and-progress) · [Releases](#releases) · [Errors](#errors) · [DNS in templates](#dns-in-templates) · [JSONPath](#jsonpath)

Install `helm-typescript` in your project, then use the SDK to create, check,
render, and package a chart. Run this example from a directory where
`sdk-chart` can be created.

## Create and render

Save this as `example.mjs`.

```js
import {
  createChart,
  formatRenderedChart,
  lintChart,
  loadChart,
  mergeChartValues,
  packageChart,
  renderChart,
} from 'helm-typescript';

const chartPath = await createChart('./sdk-chart');
const lint = await lintChart(chartPath);
if (lint.totalChartsFailed > 0) {
  throw new Error(JSON.stringify(lint.messages));
}

const chart = await loadChart(chartPath);
const values = mergeChartValues(chart.values, { replicaCount: 3 });
const manifests = await renderChart(chart, { name: 'preview', namespace: 'default', values });
process.stdout.write(formatRenderedChart(manifests));

const archive = await packageChart(chartPath, { destination: './dist' });
console.log('Packaged', archive);
```

```sh
node example.mjs
```

The script prints the rendered manifests and writes a versioned chart archive
under `dist/`.

## Render files from a Git revision

Pass a map of chart-relative paths and their UTF-8 text or `Uint8Array`
contents to `loadChartFiles`. For a repository with the chart in `chart/`,
use `await repo.readTreeFiles(revision, { path: 'chart' })` from
`git-typescript` to get a map rooted at `Chart.yaml`.

```js
import { loadChartFiles, renderChart, renderedResources } from 'helm-typescript/render';

const files = new Map([
  ['Chart.yaml', 'apiVersion: v2\nname: receipts\nversion: 1.0.0\n'],
  ['values.yaml', 'id: "9007199254740993"\n'],
  ['templates/receipt.yaml', `apiVersion: v1
kind: ConfigMap
metadata: { name: receipts }
data:
  id: {{ .Values.id | quote }}`],
]);

const chart = await loadChartFiles(files);
const [receipt] = renderedResources(await renderChart(chart));
console.log(receipt.json);
```

Use forward slashes to separate path components. The chart owns its bytes
and uses the same file order, `.helmignore` rules and `LoadChartOptions` as
a directory. The file and byte limits cover the chart and its expanded
dependencies together. The root chart's `path` is `<memory>`.

## Pass rendered resources to a Kubernetes client

Use `renderedResources` with the map from `renderChart`. It reads each document
once and returns ordinary resources in Helm install order, with bundled CRDs
first when you render with `includeCrds: true`. Helm handles hooks separately.
A template with several documents produces an entry for each resource.
Literal blocks keep the line breaks of Helm’s stored release manifest.

```js
import { loadChart, renderChart, renderedResources } from 'helm-typescript/render';

const chart = await loadChart('./sdk-chart');
const files = await renderChart(chart, { name: 'preview', namespace: 'default' });
for (const { source, object, json } of renderedResources(files)) {
  console.log(source, object.kind, object.metadata?.name, json);
}
```

Each `object` uses `bigint` for whole numbers beyond JavaScript's safe integer
range. The `json` string preserves those digits as JSON numbers and can serve
as the request body. Quote selectors such as `"007"` and `"true"` in the
template to keep them as strings. The resource keeps the namespace rendered
by the chart. The Kubernetes client can supply a default namespace.

## Export reference

The root package entry point exports the following functions, classes, constants, and
types. The `helm-typescript/errors` entry point exports only the errors.
See the [command-line guide](cli.md) for equivalent workflows.

| Area | Exports |
| --- | --- |
| Charts and values | `loadChart`, `loadChartFiles`, `validateChartMetadata`, `mergeChartValues`, `MAX_CHART_BYTES`, `MAX_CHART_FILES`, `ChartDependency`, `ChartFile`, `ChartLock`, `ChartLockDependency`, `ChartMaintainer`, `ChartMetadata`, `HelmChart`, `LoadChartOptions`, `Values` |
| Creation and packaging | `createChart`, `CreateChartOptions`, `createHelmTarball`, `packageChart`, `HelmTarFile`, `PackageChartOptions` |
| Rendering and templates | `formatRenderedChart`, `renderedResources`, `RenderedResource`, `renderChart`, `renderChartAsync`, `renderNameTemplate`, `renderNameTemplateAsync`, `writeRenderedChart`, `renderJsonPathTemplate`, `renderJsonPathTemplateBytes`, `TemplateEngine`, `AsyncRenderOptions`, `RenderNameTemplateAsyncOptions`, `RenderOptions`, `WriteRenderedChartOptions`, `AsyncTemplateFunction`, `AsyncTemplateRenderOptions`, `TemplateEngineOptions` |
| Linting and dependencies | `lintChart`, `lintCharts`, `formatLintResult`, `listChartDependencies`, `formatChartDependencyList`, `buildChartDependencies`, `updateChartDependencies`, `LintChartReport`, `LintFormatOptions`, `LintMessage`, `LintOptions`, `LintResult`, `LintSeverity`, `ChartDependencyList`, `ChartDependencyRow`, `ChartDependencyStatus`, `FormatDependencyListOptions`, `DependencyOperationOptions` |
| Chart repositories | `addChartRepository`, `defaultRepositoryCachePath`, `defaultRepositoryConfigPath`, `downloadRepositoryContent`, `formatRepositoryList`, `indexChartRepository`, `listChartRepositories`, `loadRepositoryIndexFile`, `readChartRepositories`, `removeChartRepositories`, `updateChartRepositories`, `AddRepositoryOptions`, `HelmRepositoryEntry`, `IndexRepositoryOptions`, `RepositoryOperationOptions` |
| Chart search | `searchChartRepositories`, `formatChartRepositorySearchResults`, `searchChartHub`, `formatChartHubSearchResults`, `defaultChartHubEndpoint`, `ChartRepositorySearchResult`, `FormatChartRepositorySearchOptions`, `SearchChartRepositoriesOptions`, `ChartHubSearchResult`, `FormatChartHubSearchOptions`, `SearchChartHubOptions` |
| Chart transfer and registries | `pullChart`, `pushOciChart`, `resolveOciChartVersion`, `defaultRegistryConfigPath`, `loginOciRegistry`, `logoutOciRegistry`, `downloadOciPlugin`, `PullChartOptions`, `PushOciChartOptions`, `PushOciChartResult`, `RegistryAuthOptions`, `OciPluginArtifact` |
| Chart signatures | `defaultKeyringPath`, `verifyChart`, `verifyChartBytes`, `signProvenanceBytes`, `ChartVerificationResult`, `SignProvenanceOptions`, `VerifyChartOptions` |
| Plugins | `formatPluginList`, `createPostRendererPlugin`, `installPlugin`, `listInstalledPlugins`, `loadPluginMetadata`, `packagePlugin`, `parsePluginMetadata`, `runInstalledPluginCommand`, `uninstallPlugins`, `updatePlugins`, `verifyPlugin`, `invokePluginGetter`, `HelmInstalledPlugin`, `HelmPluginMetadata`, `HelmPostRenderer`, `PluginDirectoryOptions`, `PluginInstallOptions`, `PluginPackageOptions`, `PluginVerifyOptions`, `PostRendererPluginOptions`, `PluginGetterOptions` |
| Release operations | `installChart`, `upgradeRelease`, `rollbackRelease`, `uninstallRelease`, `runReleaseTests`, `InstallChartOptions`, `UpgradeChartOptions`, `UpgradeChartResult`, `RollbackReleaseOptions`, `RollbackReleaseResult`, `UninstallReleaseOptions`, `UninstallReleaseResult`, `ReleaseTestOptions`, `ReleaseTestResult`, `HelmWaitSetting`, `HelmWaitStrategy` |
| Release storage | `KubernetesReleaseStorage`, `encodeHelmReleaseRecord`, `helmReleaseStorageKey`, `listHelmReleases`, `HelmReleaseStorageOptions`, `HelmReleaseStorageRecord`, `HelmStoredRelease`, `HelmStoredReleaseChart`, `HelmStoredReleaseHook`, `ReleaseStorage`, `WritableReleaseStorage` |
| Release listing and history | `listReleases`, `formatReleaseList`, `listReleaseHistory`, `formatReleaseHistory`, `HelmReleaseListRow`, `ListReleasesOptions`, `HelmReleaseHistoryRow`, `ReleaseHistoryOptions` |
| Release status and details | `getReleaseStatus`, `formatReleaseStatus`, `getRelease`, `getReleaseMetadata`, `getReleaseValues`, `formatReleaseHooks`, `formatReleaseAll`, `formatReleaseAllTemplate`, `formatReleaseMetadata`, `formatReleaseManifest`, `formatReleaseNotes`, `formatReleaseValues`, `HelmReleaseStatusResources`, `ReleaseStatusOptions`, `HelmReleaseMetadata`, `FormatReleaseValuesOptions`, `GetReleaseOptions` |
| Environment and YAML | `getHelmEnvironment`, `HelmEnvironmentOptions`, `parseYamlDocument`, `parseYamlMap`, `stringifyYaml` |
| Errors | `HelmOperationError`, `HelmReleaseOperation`, `ReleaseNotFoundError`, `ReleaseTestError`, `ReleaseCleanupError`, `KubernetesApiError`, `KubernetesStatus`, `TemplateExecutionError`, `TemplateParseError` |

`renderChart` and `renderNameTemplate` return promises that you can await before using
the rendered output.

## Warnings and progress

Use `onWarning` to receive each log line as Helm writes it, including deprecation notices
and warnings about values where a table is expected. The default destination is standard
error. For longer operations, use `onMessage` for progress and `onDebug` for the lines
shown by `--debug`.
`loadChart` exposes parsed lock data through `HelmChart.lock`, and leaves
`values.schema.json` out of `HelmChart.files`, as Helm does.

Pass `directory` explicitly to `indexChartRepository`. The `repo index` command also
takes the directory as its required positional argument.

## Releases

`installChart`, `upgradeRelease`, `rollbackRelease`, `uninstallRelease` and
`runReleaseTests` need a cluster, which they find like Helm: through a kubeconfig file,
the `HELM_KUBE…` variables, or the service account of a Pod.

- `renderSubchartNotes: true` adds the notes of enabled subcharts.
- `forceReplace: true` with `serverSideApply: false` uses full object replacement.
- `output: "json"` or `output: "yaml"` returns the full release object in that format.
- `showDetails: true` adds the values, hooks and manifest to the text output.
- `qps` and `burstLimit` set the pace of requests. The default is 5 requests per second
  after a burst of 100.
- `signal` takes an `AbortSignal` that cancels the operation.
- The server validates objects regardless of the `disableOpenApiValidation` setting.

For PostgreSQL release storage, set `HELM_DRIVER=sql` and provide a PostgreSQL
connection string through `HELM_DRIVER_SQL_CONNECTION_STRING`. A
`KubernetesReleaseStorage` instance reuses its database client across release
operations. Call `storage.close()` after the final operation to close the
connection pool immediately.

## Errors

| Error | Meaning |
| --- | --- |
| `HelmOperationError` | A release operation failed. `operation` names it, and `cause` is the original error. |
| `ReleaseNotFoundError` | The requested release or revision is absent from storage. |
| `ReleaseTestError` | A test of `runReleaseTests` failed. |
| `ReleaseCleanupError` | Read the message for cleanup details after an operation error or cancellation. |
| `KubernetesApiError` | Check the cluster’s `code` and `reason`, such as `403` and `Forbidden`. |
| `TemplateParseError` | Use `templateName`, `line` and `detail` to locate the syntax to fix. |
| `TemplateExecutionError` | The fields identify the innermost rendering error. `message` contains the full Helm diagnostic. |

The errors of releases and of the cluster are often the `cause` of a `HelmOperationError`.

When you cancel an operation, the promise is rejected with the reason of the signal,
unless the operation had to be undone first.

## DNS in templates

Use `renderChart(chart, { enableDNS: true })` to resolve `getHostByName` in a chart
template. `installChart` and `upgradeRelease` also accept `enableDNS: true`. Templates
for release names, in `renderNameTemplate` and the `nameTemplate` option, always resolve
DNS names. `renderChartAsync` and `renderNameTemplateAsync` are other names for the same
functions.

## JSONPath

Use `renderJsonPathTemplate` for text output. `renderJsonPathTemplateBytes` returns a
Node.js `Buffer` for byte-exact output from Kubernetes-compatible JSONPath escapes.

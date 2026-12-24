# TypeScript SDK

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

## Export reference

The root package entry point exports the following functions, classes, constants, and
types. The `helm-typescript/errors` entry point exports only the errors.
See the [command-line guide](cli.md) for equivalent workflows.

| Area | Exports |
| --- | --- |
| Charts and values | `loadChart`, `validateChartMetadata`, `mergeChartValues`, `MAX_CHART_BYTES`, `MAX_CHART_FILES`, `ChartDependency`, `ChartFile`, `ChartLock`, `ChartLockDependency`, `ChartMaintainer`, `ChartMetadata`, `HelmChart`, `LoadChartOptions`, `Values` |
| Creation and packaging | `createChart`, `CreateChartOptions`, `createHelmTarball`, `packageChart`, `HelmTarFile`, `PackageChartOptions` |
| Rendering and templates | `formatRenderedChart`, `renderChart`, `renderChartAsync`, `renderNameTemplate`, `renderNameTemplateAsync`, `writeRenderedChart`, `renderJsonPathTemplate`, `renderJsonPathTemplateBytes`, `TemplateEngine`, `AsyncRenderOptions`, `RenderNameTemplateAsyncOptions`, `RenderOptions`, `WriteRenderedChartOptions`, `AsyncTemplateFunction`, `AsyncTemplateRenderOptions`, `TemplateEngineOptions` |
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

Functions that print log lines in Helm take an optional `onWarning` callback. It gets
each line as Helm writes it, for example about a deprecated chart or a value that is not
a table. Without the callback the lines go to standard error. Longer operations also
take `onMessage` for progress and `onDebug` for the lines that Helm shows with `--debug`.
`loadChart` exposes parsed lock data through `HelmChart.lock`, and leaves
`values.schema.json` out of `HelmChart.files`, as Helm does.

Pass `directory` explicitly to `indexChartRepository`. The `repo index` command also
takes the directory as its required positional argument.

## Releases

`installChart`, `upgradeRelease`, `rollbackRelease`, `uninstallRelease` and
`runReleaseTests` need a cluster, which they find like Helm: through a kubeconfig file,
the `HELM_KUBE…` variables, or the service account of a Pod.

- `renderSubchartNotes: true` adds the notes of enabled subcharts.
- `forceReplace: true` with `serverSideApply: false` replaces objects instead of patching
  them.
- `output: "json"` or `output: "yaml"` returns the full release object in that format.
- `showDetails: true` adds the values, hooks and manifest to the text output.
- `qps` and `burstLimit` set the pace of requests. The default is 5 requests per second
  after a burst of 100.
- `signal` takes an `AbortSignal` that cancels the operation.
- `disableOpenApiValidation` has no effect. Objects are always checked by the server.

For PostgreSQL release storage, set `HELM_DRIVER=sql` and provide a PostgreSQL
connection string through `HELM_DRIVER_SQL_CONNECTION_STRING`. A
`KubernetesReleaseStorage` instance reuses its database client across release
operations. Call `storage.close()` when the instance is no longer needed to close the
connection pool immediately.

## Errors

| Error | Meaning |
| --- | --- |
| `HelmOperationError` | A release operation failed. `operation` names it, and `cause` is the original error. |
| `ReleaseNotFoundError` | The storage has no such release or revision. |
| `ReleaseTestError` | A test of `runReleaseTests` failed. |
| `ReleaseCleanupError` | An operation failed or was cancelled, and was then undone. The message says how that went. |
| `KubernetesApiError` | The cluster refused a request. `code` and `reason` say why, for example `403` and `Forbidden`. |
| `TemplateParseError` | A template cannot be read. It has `templateName`, `line` and `detail`. |
| `TemplateExecutionError` | A template failed while it was rendered. The fields name the innermost place that failed. `message` is the full text that Helm prints. |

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

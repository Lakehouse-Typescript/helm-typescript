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
types. The `helm-typescript/errors` entry point exports `HelmOperationError`,
`TemplateExecutionError` and `TemplateParseError`.
See the [command-line guide](cli.md) for equivalent workflows.

| Area | Exports |
| --- | --- |
| Charts and values | `loadChart`, `validateChartMetadata`, `mergeChartValues`, `MAX_CHART_BYTES`, `MAX_CHART_FILES`, `ChartDependency`, `ChartFile`, `ChartLock`, `ChartLockDependency`, `ChartMaintainer`, `ChartMetadata`, `HelmChart`, `LoadChartOptions`, `Values` |
| Creation and packaging | `createChart`, `CreateChartOptions`, `createHelmTarball`, `packageChart`, `HelmTarFile`, `PackageChartOptions` |
| Rendering and templates | `formatRenderedChart`, `renderChart`, `renderChartAsync`, `renderNameTemplate`, `renderNameTemplateAsync`, `writeRenderedChart`, `renderJsonPathTemplate`, `renderJsonPathTemplateBytes`, `TemplateEngine`, `AsyncRenderOptions`, `RenderNameTemplateAsyncOptions`, `RenderOptions`, `WriteRenderedChartOptions`, `AsyncTemplateFunction`, `AsyncTemplateRenderOptions`, `TemplateEngineOptions` |
| Linting and dependencies | `lintChart`, `formatLintResult`, `listChartDependencies`, `formatChartDependencyList`, `buildChartDependencies`, `updateChartDependencies`, `LintChartReport`, `LintFormatOptions`, `LintMessage`, `LintOptions`, `LintResult`, `LintSeverity`, `ChartDependencyList`, `ChartDependencyRow`, `ChartDependencyStatus`, `FormatDependencyListOptions`, `DependencyOperationOptions` |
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
| Errors | `HelmOperationError`, `HelmReleaseOperation`, `TemplateExecutionError`, `TemplateParseError` |

`renderChart` and `renderNameTemplate` return promises that you can await before using
the rendered output. Template rendering errors include their template name, line,
column, operation, and detail through `TemplateExecutionError`.

Pass `directory` explicitly to `indexChartRepository`. The `repo index` command also
takes the directory as its required positional argument.
Repository index readers validate chart entries, keep valid versions, and report
skipped-entry details through the optional `onWarning` callback.
`loadChart` exposes parsed lock data through `HelmChart.lock` and reports legacy
dependency-file warnings through `LoadChartOptions.onWarning`.

`installChart` and `upgradeRelease` accept `renderSubchartNotes: true` to include
notes from enabled subcharts alongside the parent chart notes.
Set `forceReplace: true` with `serverSideApply: false` on `installChart` or
`upgradeRelease` to replace existing resources during updates.
Set `disableOpenApiValidation: true` to use Kubernetes API validation during resource
application.
Set `output: "json"` or `output: "yaml"` on install and upgrade options to return the
full Helm release object in the selected format.
Set `qps` and `burstLimit` on Kubernetes release options to control request throughput.
The default release request rate is 50 per second with a burst of 100.
Pass an `AbortSignal` as `signal` to release operations to cancel outstanding requests.
Release operation failures expose the operation and original cause through
`HelmOperationError`. Cancellation preserves the signal's reason. Template errors
retain their template-specific types.
Use `renderChart(chart, { enableDNS: true })` to resolve `getHostByName` in a chart
template. `renderChartAsync` is also available as an explicit async alias.
`installChart` and `upgradeRelease` also accept `enableDNS: true`.
Use `renderNameTemplate` to resolve `getHostByName` in a release name template.
`renderNameTemplateAsync` is also available as an explicit async alias.
The `nameTemplate` option on `renderChart` and `installChart` follows the same
release name behavior. Release-name templates resolve DNS automatically, while
`enableDNS` controls DNS lookups inside chart templates.

Use `renderJsonPathTemplate` for text output. `renderJsonPathTemplateBytes` returns a
Node.js `Buffer` for byte-exact output from Kubernetes-compatible JSONPath escapes.

For PostgreSQL release storage, set `HELM_DRIVER=sql` and provide a PostgreSQL
connection string through `HELM_DRIVER_SQL_CONNECTION_STRING`. A
`KubernetesReleaseStorage` instance reuses its database client across release
operations. Call `storage.close()` when the instance is no longer needed to close the
connection pool immediately.

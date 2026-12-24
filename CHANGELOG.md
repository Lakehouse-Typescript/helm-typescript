# Changelog

## Unreleased

This version was compared with Helm 4.3.3 command by command, and its core was rewritten to follow
Helm's code.

### Changed

- Templates, YAML, values, `--set`, schemas, versions, merges, hooks, sorting and post-rendering give the same
  results and errors as Helm. Before, many public charts failed or rendered differently.
- Releases are created, upgraded, rolled back, tested and removed with the same requests as Helm. Deleting objects,
  removing fields during client-side upgrades, and waiting for objects now work like in Helm.
- Command-line flags, help texts, completion, exit codes and error texts are those of Helm.
- Commands start much faster, because most code is only loaded when it is needed.
- Eight dependencies are gone, among them `@kubernetes/client-node` and `ajv`. The remaining ones stay within
  their major version.

### Added

- `lintCharts`, `ReleaseNotFoundError`, `ReleaseTestError`, `ReleaseCleanupError` and
  `KubernetesApiError`.
- `onWarning`, `onDebug`, `onMessage` and `onHookLog` callbacks for the log lines and progress of Helm.
- `showDetails` for installs and upgrades.
- [A list of the differences from Helm](docs/differences.md).

### Breaking changes in the command line

- `template --output-dir` with a post-renderer writes the files of the templates, as Helm does, and no longer
  `post-rendered.yaml`.

### Breaking changes in the SDK

- `TemplateExecutionError` no longer has `functionName`, `cliDetail`, `executionName` and `templateFrames`. Its
  `message` is the full text that Helm prints, and `detail` is the innermost problem.
- `HelmStoredReleaseChart.values` can be `null`, and `HelmChart.files` no longer has `values.schema.json`.
- `installChart` and `upgradeRelease` no longer take `includeHookNames`, `excludeHookNames` and `deferHookCleanup`.
- `upgradeRelease` no longer takes `kubeVersion`: charts see the version of the cluster, as in Helm. The options
  `chartReference`, `createNamespace`, `generateName`, `nameTemplate`, `replace` and `skipCrds` had no effect there
  and are gone too.
- `HelmStoredRelease` no longer has `statusMissing`, and `parseYamlMap` and `parseYamlDocument` no longer take
  `preserveFloat64Numbers`.
- `ChartDependencyStatus` can also be `bad pattern`, and `kubeVersion` for rendering can also be a `KubeVersion`.

## 0.2.0 (2026-12-23)

- Validate Draft-04 chart value schemas, local and cross-file references, and supported Kubernetes OpenAPI resources.
- Match Helm's value precedence, null handling, and nested chart coalescing during rendering.
- Improve `--set-file`, template helpers, chart repository indexes, and OCI metadata and credentials.
- Add a clean build and package lifecycle so published source maps match the current TypeScript sources.

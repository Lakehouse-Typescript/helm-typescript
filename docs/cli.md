# Command line

On this page

- [Create and render](#create-and-render)
- [Manage releases](#manage-releases)
- [Repositories and packages](#repositories-and-packages)

Examples assume `helm-typescript` is on your PATH. Prefix commands with `npx` when using
a local installation.

## Create and render

```sh
helm-typescript env
helm-typescript create ./my-chart
helm-typescript template preview ./my-chart \
  --namespace preview \
  --values ./preview-values.yaml \
  --set image.tag=preview
helm-typescript lint ./my-chart
helm-typescript show chart ./my-chart
helm-typescript show values ./my-chart
helm-typescript show values ./my-chart --jsonpath='{.image.repository}'
helm-typescript show readme ./my-chart
helm-typescript show crds ./my-chart
helm-typescript show all ./my-chart
```

`env` prints Helm-compatible environment settings in alphabetical order. Pass a setting
name to print only that value, such as `helm-typescript env HELM_REPOSITORY_CACHE`.

`template` renders chart directories, archives, repository references, HTTP(S) URLs, and
OCI references. Use `--repo` and `--version` to select a chart source, and `--verify`
with `--keyring` to verify signed downloads. Chart sources also accept repository and
registry credentials, TLS options, `--plain-http`, and `--timeout`.
Use `--generate-name` with a chart reference to derive a timestamped release name, and
use `--dependency-update` to synchronize chart dependencies before rendering.

`template` accepts Helm-style value files and `--set`, `--set-string`, `--set-json`,
`--set-file`, and `--set-literal` overrides. It also accepts `--kube-version`, repeated
`--api-versions`, `--name-template`, `--output-dir`, `--release-name`,
`--include-crds`, `--no-hooks`, `--show-only`, `--skip-tests`, `--is-upgrade`, and
`--skip-schema-validation`. Use `--debug` to display rendered YAML for validation
troubleshooting.
`--set-literal` keeps commas in one literal value. Repeat the flag to provide additional
literal values.

`create` generates Helm's default chart scaffold or starts from a local starter chart
with `--starter`. Helm's experimental chart API v3 scaffold is available with
`--chart-api-version=v3` when `HELM_EXPERIMENTAL_CHART_V3` is set.

`lint` checks chart metadata, values schemas, rendered YAML, workload selectors,
dependency contents, and CRDs. Pass multiple chart paths to lint them together. Use
`--strict` to treat warnings as failures, `--with-subcharts` to lint dependencies
individually, `--quiet` to show only findings, `--kube-version` to check API
deprecations against a Kubernetes release, and `--skip-schema-validation` to skip values
schema checks.

`show` prints chart metadata, default values, the chart README, CRDs, or a combined view
of the chart content. Use `show values CHART --jsonpath TEMPLATE` to select values with
Kubernetes JSONPath.


## Manage releases

```sh
helm-typescript install preview ./my-chart \
  --namespace preview \
  --values ./preview-values.yaml \
  --set image.tag=preview
helm-typescript upgrade preview ./my-chart \
  --namespace preview \
  --reuse-values \
  --set image.tag=stable
helm-typescript test preview --logs
helm-typescript uninstall preview --keep-history
helm-typescript rollback preview
helm-typescript history my-release --output table
helm-typescript status my-release --output table
helm-typescript get all my-release
helm-typescript get values my-release --all
helm-typescript get manifest my-release
helm-typescript get notes my-release
helm-typescript get hooks my-release
helm-typescript get metadata my-release --output yaml
```

`list` (also available as `ls`) lists releases from the selected Helm storage driver.
It follows the selected kubeconfig context and namespace for Secret and ConfigMap
storage, supports all namespaces, status and label filters, sorting, paging, and table,
JSON, or YAML output. PostgreSQL storage is selected with `HELM_DRIVER=sql` and uses
`HELM_DRIVER_SQL_CONNECTION_STRING` for the database connection.

Helm global options can appear before or after a command. For example, run
`helm-typescript --namespace preview --kubeconfig ~/.kube/config list` or
`helm-typescript list --namespace preview --kubeconfig ~/.kube/config` to select the
namespace and Kubernetes configuration for the invocation. Global options also include
context, API server, token, impersonation, TLS, registry, repository, content-cache,
color, debug, query-rate, and burst settings. `--qps` and `--burst-limit` apply to
Kubernetes requests across release operations in either position.
The default request rate follows the Kubernetes client default of 5 requests per second
with Helm's default burst of 100.

`--content-cache` selects the content-addressed chart cache. Chart-loading commands reuse
digest-matched charts and store downloaded chart and provenance content there. Pull and
dependency commands reuse chart entries when repository metadata provides a digest.

For PostgreSQL storage, set `HELM_DRIVER=sql` and provide a PostgreSQL connection string
through `HELM_DRIVER_SQL_CONNECTION_STRING` before using release commands. The SQL
backend creates Helm-compatible release and label tables when it first connects.

`history` (also available as `hist`) prints the stored revisions for one release. Use
`--max` to choose how many revisions to show, `--show-rollback-revision` to add rollback
details to the table, and `--output` to select table, JSON, or YAML output.

`status` displays the selected release revision, its deployment details, notes,
test-hook results, and the resources currently returned by Kubernetes. Use `--revision`
to inspect a specific revision and `--output` to select table, JSON, or YAML output.

`install` loads a local chart directory or archive, a repository reference, a direct
HTTP(S) URL, or an OCI reference. It merges Helm-style value overrides, validates chart
schemas, applies rendered resources with server-side apply by default, and records the
release revision in the selected Helm storage backend. Use `--dry-run=client` for a
cluster-free preview or `--dry-run=server` to check rendered resources against the
selected Kubernetes cluster. `--create-namespace` creates the target namespace when
needed, and `--labels` adds release metadata labels. `--rollback-on-failure` uninstalls
the release if installation fails and defaults waiting to the watcher strategy. It
removes only newly created chart objects. Updates to existing objects remain in place,
including changes made with `--take-ownership`. Use
`--wait` to enable resource readiness checks. Its strategies are `watcher`, `legacy`,
and `hookOnly`, with `watcher` selected when the flag is present. `legacy` provides
periodic polling, while `hookOnly` focuses waiting on hook completion. `--force-replace`
applies updates to existing
resources by replacement when `--server-side=false` selects client-side updates. The
`--force` alias is also accepted. `--pass-credentials-all` forwards supplied chart
credentials across repositories, and `--pass-credentials` is also accepted.
`--disable-openapi-validation` uses Kubernetes API validation during resource
application. Use `--output` to choose table, JSON, or YAML output, with JSON and YAML
including the full release object. Chart downloads accept `--plain-http`, `--ca-file`,
`--cert-file`, and `--key-file`, with `--insecure-skip-tls-verify` available for chart
sources that use a custom TLS setup. `--verify` checks the chart provenance with the
keyring selected by `--keyring`.

`upgrade` records a new release revision, applies the updated chart, runs pre-upgrade
and post-upgrade hooks, waits for resources when requested, and removes resources that
were present only in the earlier chart. `--reuse-values`, `--reset-values`, and
`--reset-then-reuse-values` select the values behavior. Add `--install` to install the
release when it is not present. `--rollback-on-failure` restores the latest successful
revision when an upgrade fails and defaults waiting to the watcher strategy. Choose
`--wait=watcher`, `--wait=legacy`, or `--wait=hookOnly` to select the readiness strategy.
The familiar
`--atomic` upgrade alias is also recognized. `--force-replace` applies updates to
existing resources by replacement when `--server-side=false` selects client-side
updates, and `--force` is also accepted as an alias. `--pass-credentials-all`
forwards supplied chart credentials across repositories, with `--pass-credentials`
also accepted. `--disable-openapi-validation` uses Kubernetes API validation during
resource application. `--output` selects table, JSON, or YAML output, with JSON and
YAML including the full release object. Chart downloads accept `--plain-http`,
`--ca-file`, `--cert-file`, and `--key-file`, with `--insecure-skip-tls-verify` available
for chart sources that use a custom TLS setup. `--verify` checks the chart provenance
with the keyring selected by `--keyring`. With `--install`, `--create-namespace` creates
the target namespace, and `--skip-crds` selects CRD handling for that installation.

`test` runs chart test hooks from a deployed release. Use `--filter` to select named
tests and `--logs` to print test Pod logs. `uninstall` runs delete hooks, removes
release resources, and clears release history by default. Use `--keep-history` to retain
release revisions.

`rollback` creates a new revision from a stored release revision, runs rollback hooks,
and applies the selected manifest. Give a revision number to select it directly, or omit
the number to use the immediately previous stored revision. With `--cleanup-on-fail`,
new chart objects are removed if applying changes, waiting for readiness, or running
a post-rollback hook fails.

`get all` prints release details, supplied and computed values, hooks, the generated
manifest, and chart notes. Use `--template` to render selected release fields.
`get values`, `get manifest`, `get notes`, `get hooks`, and `get metadata` read the
corresponding details from a stored release revision. `get values --all` combines chart
defaults with the values supplied for that release. Each command accepts `--revision` to
select a specific revision.


## Repositories and packages

```sh
helm-typescript package ./my-chart --destination ./dist
helm-typescript dependency list ./my-chart
helm-typescript repo add stable https://charts.helm.sh/stable
helm-typescript repo update
helm-typescript search repo nginx
helm-typescript search hub nginx
helm-typescript pull stable/nginx
helm-typescript push ./dist/my-chart-1.2.3.tgz oci://registry.example.com/charts
helm-typescript verify ./dist/nginx-1.2.3.tgz --keyring ./trusted-keys.gpg
```

`package` creates versioned `.tgz` chart archives. Use `--version`, `--app-version`, and
`--destination` to set package metadata and output location. Use `--dependency-update`
to synchronize chart dependencies before packaging. `--sign` creates an adjacent
provenance file using the private key selected by `--key` and `--keyring`. Encrypted
keys accept `--passphrase-file`, `--passphrase-file=-` for standard input, or a secure
terminal prompt. Set `SOURCE_DATE_EPOCH` to normalize archive timestamps for repeatable
builds.

`repo` manages chart repository configuration and cached indexes. Use `repo add`,
`repo list`, `repo remove`, `repo update`, and `repo index`. Repository authentication
and TLS settings are saved in the Helm-compatible repository configuration file.
`HELM_REPOSITORY_CONFIG` and `HELM_REPOSITORY_CACHE` select the configuration and cache
paths.

`search repo` searches cached repository indexes by chart name, description, or keyword.
Use `--versions`, `--devel`, `--regexp`, `--version`, `--output`, and `--max-col-width`
to shape results. `search hub` queries Artifact Hub or a compatible hub instance using
the default `https://hub.helm.sh` endpoint. Use `--endpoint` to select a hub,
`--max-col-width` to shape table output, `--list-repo-url` to include repository URLs,
`--output` to choose table, JSON, or YAML, and `--fail-on-no-result` to require a match.
`pull` downloads a chart by repository reference, HTTP(S) URL, or OCI
reference. OCI pulls support SemVer tag selection, registry credentials, credential
helpers, TLS options, and plain HTTP registries. Use `--prov` to save a chart's
provenance file, or `--verify` to check its signature and archive hash against a public
keyring before saving. Pulls can also extract chart files with `--untar`. `push`
publishes a validated chart archive to an OCI registry and includes an adjacent `.prov`
file when present.

`show chart`, `show values`, `show readme`, `show crds`, and `show all` accept chart
directories, archives, repository references, HTTP(S) URLs, and OCI references. Use
`--repo` and `--version` to select a chart source, and use `--verify` with `--keyring`
to verify signed downloads.

Use `registry login` to validate and save registry credentials, with `--password-stdin`
for secure non-interactive input, and `registry logout` to remove saved credentials.
Registry commands use configured credential helpers and the Helm-compatible registry
config. `verify` checks a local chart archive with its adjacent `.prov` file using
Helm's binary, armored, or GnuPG keybox formats.

`dependency list` reports each declared chart dependency and whether its package or
unpacked chart is available. `dependency update` resolves local `file://` charts and
charts from HTTP(S) and OCI repositories, writes `Chart.lock`, and packages the selected
versions. OCI dependencies support SemVer version ranges, registry credentials, TLS
options, and plain HTTP registries. `dependency build` verifies the lock digest and
recreates those packages from their locked versions. Use `--verify` to verify remote
dependency signatures and `--keyring` to select the public keyring. Authenticate
dependencies through registry and repository configuration. `--pass-credentials-all`
explicitly forwards command-line username and password values to each OCI dependency
registry. The dependency commands also accept `--timeout` for download requests.
Repository aliases can be supplied through Helm's repository configuration file, with
`--repository-config` and `--repository-cache` available for explicit paths.

`plugin` manages Helm client plugins. Use `plugin package` to create a versioned plugin
archive and signed provenance, `plugin install` to install a plugin, `plugin verify` to
check an archive against its provenance, and `plugin update`, `plugin list`, or
`plugin uninstall` to manage installed plugins. CLI plugins can use the `subprocess` or
`extism/v1` runtime. Extism plugins include a `plugin.wasm` file and can configure
memory limits, plugin settings, allowed hosts, a temporary `/tmp` directory, and an
execution timeout in `runtimeConfig`. Getter plugins support custom URL schemes for
chart downloads and dependency resolution through their configured protocols.
Postrenderer plugins can be created with `createPostRendererPlugin` and passed to
`installChart` or `upgradeRelease` to transform rendered manifests.
Install, upgrade, and template support `--post-renderer NAME` with repeatable
`--post-renderer-args` flags, matching Helm v4 post-renderer plugins. The existing
`--post-renderer-plugin NAME` form is also available. With `--output-dir`, `template`
writes the transformed manifests to the files of their templates.
Install and upgrade accept `--render-subchart-notes` to include notes from enabled
subcharts with the parent chart notes. Template accepts the Helm v4 compatibility flag.
Install, upgrade, and template accept `--enable-dns` to resolve `getHostByName` during
template rendering.
Pass `--sign=false` to package an unsigned archive.

## Version information

Use `version --short` to print the package version. Use `version --template TEMPLATE`
to format `.Version`, `.HelmVersion`, and `.NodeVersion`.

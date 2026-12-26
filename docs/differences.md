# Helm compatibility

Tests compare command output, cluster requests, and error messages with
recordings from Helm 4.3.3. Use this guide to configure validation, chart
downloads, and release recovery.

## Safer behavior

- `pull` and the dependency commands always compare a downloaded chart with the digest in
  the repository index, and cached charts are checked again before use.
- Repository credentials are not sent to another host, or from HTTPS to plain HTTP after a
  redirect. `--pass-credentials-all` still sends them to other hosts.
- Downloads from registries that are larger than `MAX_CHART_BYTES` are refused.
- Plugins are unpacked and checked in a separate directory before they replace anything.
  Updates never delete local changes, and links are refused when a plugin is packed.
- Options that exclude each other are refused before anything is stored or changed.
- A rollback that fails or is interrupted is recorded as `failed`. Helm leaves it in
  `pending-rollback`, which blocks the next upgrade.
- `test --filter` keeps the other tests in the stored release while it runs. Helm stores them
  again only at the end.
- `install --rollback-on-failure` removes only chart objects that Kubernetes confirmed
  this install created with HTTP 201. It checks both current ownership and the original
  UID. An existing object survives even if `--take-ownership` or `--replace` updated it.
  Cleanup does not undo those updates. It stops if the latest release revision or
  its pending status has changed.
- Uninstall, upgrade and rollback check ownership before removing chart objects.
  They warn and skip objects that no longer belong to the release. Each delete uses
  the checked object's UID, so a replacement with the same name survives.
- `upgrade --cleanup-on-fail` also removes new objects when the upgrade is interrupted.
- `rollback --cleanup-on-fail` also removes new objects when waiting for readiness
  or running a post-rollback hook fails, including when the caller cancels.
- For upgrades and rollbacks, `--cleanup-on-fail` only deletes objects that Kubernetes
  confirmed it created with HTTP 201. Each delete requires the UID returned at creation.
  If the UID is missing or a replacement has the same name, cleanup reports an error
  and leaves the object in place.
- When an upgrade rolls back automatically, it can remove objects it created or
  confirmed the release already owned before the upgrade. It checks the UID in
  both cases. A name in the failed manifest alone is insufficient.
- `uninstall --ignore-not-found` only ignores releases that do not exist. Helm also ignores
  missing permissions.
- `--hide-secret` also hides Secrets that are hooks.
- Errors about duplicate names in a kubeconfig file do not print the entries, which can hold
  passwords.

## Checks by the server

Helm downloads the OpenAPI schema of a cluster and checks objects itself. helm-typescript
asks the server to check them, which finds the same unknown and wrong fields. Clusters
older than Kubernetes 1.25 do not report unknown fields. `--disable-openapi-validation` is
accepted and has no effect.

## Chart repositories

`dependency update` and `dependency build` contact only the repositories
the chart uses. Other configured repositories can stay offline.

## Output

- `version` prints the version of helm-typescript. `version --template` also has
  `.HelmVersion` and `.NodeVersion`.
- Log lines of hooks are printed as they are.
- Functions whose result has no fixed order in Helm, such as `keys` and `values`, return
  sorted lists.
- TOML errors are worded differently. A few invalid values, such as the date `2024-02-30` and the number
  `1e400`, are accepted, and a table that is defined twice in an unusual order is refused.

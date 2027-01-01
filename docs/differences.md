# Helm compatibility

[Project overview](../README.md) · [Quick start](../README.md#quick-start) · [CLI](../README.md#command-line) · [Features](../FEATURES.md) · [Guide](../GUIDE.md)

Tests compare command output, cluster requests, and error messages with
recordings from Helm 4.3.3. Use this guide to configure validation, chart
downloads, and release recovery.

## Safer behavior

- `pull` and the dependency commands always compare a downloaded chart with the digest in
  the repository index, and cached charts are checked again before use.
- Repository credentials stay on the original host by default. Redirects from HTTPS to
  plain HTTP drop credentials. `--pass-credentials-all` also sends them to other hosts.
- Registry downloads accept charts up to `MAX_CHART_BYTES`.
- Plugin updates preserve local edits and validate the replacement in a separate directory.
  Pack plugins using regular files and directories. The packer rejects links.
- The CLI checks mutually exclusive options before writing changes.
- An interrupted or unsuccessful rollback records `failed`, allowing another upgrade.
  Upstream Helm retains `pending-rollback`, which blocks upgrades until recovery.
- `test --filter` keeps the other tests in the stored release while it runs. Helm stores them
  again only at the end.
- `install --rollback-on-failure` removes only chart objects that Kubernetes confirmed
  this install created with HTTP 201. It checks both current ownership and the original
  UID. An existing object survives even if `--take-ownership` or `--replace` updated it.
  Cleanup preserves those updates and proceeds only while the latest release revision
  and its pending status remain unchanged.
- Uninstall, upgrade and rollback check ownership before removing chart objects.
  They warn and skip objects whose ownership has changed. Each delete uses
  the checked object's UID, so a replacement with the same name survives.
- `upgrade --cleanup-on-fail` also removes new objects when the upgrade is interrupted.
- `rollback --cleanup-on-fail` also removes new objects when waiting for readiness
  or running a post-rollback hook fails, including when the caller cancels.
- For upgrades and rollbacks, `--cleanup-on-fail` only deletes objects that Kubernetes
  confirmed it created with HTTP 201. Each delete requires the UID returned at creation.
  Cleanup preserves the object and reports an error if the creation UID is absent
  or a replacement uses the same name.
- When an upgrade rolls back automatically, it can remove objects it created or
  confirmed the release already owned before the upgrade. It checks the UID in
  both cases. Cleanup requires more than a name in the failed manifest.
- `uninstall --ignore-not-found` skips absent releases and reports permission errors.
  Upstream Helm also suppresses permission errors in this mode.
- `--hide-secret` also hides Secrets that are hooks.
- Kubeconfig diagnostics report duplicate names and keep entry contents private.

## Checks by the server

Helm downloads a cluster’s OpenAPI schema for local checks. This package delegates validation
to the Kubernetes API server. Use Kubernetes 1.25 or newer for unknown-field diagnostics.
Older clusters skip those diagnostics. The CLI accepts `--disable-openapi-validation` for
compatibility and leaves server validation in place.

## Chart repositories

`dependency update` and `dependency build` contact only the repositories
the chart uses. Other configured repositories can stay offline.

## Output

- `version` prints the version of helm-typescript. `version --template` also has
  `.HelmVersion` and `.NodeVersion`.
- Log lines of hooks are printed as they are.
- Functions such as `keys` and `values` return sorted lists even when Helm leaves the
  order unspecified.
- TOML errors are worded differently. A few invalid values, such as the date `2024-02-30` and the number
  `1e400`, are accepted, and a table that is defined twice in an unusual order is refused.

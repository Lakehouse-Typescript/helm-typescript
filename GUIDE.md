# Helm rendering, dependencies and development

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Features](FEATURES.md)

- [Share values between lint and template](#share-values-between-lint-and-template)
- [Render an offline chart](#render-an-offline-chart)
- [Budget dependency archives](#budget-dependency-archives)
- [Resource cleanup](#resource-cleanup)
- [Narrow caught errors](#narrow-caught-errors)
- [Guides](#guides)
- [Development](#development)

## Share values between lint and template

The installed command is `helm`. Its aliases are `helm-ts` and `helm-typescript`.

Use the chart from the [quick start](README.md#quick-start).

For repeated renders, put the override in `preview.yaml` next to `my-chart`.
Linting and rendering now read the same values file. The Deployment should
still show `replicas: 3`.

```sh
printf 'replicaCount: 3\n' > preview.yaml
npx helm lint ./my-chart -f preview.yaml
npx helm template preview ./my-chart -f preview.yaml --show-only templates/deployment.yaml
```

## Render an offline chart

Save this example as `render.mjs` and run `node render.mjs`. It reads a local
chart and prints each template path with its rendered text. For the chart
from the quick start, change `./chart` to `./my-chart`.

```js
import { loadChart, renderChart } from 'helm-typescript/render';

const chart = await loadChart('./chart');
for (const [path, text] of await renderChart(chart)) console.log(path, text);
```

## Budget dependency archives

`loadChart(path, { maxFiles: 500, maxBytes: 16 * 1024 * 1024 })` shares
one budget across the chart and its dependencies. For a chart directory,
`charts/child.tgz` uses one file slot and its size on disk. Expanding it
charges its entries and their decompressed bytes against the same remaining
budget. A child containing ten regular files therefore needs at least eleven
slots including its archive. Allow room for the parent files too.

## Resource cleanup

Use `await using` with `KubernetesReleaseStorage` to call `close()` on scope exit.

Keep the release store in scope for the complete operation. Cleanup releases the storage
driver after the last request.

## Narrow caught errors

Import `isKubernetesApiError` from `helm-typescript` or
`helm-typescript/errors`. `isKubernetesApiError(error, 404)` narrows
`error.code` to `404`. Pass `error` alone to match the class. Pass several values to match any one of them.

## Guides

[Guide index](docs/index.md)

- [Command line](docs/cli.md)
- [TypeScript SDK](docs/sdk.md)
- [Helm compatibility](docs/differences.md)

## Development

```sh
npm ci
npm run build
npm run typecheck
npm test
```

The tests compare helm-typescript with recordings of Helm 4.3.3.
[test/fixtures/helm-v4.3.3](test/fixtures/helm-v4.3.3/README.md) describes them and how to
record them again.

To include the PostgreSQL release storage test, set
`HELM_TEST_POSTGRES_CONNECTION_STRING` to the URL of a disposable database before
running `npm test`. The test creates Helm tables and writes sample releases.

### Verify a chart cache hit

Compare a chart and its provenance file with the digest layout on disk. The
fixtures also check that the cache treats an empty or mismatched entry as a
miss.

```sh
npm run build
node --test dist/test/content-cache.test.js
```

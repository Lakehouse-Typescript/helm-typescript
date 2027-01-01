# Helm TypeScript

Render a Helm chart locally to see the Kubernetes resources a release will create. The TypeScript SDK and CLI also let you lint charts, manage dependencies and install or upgrade releases in Node.js.

Node.js 22.19+ · [`helm-typescript` on npm](https://www.npmjs.com/package/helm-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Start in a fresh directory. Create `my-chart`, run the linter and preview a Deployment with three replicas.

```sh
npm install helm-typescript
npx helm create ./my-chart
npx helm lint ./my-chart
npx helm template preview ./my-chart --set replicaCount=3 --show-only templates/deployment.yaml
```

The YAML shows `kind: Deployment` and `replicas: 3`. The `--set` override applies to this preview. The chart keeps its original defaults.

## Optional drivers

Install the packages for your storage and plugin choices alongside `helm-typescript`.
Helm loads each driver when you select its feature.

| Feature | Install command |
| --- | --- |
| PostgreSQL release storage with `HELM_DRIVER=sql` | `npm install postgres` |
| WebAssembly plugins with `runtime: extism/v1` | `npm install @extism/extism` |

## Command line

Use `npx helm --help` for options and `npx helm --version` to check the installed version.

From the directory containing `my-chart`, run `npx helm template preview ./my-chart --set replicaCount=1 --show-only templates/deployment.yaml`. Compare `spec.replicas` with the three-replica preview before deploying.

## Install from source

From the repository root, install this checkout in a temporary project. The last command prints the version of the installed `helm` CLI.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/helm" --version
```

## Guides

[Render a chart in TypeScript](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/GUIDE.md#render-an-offline-chart) · [CLI reference](docs/cli.md) · [SDK guide](docs/sdk.md) · [Development](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/GUIDE.md#development)

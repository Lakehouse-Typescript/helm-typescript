# Helm TypeScript - Render Helm charts and manage Kubernetes releases

Render a Helm chart locally to see the Kubernetes resources a release will create. The TypeScript SDK and CLI also let you lint charts, manage dependencies and install or upgrade releases in Node.js.

Node.js 22.19+ · [`helm-typescript` on npm](https://www.npmjs.com/package/helm-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Preview a three-replica Deployment while keeping the chart defaults intact. In a fresh directory, create `my-chart`, lint it and render the template.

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

Run `npx helm --help` to see available options. Run `npx helm --version` to check the installed version.

From the directory containing `my-chart`, run `npx helm template preview ./my-chart --set replicaCount=1 --show-only templates/deployment.yaml`. Compare `spec.replicas` with the three-replica preview before deploying.

## Install from source

### Run the local CLI

After `npm install` and `npm run build` in the repository root, use these commands to see the options and version for `helm`.

```sh
npm run --silent cli -- --help
npm run --silent cli -- --version
```

### Test the npm archive

Pack the checkout and install the archive in a temporary project. The final command prints the version of `helm` from that project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
"$app/node_modules/.bin/helm" --version
```

## Guides

[Render a chart in TypeScript](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/GUIDE.md#render-an-offline-chart) · [CLI reference](docs/cli.md) · [SDK guide](docs/sdk.md) · [Development](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/GUIDE.md#development)

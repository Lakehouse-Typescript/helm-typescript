# Helm TypeScript — Kubernetes chart SDK and CLI

Create, lint and render Helm charts in Node.js. Preview Kubernetes manifests locally, manage chart dependencies and prepare releases with the TypeScript SDK or CLI.

Node.js 22.19+ · [`helm-typescript` on npm](https://www.npmjs.com/package/helm-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Generate a chart and preview a Deployment with three replicas.

```sh
npm install helm-typescript
npx helm create ./my-chart
npx helm lint ./my-chart
npx helm template preview ./my-chart --set replicaCount=3 --show-only templates/deployment.yaml
```

Look for `kind: Deployment` and `replicas: 3` in the rendered YAML. The override applies to this preview. The chart keeps its original defaults.

## Guides

[Render a chart in TypeScript](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/GUIDE.md#render-an-offline-chart) · [CLI reference](docs/cli.md) · [SDK guide](docs/sdk.md) · [Development](https://github.com/Lakehouse-Typescript/helm-typescript/blob/main/GUIDE.md#development)

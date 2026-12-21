# Helm TypeScript

Helm TypeScript brings Helm v4.3.3 chart workflows to a TypeScript SDK and command-line tool.

[Quick start](#quick-start) · [Guides](#guides) · [Development](#development) · [License](#license)

## Quick start

Use Node.js 22.19 or later. Install the package and render a new chart locally.

```sh
npm install helm-typescript
npx helm-typescript create ./my-chart
npx helm-typescript lint ./my-chart
npx helm-typescript template preview ./my-chart
```

The commands create a chart directory, check its contents, and print the
rendered Kubernetes manifests.

## Guides

[Guide index](docs/index.md)

- [Command line](docs/cli.md)
- [TypeScript SDK](docs/sdk.md)

## Development

```sh
npm ci
npm run build
npm run typecheck
npm test
```

## License

Apache License 2.0. See [LICENSE](LICENSE).

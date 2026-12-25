# Helm TypeScript

Node.js 22.19.0+ · [npm][lh-pkg] · [Ecosystem][lh-hub]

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
- [Differences from Helm](docs/differences.md)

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

## License

Apache License 2.0. See [LICENSE](LICENSE). [LICENSES](LICENSES/README.md) lists the Go projects
whose code was ported.

[lh-pkg]: https://www.npmjs.com/package/helm-typescript
[lh-hub]: https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs

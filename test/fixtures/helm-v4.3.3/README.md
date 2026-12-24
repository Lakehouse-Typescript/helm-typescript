The expected manifest was generated with Helm 4.3.3 from the repository root.

```sh
helm template demo test/fixtures/helm-v4.3.3/compat --namespace demo --kube-version 1.28.4 > test/fixtures/helm-v4.3.3/expected.yaml
```

`cli-commands.json` and `cli-completions.json` hold what Helm 4.3.3 prints for many command lines, most of them wrong on
purpose. They were recorded with `scripts/record-helm-output.mjs`.

`releases/` holds what Helm prints and sends to a cluster for installs, upgrades, rollbacks and the other release
commands. It was recorded with `scripts/record-release-scenarios.mjs`.

`go/` holds what Helm's own Go code answers to about 3,200 inputs, one file per area. The inputs were chosen from random
ones so that together they reach almost all of the ported code. `scripts/record-go-results.mjs` records the answers
again with the Go program in `scripts/go-tools/run-cases`, and `test/go-cases.ts` holds the same areas for
helm-typescript. To add a case, write its input into the file of its area and run the script. Leave out cases whose
answer depends on the order of Go's maps.

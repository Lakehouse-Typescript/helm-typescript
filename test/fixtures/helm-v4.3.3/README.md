The expected manifest was generated with Helm 4.3.3 from the repository root.

```sh
helm template demo test/fixtures/helm-v4.3.3/compat --namespace demo --kube-version 1.28.4 > test/fixtures/helm-v4.3.3/expected.yaml
```

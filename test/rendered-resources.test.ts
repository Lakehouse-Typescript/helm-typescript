import assert from "node:assert/strict";
import test from "node:test";
import "./isolated-home.js";
import { readKubernetesDocuments } from "../src/kubernetes/kubernetes-yaml.js";
import { formatRenderedChart, renderedResources } from "../src/render-api.js";

test("adjacent JSON objects retain original text, multibyte characters and exact integers", () => {
  const first = ' \t{"kind":"ConfigMap","data":{"text":"hà nội 🪐"}}';
  const second = '\r\n {"id":9007199254740993}';
  const pieces = [first, ...Array<string>(256).fill(second)];
  const stream = pieces.join("") + "\t\n\u0085\u3000";
  const docs = [...readKubernetesDocuments(stream)];
  assert.deepEqual(docs.map(({ text }) => text), pieces);
  assert.deepEqual(docs.at(-1)?.object, { id: 9007199254740993n });
  const mixed = [...readKubernetesDocuments(first + "\n---\nkind: Service\n")];
  assert.deepEqual(mixed[1]?.object, { kind: "Service" });
  const malformed = readKubernetesDocuments(first + second + "\n{bad");
  assert.equal(malformed.next().done, false);
  assert.equal(malformed.next().done, false);
  assert.throws(() => malformed.next(), /invalid character 'b'/u);
});

test("reads a rendered chart in install order with exact Kubernetes values and template paths", () => {
  const source = "receipts/templates/sales.yaml";
  const crd = "receipts/charts/child/crds/receipts.yaml";
  const files = new Map([
    [source, `apiVersion: v1
kind: Service
metadata: { name: sales }
spec:
  selector: { shard: "007", active: "true" }
  ports: [{ port: 8080 }]
---
apiVersion: v1
kind: ConfigMap
metadata: { name: values }
data:
  id: "9007199254740993"
  payload: |
    receipts
    ---
    region: "north"
---
# comment
---
apiVersion: sales.example/v1
kind: Receipt
metadata: { name: ticket }
spec: { id: 9007199254740993, sku: "007", previous: null }
`],
    [crd, "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\nmetadata: { name: receipts.sales.example }\n"],
    ["receipts/templates/z.yaml", "apiVersion: v1\nkind: ConfigMap\nmetadata: { name: last }\n"],
    ["receipts/templates/job.yaml", "apiVersion: batch/v1\nkind: Job\nmetadata: { annotations: { helm.sh/hook: post-install } }\n"],
    ["receipts/templates/NOTES.txt", "Install complete"],
    ["receipts/templates/_helpers.tpl", "partial"],
  ]);
  const resources = renderedResources(files);
  assert.deepEqual(resources.map(({ source: file, object }) => [file, object.kind]), [
    [crd, "CustomResourceDefinition"],
    [source, "ConfigMap"],
    ["receipts/templates/z.yaml", "ConfigMap"],
    [source, "Service"],
    [source, "Receipt"],
  ]);
  assert.deepEqual(resources[1]?.object.data, { id: "9007199254740993", payload: 'receipts\n---\nregion: "north"\n' });
  assert.deepEqual(resources[3]?.object.spec, { selector: { shard: "007", active: "true" }, ports: [{ port: 8080 }] });
  assert.deepEqual(resources[4]?.object.spec, { id: 9007199254740993n, sku: "007", previous: null });
  assert.match(resources[4]?.json ?? "", /"id":9007199254740993\b/u);
  const yaml = formatRenderedChart(files, { skipHooks: true, releaseManifest: true });
  assert.deepEqual(resources.map(({ object, json }) => ({ object, text: json })), [...readKubernetesDocuments(yaml)]);
});

test("identifies the template with an invalid resource and leaves empty files out", () => {
  const parse = (text: string) => renderedResources(new Map([["demo/templates/output.yaml", text]]));
  assert.deepEqual(parse("---\n# empty\n---\nnull\n"), []);
  for (const text of ["kind: Service", "apiVersion: v1", "1", "kind: ["]) {
    assert.throws(() => parse(text), /demo\/templates\/output\.yaml/u);
  }
});

test("keeps Helm release newlines in literal blocks, including the end of the template", () => {
  for (const style of ["|", "|+", "|-", ">", ">+", ">-"]) {
    for (const tail of ["", "\n", "\n\n"]) {
      const content = `apiVersion: v1\nkind: ConfigMap\ndata:\n  value: ${style}\n    hello${tail}`;
      const files = new Map([["demo/templates/config.yaml", content]]);
      const stream = formatRenderedChart(files, { skipHooks: true, releaseManifest: true });
      assert.deepEqual(renderedResources(files)[0]?.object, [...readKubernetesDocuments(stream)][0]?.object);
    }
  }
});

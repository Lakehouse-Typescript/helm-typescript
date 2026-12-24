/**
 * Records what the real Helm does with releases, so that the tests can compare helm-typescript with it.
 * The scenarios are in test/release-scenarios.ts. After a change there, run:
 *
 *   npm run build && HELM=/path/to/helm node scripts/record-release-scenarios.mjs [part of a scenario's name]
 */
import { mkdir, writeFile } from "node:fs/promises";
import { getRecordingFile, runScenario } from "../dist/test/release-scenario-runner.js";
import { scenarios } from "../dist/test/release-scenarios.js";

const helm = process.env.HELM ?? "helm";
const [, , filter = ""] = process.argv;
const maxScenarios = 4;

const optional = (name, value) => value === undefined ? {} : { [name]: value };
const readText = (values) => values === undefined || values[0].length === 0 ? undefined : values[0].toString("utf8");

const names = Object.keys(scenarios).filter((name) => name.includes(filter));
await mkdir(new URL(".", getRecordingFile("any")), { recursive: true });
await Promise.all(Array.from({ length: maxScenarios }, async () => {
  for (let name = names.shift(); name !== undefined; name = names.shift()) {
    await writeFile(getRecordingFile(name), await runScenario([helm], scenarios[name], decodeKubernetesProtobuf));
    process.stdout.write(`Recorded ${name}\n`);
  }
}));

/** Reads the few messages that Helm sends as Protobuf: Secrets, ConfigMaps and the options for deleting them. */
function decodeKubernetesProtobuf(body) {
  if (body.subarray(0, 4).toString("latin1") !== "k8s\0") throw new Error("Helm sent a body in an unknown format");
  const wrapper = readMessage(body.subarray(4));
  const type = readMessage(wrapper.get(1)[0]);
  const kind = readText(type.get(2));
  const message = readMessage(wrapper.get(2)?.[0] ?? Buffer.alloc(0));
  if (kind === "DeleteOptions") return { kind };
  if (kind !== "Secret" && kind !== "ConfigMap") throw new Error(`Helm sent a ${kind} as Protobuf`);
  const metadata = readMessage(message.get(1)[0]);
  const labels = readMap(metadata.get(11), (value) => value.toString("utf8"));
  return {
    apiVersion: readText(type.get(1)),
    kind,
    metadata: {
      name: readText(metadata.get(1)),
      ...optional("namespace", readText(metadata.get(3))),
      ...optional("resourceVersion", readText(metadata.get(6))),
      ...optional("labels", labels),
    },
    data: readMap(message.get(2), (value) => value.toString(kind === "Secret" ? "base64" : "utf8")),
    ...(kind === "Secret" ? optional("type", readText(message.get(3))) : {}),
  };
}

function readMap(entries, readValue) {
  if (entries === undefined) return undefined;
  return Object.fromEntries(entries.map((entry) => {
    const fields = readMessage(entry);
    return [fields.get(1)?.[0].toString("utf8") ?? "", readValue(fields.get(2)?.[0] ?? Buffer.alloc(0))];
  }));
}

/** Reads the fields of a message by number. Numbers are skipped, since none of them matters here. */
function readMessage(bytes) {
  const fields = new Map();
  let offset = 0;
  const readNumber = () => {
    let value = 0;
    for (let factor = 1; ; factor *= 128) {
      const byte = bytes[offset++];
      value += (byte & 127) * factor;
      if (byte < 128) return value;
    }
  };
  while (offset < bytes.length) {
    const tag = readNumber();
    if ((tag & 7) === 0) readNumber();
    else if ((tag & 7) === 2) {
      const length = readNumber();
      const number = tag >>> 3;
      fields.set(number, [...fields.get(number) ?? [], bytes.subarray(offset, offset += length)]);
    } else throw new Error(`unexpected Protobuf type ${tag & 7}`);
  }
  return fields;
}

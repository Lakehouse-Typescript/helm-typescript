import { errorMessage } from "../compat/go-errors.js";
import { writeYamlDocuments } from "../compat/yaml/go-yaml-node-writer.js";
import { coreTagPrefix, noComments, parseCommentedYaml, type YamlDocument, type YamlNode } from "../compat/yaml/go-yaml-parser.js";
import { trimGoSpace } from "../compat/go-string.js";

/*
 * Reads and writes streams of resources like the kyaml library of Kustomize, which Helm uses to send
 * manifests through a post-renderer. Everything that a chart author wrote stays, down to the comments.
 */

export interface Resource {
  readonly document: YamlDocument;
  /** The resource was an item of a list. Only the others get a number, which counts as metadata. */
  readonly isListItem: boolean;
}

const indexAnnotations = ["config.kubernetes.io/index", "internal.config.kubernetes.io/index"];
/** Kustomize keeps the old and the new name of these annotations in step. */
const renamedAnnotations = [
  ["config.kubernetes.io/path", "internal.config.kubernetes.io/path"],
  ["config.k8s.io/id", "internal.config.kubernetes.io/id"],
] as const;

/** Reads a stream of resources. The items of a lone list become resources of their own. */
export function readResources(source: string): Resource[] {
  const texts = splitResourceStream(source.replaceAll("\r\n", "\n"));
  const resources: Resource[] = [];
  for (const text of texts) {
    let document: YamlDocument | undefined;
    try {
      document = parseCommentedYaml(text);
    } catch (error) {
      throw new Error(`MalformedYAMLError: ${errorMessage(error)}`, { cause: error });
    }
    if (!document || isNull(document.root)) continue;

    const resource = { document, isListItem: false };
    checkAnnotations(resource);
    const items = getField(document.root, "items");
    const isList = ["List", "ResourceList"].includes(getText(getField(document.root, "kind")));
    if (texts.length > 1 || !isList || !items && !getField(document.root, "functionConfig")) resources.push(resource);
    else for (const root of items?.children ?? []) resources.push({ document: { root, comments: noComments }, isListItem: true });
  }
  return resources;
}

/** Writes resources as one stream, without the annotations that Kustomize keeps for itself. */
export function writeResources(resources: readonly Resource[]): string {
  for (const { document: { root } } of resources) {
    const annotations = getAnnotations(root);
    if (annotations) for (const name of indexAnnotations) removeField(annotations, name);
    removeEmptyAnnotations(root);
  }
  return writeYamlDocuments(resources.map(({ document }) => document));
}

export function getAnnotation({ document: { root } }: Resource, name: string): string {
  const annotations = getAnnotations(root);
  return annotations ? getText(getField(annotations, name)) : "";
}

/** Whether there is anything that identifies the resource. */
export function hasMetadata({ document: { root }, isListItem }: Resource): boolean {
  if (!isListItem || isNull(root)) return true;
  const metadata = getField(root, "metadata");
  return [getField(root, "apiVersion"), getField(root, "kind"), ...["name", "namespace", "labels", "annotations"].map((name) => metadata && getField(metadata, name))]
    .some((node) => node && !isEmpty(node));
}

export function setAnnotation(resource: Resource, name: string, value: string): void {
  const { root } = resource.document;
  if (isNull(root)) return;
  checkAnnotations(resource);
  removeEmptyAnnotations(root);
  const annotations = getOrAddMapping(getOrAddMapping(root, "metadata"), "annotations");
  const key = findField(annotations, name);
  const existing = annotations.children[key + 1];
  if (key >= 0 && existing) annotations.children[key + 1] = newScalar(value, existing.style);
  else annotations.children.push(newScalar(name, "plain"), newScalar(value, "single"));
}

export function removeAnnotation({ document: { root } }: Resource, name: string): void {
  const annotations = getAnnotations(root);
  if (annotations) removeField(annotations, name);
}

/** Checks that annotations can be added, and copies those that Kustomize has renamed. */
function checkAnnotations(resource: Resource): void {
  const { document } = resource;
  checkMapping(document.root);
  const metadata = getField(document.root, "metadata");
  if (metadata && !isNull(metadata)) checkMapping(metadata);
  const annotations = metadata && getField(metadata, "annotations");
  // An empty value is removed, so its kind does not matter.
  if (annotations && annotations.children.length > 0) checkMapping(annotations);
  if (!annotations) return;
  for (const [oldName, newName] of renamedAnnotations) {
    const oldValue = getAnnotation(resource, oldName);
    const newValue = getAnnotation(resource, newName);
    if (newValue === "" && oldValue !== "") setAnnotation(resource, newName, oldValue);
    else if (newValue !== "" && oldValue === "") setAnnotation(resource, oldName, newValue);
  }
}

const kindNames = { scalar: "ScalarNode", sequence: "SequenceNode", mapping: "MappingNode", alias: "AliasNode" } as const;

function checkMapping(node: YamlNode): void {
  if (node.kind === "mapping") return;
  const contents = writeYamlDocuments([{ root: node, comments: noComments }]);
  throw new Error(`wrong node kind: expected MappingNode but got ${kindNames[node.kind]}: node contents:\n${contents}`);
}

/** Splits at each line that starts with "---". Only a comment may follow the dashes. */
function splitResourceStream(source: string): string[] {
  const texts: string[] = [];
  let start = 0;
  for (const match of source.matchAll(/\n---([^\n]*)\n/gu)) {
    const rest = trimGoSpace(match[1] ?? "");
    if (rest !== "" && !rest.startsWith("#")) throw new Error(`invalid document separator: ${trimGoSpace(match[0])}`);
    texts.push(`${source.slice(start, match.index)}\n`);
    start = match.index + match[0].length;
  }
  texts.push(source.slice(start));
  return texts;
}

function getAnnotations(root: YamlNode): YamlNode | undefined {
  const metadata = getField(root, "metadata");
  const annotations = metadata && getField(metadata, "annotations");
  return annotations?.kind === "mapping" ? annotations : undefined;
}

function removeEmptyAnnotations(root: YamlNode): void {
  const metadata = getField(root, "metadata");
  if (!metadata) return;
  removeField(metadata, "annotations", true);
  removeField(root, "metadata", true);
}

function getOrAddMapping(parent: YamlNode, name: string): YamlNode {
  const existing = getField(parent, name);
  if (existing) return existing;
  const node: YamlNode = { kind: "mapping", line: 0, tag: "", value: "", implicit: true, style: "plain", children: [] };
  parent.children.push(newScalar(name, "plain"), node);
  return node;
}

function newScalar(value: string, style: YamlNode["style"]): YamlNode {
  return { kind: "scalar", line: 0, tag: "", value, implicit: style === "plain", style, children: [] };
}

function findField(node: YamlNode, name: string): number {
  return node.kind === "mapping" ? node.children.findIndex((key, index) => index % 2 === 0 && key.value === name) : -1;
}

function getField(node: YamlNode, name: string): YamlNode | undefined {
  const index = findField(node, name);
  return index < 0 ? undefined : node.children[index + 1];
}

/** Removes the first field with this name, or the first empty one. */
function removeField(node: YamlNode, name: string, onlyEmpty = false): void {
  if (node.kind !== "mapping") return;
  const index = node.children.findIndex((key, place) =>
    place % 2 === 0 && key.value === name && !(onlyEmpty && (node.children[place + 1]?.children.length ?? 0) > 0));
  if (index >= 0) node.children.splice(index, 2);
}

function getText(node: YamlNode | undefined): string {
  return node && !isNull(node) ? node.value : "";
}

function isNull({ kind, tag, style, value }: YamlNode): boolean {
  if (tag !== "" && tag !== "!") return tag === `${coreTagPrefix}null` || tag === "!!null";
  return kind === "scalar" && style === "plain" && ["", "~", "null", "Null", "NULL"].includes(value);
}

function isEmpty(node: YamlNode): boolean {
  return isNull(node) || (node.kind === "mapping" || node.kind === "sequence") && node.children.length === 0;
}

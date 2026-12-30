import { formatGoValue } from "../compat/go-format.js";
import { quoteGoString } from "../compat/go-quote.js";
import { sortLikeGo } from "../compat/go-sort.js";
import { kubernetesKinds, kubernetesTypes } from "./kubernetes-merge-types.js";
import { isRecord, setField } from "../record.js";
import { compareUtf8 } from "../string-order.js";

/*
 * Creates the "strategic merge patches" that Kubernetes uses for its own types. They can change single items of
 * lists such as the containers of a pod. This follows CreateThreeWayMergePatch in k8s.io/apimachinery v0.37.2
 * (Apache License 2.0), so that Kubernetes gets the same patches as from Helm.
 */

type JsonObject = Record<string, unknown>;

const orderPrefix = "$setElementOrder/";
const deletedValuesPrefix = "$deleteFromPrimitiveList/";
const retainKeysField = "$retainKeys";

/** What the types of Kubernetes say about one field. */
interface FieldRule {
  /** The type of the field, or of its items for a list. */
  readonly type: string;
  readonly strategy: string;
  /** Whether a patch lists the fields that stay, so that all others go away. */
  readonly retainsKeys: boolean;
  /** The field that identifies an item of a list. */
  readonly mergeKey: string;
}

interface DiffOptions {
  readonly ignoresChanges: boolean;
  readonly ignoresDeletions: boolean;
  readonly retainsKeys: boolean;
}

/** Finds the type of a kind that belongs to Kubernetes itself. */
export function findKubernetesType(apiVersion: string, kind: string): string | undefined {
  const name = `${apiVersion}/${kind}`;
  return Object.hasOwn(kubernetesKinds, name) ? kubernetesKinds[name] : undefined;
}

export function createStrategicPatch(previous: JsonObject, target: JsonObject, live: JsonObject, type: string): JsonObject {
  const changes = diffObjects(structuredClone(live), target, type, { ignoresChanges: false, ignoresDeletions: true, retainsKeys: false });
  const deletions = diffObjects(structuredClone(previous), target, type, { ignoresChanges: true, ignoresDeletions: false, retainsKeys: false });
  return combinePatches(deletions, changes, type);
}

function diffObjects(original: JsonObject, modified: JsonObject, type: string, options: DiffOptions): JsonObject {
  const patch: JsonObject = {};
  for (const [name, value] of Object.entries(modified)) {
    const before = Object.hasOwn(original, name) ? original[name] : undefined;
    if (isRecord(before) && isRecord(value)) diffObjectField(name, before, value, patch, type, options);
    else if (Array.isArray(before) && Array.isArray(value)) diffListField(name, before, value, patch, type, options);
    else if (!options.ignoresChanges && !isSameValue(before, value)) setField(patch, name, value);
  }
  const removed = Object.keys(original).filter((name) => !Object.hasOwn(modified, name));
  if (!options.ignoresDeletions) for (const name of removed) setField(patch, name, null);

  const retained = options.retainsKeys ? Object.keys(modified).filter((name) => modified[name] !== null) : [];
  if (retained.length > 0 && (Object.keys(patch).length > 0 || removed.some((name) => original[name] !== null))) {
    patch[retainKeysField] = retained.sort(compareUtf8);
  }
  return patch;
}

function diffObjectField(name: string, original: JsonObject, modified: JsonObject, patch: JsonObject, type: string, options: DiffOptions): void {
  const rule = findRule(() => lookUpField(type, name), original, modified);
  if (!rule) return;
  if (rule.strategy === "replace") {
    if (!options.ignoresChanges) setField(patch, name, modified);
    return;
  }
  const difference = diffObjects(original, modified, rule.type, { ...options, retainsKeys: rule.retainsKeys });
  if (Object.keys(difference).length > 0) setField(patch, name, difference);
}

function diffListField(name: string, original: unknown[], modified: readonly unknown[], patch: JsonObject, type: string, options: DiffOptions): void {
  const rule = findRule(() => lookUpListField(type, name), original, modified);
  if (!rule) return;
  if (rule.strategy !== "merge") {
    if (!options.ignoresChanges && !isSameValue(original, modified)) setField(patch, name, modified);
    return;
  }
  const { changed, deletedValues, order } = diffLists(original, modified, rule, { ...options, retainsKeys: rule.retainsKeys });
  if (changed.length > 0) setField(patch, name, changed);
  if (deletedValues.length > 0) patch[deletedValuesPrefix + name] = deletedValues;
  if (order.length > 0) patch[orderPrefix + name] = order;
}

/** An unknown field only matters if it changes. */
function findRule(lookUp: () => FieldRule, original: unknown, modified: unknown): FieldRule | undefined {
  try {
    return lookUp();
  } catch (error) {
    if (isSameValue(original, modified)) return undefined;
    throw error;
  }
}

interface ListDifference {
  readonly changed: readonly unknown[];
  readonly deletedValues: readonly unknown[];
  readonly order: readonly unknown[];
}

function diffLists(original: unknown[], modified: readonly unknown[], rule: FieldRule, options: DiffOptions): ListDifference {
  if (original.length === 0) return { changed: options.ignoresChanges ? [] : modified, deletedValues: [], order: [] };
  const itemType = getItemType(original, modified);
  if (itemType === "list") throw new Error("lists of lists are not supported");

  if (itemType !== "object") {
    // This sorts the original list too, as Kubernetes does, so a list that is not sorted always gets an order.
    sortByText(original, (item) => item);
    const { added, deleted } = diffValues(original, modified);
    const changed = options.ignoresChanges ? [] : sortByOrder(added, modified, "");
    const deletedValues = options.ignoresDeletions ? [] : removeDuplicates(deleted);
    const needsOrder = deletedValues.length > 0 || !options.ignoresChanges && !isSameValue(original, modified);
    return { changed, deletedValues, order: needsOrder ? modified : [] };
  }

  const { mergeKey } = rule;
  const { changed, deleted } = diffItems(original as JsonObject[], modified as readonly JsonObject[], rule, options);
  const items = [...sortByOrder(changed, modified, mergeKey), ...deleted];
  const isOrderSame = original.length === modified.length
    && modified.every((item, index) => isSameValue(getMergeValue(original[index], mergeKey), getMergeValue(item, mergeKey)));
  const needsOrder = items.length > 0 || !options.ignoresChanges && !isOrderSame;
  return { changed: items, deletedValues: [], order: needsOrder ? modified.map((item) => createItem(mergeKey, getMergeValue(item, mergeKey))) : [] };
}

/** Compares two lists of texts or numbers. The original has to be sorted. */
function diffValues(original: readonly unknown[], modified: readonly unknown[]): { readonly added: unknown[]; readonly deleted: unknown[] } {
  const sorted = [...modified];
  sortByText(sorted, (item) => item);
  const added: unknown[] = [];
  const deleted: unknown[] = [];
  forEachPair(original, sorted, toText, (before, after) => {
    if (before === undefined) added.push(after);
    else if (after === undefined) deleted.push(before);
  });
  return { added, deleted };
}

/** Compares two lists of objects, whose merge key tells which items belong together. */
function diffItems(original: readonly JsonObject[], modified: readonly JsonObject[], rule: FieldRule, options: DiffOptions): { readonly changed: JsonObject[]; readonly deleted: JsonObject[] } {
  const { mergeKey } = rule;
  const [before, after] = [original, modified].map((list) => {
    const sorted = [...list];
    sortByText(sorted, (item) => item[mergeKey]);
    return sorted;
  }) as [JsonObject[], JsonObject[]];
  const changed: JsonObject[] = [];
  const deleted: JsonObject[] = [];
  forEachPair(before, after, (item) => toText(getMergeValue(item, mergeKey)), (oldItem, newItem) => {
    if (!oldItem) {
      if (!options.ignoresChanges && newItem) changed.push(newItem);
    } else if (!newItem) {
      if (!options.ignoresDeletions) deleted.push({ ...createItem(mergeKey, oldItem[mergeKey]), $patch: "delete" });
    } else {
      const difference = diffObjects(oldItem, newItem, rule.type, options);
      if (Object.keys(difference).length > 0) changed.push({ ...difference, ...createItem(mergeKey, newItem[mergeKey]) });
    }
  });
  return { changed, deleted };
}

/** Goes through two sorted lists and passes on the items that have the same text together. */
function forEachPair<T>(left: readonly T[], right: readonly T[], getText: (item: T) => string, visit: (left: T | undefined, right: T | undefined) => void): void {
  let leftIndex = 0;
  let rightIndex = 0;
  while (leftIndex < left.length || rightIndex < right.length) {
    const leftText = leftIndex < left.length ? getText(left[leftIndex] as T) : undefined;
    const rightText = rightIndex < right.length ? getText(right[rightIndex] as T) : undefined;
    const order = leftText === undefined ? 1 : rightText === undefined ? -1 : compareUtf8(leftText, rightText);
    visit(order <= 0 ? left[leftIndex] : undefined, order >= 0 ? right[rightIndex] : undefined);
    if (order <= 0) leftIndex += 1;
    if (order >= 0) rightIndex += 1;
  }
}

/** Adds the changes to a patch that has only deletions so far. */
function combinePatches(deletions: JsonObject, changes: JsonObject, type: string): JsonObject {
  const result = { ...deletions };
  const rest = { ...changes };
  for (const [name, order] of Object.entries(changes)) {
    if (!name.startsWith(orderPrefix)) continue;
    delete rest[name];
    if (Object.hasOwn(deletions, name) && !isSameValue(deletions[name], order)) throw new Error("invalid patch format of setElementOrder list");
    result[name] = order;
    const field = name.slice(orderPrefix.length);
    const list = combineOrderedLists(result[field], rest[field], order as readonly unknown[], lookUpListField(type, field));
    if (list) setField(result, field, list);
    delete rest[field];
  }

  for (const [name, value] of Object.entries(rest)) {
    const before = Object.hasOwn(result, name) ? result[name] : undefined;
    let combined = value;
    if (name === retainKeysField) {
      if (before !== undefined && !isSameValue(before, value)) {
        throw new Error(`${toText(before)} and ${toText(value)} are not deep equal: this may happen when calculating the 3-way diff patch`);
      }
    } else if (isRecord(before) && isRecord(value)) {
      const rule = lookUpField(type, name);
      if (rule.strategy !== "replace") combined = combinePatches(before, value, rule.type);
    } else if (Array.isArray(before) && Array.isArray(value)) {
      const rule = lookUpListField(type, name);
      if (rule.strategy === "merge") combined = combineLists(before, value, rule);
    }
    setField(result, name, combined);
  }
  return result;
}

function combineOrderedLists(deletions: unknown, changes: unknown, order: readonly unknown[], rule: FieldRule): readonly unknown[] | undefined {
  const deleted = Array.isArray(deletions) ? deletions : [];
  const changed = Array.isArray(changes) ? changes : [];
  checkOrder(changed, order, rule.mergeKey);
  if (deletions === undefined && changes === undefined) return undefined;
  const combined = deletions === undefined ? changed : changes === undefined ? deleted
    : rule.strategy === "merge" ? combineLists(deleted, changed, rule) : changed;
  return arrangeItems(combined, order, deleted, rule.mergeKey);
}

/** The changed items have to be in the same order as in the list that sets the order. */
function checkOrder(changed: readonly unknown[], order: readonly unknown[], mergeKey: string): void {
  if (changed.length === 0 || order.length === 0) return;
  const items = changed.filter((item) => !isDeletion(item));
  let index = 0;
  for (const item of order) {
    if (index < items.length && isSameValue(getMergeValue(items[index], mergeKey), getMergeValue(item, mergeKey))) index += 1;
  }
  if (index < items.length) throw new Error(`The order in patch list:\n${toText(changed)}\n doesn't match $setElementOrder list:\n${toText(order)}\n`);
}

function combineLists(deletions: readonly unknown[], changes: readonly unknown[], rule: FieldRule): readonly unknown[] {
  if (deletions.length === 0 && changes.length === 0) return deletions;
  getItemType(deletions, changes);
  const { mergeKey } = rule;
  const result = [...deletions];
  for (const change of changes) {
    const value = getMergeValue(change, mergeKey);
    const index = result.findIndex((item) => isRecord(item) && isSameValue(item[mergeKey], value));
    if (index < 0) result.push(change);
    else result[index] = combinePatches(result[index] as JsonObject, change as JsonObject, rule.type);
  }
  return arrangeItems(result, changes, deletions, mergeKey);
}

/** Puts the items in the given order, and the other items between them in the order that they had before. */
function arrangeItems(items: readonly unknown[], order: readonly unknown[], previousOrder: readonly unknown[], mergeKey: string): readonly unknown[] {
  const first = sortByOrder(items.filter((item) => findPosition(order, item, mergeKey) >= 0), order, mergeKey);
  const others = sortByOrder(items.filter((item) => findPosition(order, item, mergeKey) < 0), previousOrder, mergeKey);
  const result: unknown[] = [];
  while (first.length > 0 || others.length > 0) {
    const [next, other] = [first[0], others[0]];
    const [position, otherPosition] = [next, other].map((item) => item === undefined ? -1 : findPosition(previousOrder, item, mergeKey)) as [number, number];
    const takesOther = next === undefined || other !== undefined && otherPosition >= 0 && position >= 0 && otherPosition < position;
    result.push(takesOther ? others.shift() : first.shift());
  }
  return result;
}

/** Sorts items by their place in another list. Deletions come last. */
function sortByOrder(items: readonly unknown[], order: readonly unknown[], mergeKey: string): unknown[] {
  if (mergeKey !== "") for (const item of [...items, ...order]) getMergeValue(item, mergeKey);
  const kept = items.filter((item) => !isDeletion(item));
  return [
    ...kept.sort((left, right) => findPosition(order, left, mergeKey) - findPosition(order, right, mergeKey)),
    ...items.filter(isDeletion),
  ];
}

function findPosition(list: readonly unknown[], item: unknown, mergeKey: string): number {
  const value = getMergeValue(item, mergeKey);
  return list.findIndex((other) => isSameValue(getMergeValue(other, mergeKey), value));
}

/** The value that identifies an item: the merge key of an object, or the item itself. */
function getMergeValue(item: unknown, mergeKey: string): unknown {
  if (mergeKey === "" || !isRecord(item)) return item;
  if (!Object.hasOwn(item, mergeKey)) throw new Error(`map: ${toText(item)} does not contain declared merge key: ${mergeKey}`);
  return item[mergeKey];
}

function createItem(mergeKey: string, value: unknown): JsonObject {
  return { [mergeKey]: value };
}

function isDeletion(item: unknown): boolean {
  return isRecord(item) && item.$patch === "delete";
}

function removeDuplicates(values: readonly unknown[]): unknown[] {
  const result = [...values];
  for (let index = 0; index < result.length; index += 1) {
    for (let other = index + 1; other < result.length; other += 1) {
      if (!isSameValue(result[index], result[other])) continue;
      // The last item takes the free place.
      const last = result.pop();
      if (other < result.length) result[other] = last;
      other -= 1;
    }
  }
  return result;
}

/** Kubernetes calls equal items "less" than each other, which changes their order. */
function sortByText<T>(items: T[], getValue: (item: T) => unknown): void {
  sortLikeGo(items, (left, right) => compareUtf8(toText(getValue(left)), toText(getValue(right))) <= 0);
}

function getItemType(...lists: readonly (readonly unknown[])[]): string {
  const types = new Set(lists.flat().map((item) => {
    if (item === null) return "null";
    return Array.isArray(item) ? "list" : isRecord(item) ? "object" : typeof toGoValue(item);
  }));
  if (types.size > 1) throw new Error(`list element types are not identical: ${toText(lists)}`);
  for (const type of types) return type;
  throw new Error("no elements in any of the given slices");
}

function lookUpField(type: string, name: string): FieldRule {
  if (type === "{}" || type.startsWith("[]") || type === "") {
    const kind = type === "{}" ? "map" : type === "" ? "string" : "slice";
    throw new Error(`merging an object in json but data type is not struct, instead is: ${kind}`);
  }
  const fields = kubernetesTypes[type] ?? {};
  const field = Object.hasOwn(fields, name) ? name : Object.keys(fields).find((other) => other.toLowerCase() === name.toLowerCase());
  if (field === undefined) throw new Error(`unable to find api field in struct ${type.split("#", 1)[0] ?? ""} for the json field ${quoteGoString(name)}`);
  const [fieldType = "", strategies = "", mergeKey = ""] = fields[field]?.split("|") ?? [];
  return {
    type: fieldType,
    strategy: strategies.split(",").find((strategy) => strategy !== "retainKeys") ?? "",
    retainsKeys: strategies.split(",").includes("retainKeys"),
    mergeKey,
  };
}

function lookUpListField(type: string, name: string): FieldRule {
  const rule = lookUpField(type, name);
  // A list in the place of an object is sent as it is, so that Kubernetes can say what is wrong with it.
  if (!rule.type.startsWith("[]")) return { ...rule, strategy: "" };
  if (rule.type.startsWith("[][]")) throw new Error("unexpected slice of slice");
  return { ...rule, type: rule.type.slice(2) };
}

/** Compares JSON values. A whole number is the same as a number or as a bigint. */
export function isSameValue(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((item, index) => isSameValue(item, right[index]));
  if (isRecord(left) && isRecord(right)) {
    const names = Object.keys(left);
    return names.length === Object.keys(right).length && names.every((name) => Object.hasOwn(right, name) && isSameValue(left[name], right[name]));
  }
  return toGoValue(left) === toGoValue(right);
}

/** Whole numbers are of another type than others in Go. Large ones are bigints already, unless they had an exponent. */
function toGoValue(value: unknown): unknown {
  return Number.isSafeInteger(value) ? BigInt(value as number) : value;
}

/** The text of a JSON value in Go's error messages. */
export function toText(value: unknown): string {
  const convert = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(convert);
    return isRecord(item) ? Object.fromEntries(Object.entries(item).map(([key, child]) => [key, convert(child)])) : toGoValue(item);
  };
  return formatGoValue(convert(value));
}

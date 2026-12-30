import assert from "node:assert/strict";
import test from "node:test";
import { validateSingleSchema } from "../src/schema/schema.js";

function validate(schema: unknown, values: Record<string, unknown>) {
  return validateSingleSchema(Buffer.from(JSON.stringify(schema)), values);
}

test("validates draft-04 schemas and their exclusive bound keywords", () => {
  const result = validate({
    $schema: "https://json-schema.org/draft-04/schema#",
    type: "object",
    properties: { age: { type: "number", minimum: 0, exclusiveMinimum: true } },
  }, { age: 0 });
  assert.deepEqual(result, { errors: ["- at '/age': exclusiveMinimum: got 0, want 0"] });
});

test("validates draft-06 schemas and canonicalizes HTTP schema identifiers", () => {
  const result = validate({
    $schema: "http://json-schema.org/draft-06/schema#",
    type: "object",
    properties: { status: { const: "ready" }, age: { exclusiveMinimum: 0 } },
    required: ["status", "age"],
  }, { status: "pending", age: 0 });
  assert.ok("errors" in result);
  assert.deepEqual(result, {
    errors: [
      "- at '/status': value must be 'ready'",
      "- at '/age': exclusiveMinimum: got 0, want 0",
    ],
  });
});

test("follows Helm format assertion defaults for each draft", () => {
  const draft07 = validate({
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties: { email: { format: "email" } },
  }, { email: "not" });
  assert.deepEqual(draft07, { errors: ["- at '/email': 'not' is not valid email: missing @"] });

  const draft2019 = validate({
    $schema: "https://json-schema.org/draft/2019-09/schema",
    type: "object",
    properties: { email: { format: "email" } },
  }, { email: "not" });
  assert.deepEqual(draft2019, { errors: [] });
});

test("formats common validation failures with Helm wording", () => {
  const result = validate({
    type: "object",
    properties: {
      state: { enum: ["ready", "done"] },
      credentials: { type: "object", required: ["user", "token"] },
      candidates: { oneOf: [{ type: "string" }, { type: "number" }] },
      combined: { allOf: [{ type: "string" }, { minLength: 2 }] },
      extra: { properties: { known: { type: "string" } }, additionalProperties: false },
      items: { contains: { type: "string" } },
      conditional: { if: { properties: { enabled: { const: true } } }, then: { required: ["value"] } },
    },
  }, {
    state: "pending",
    credentials: {},
    candidates: true,
    combined: "x",
    extra: { x: 1, y: 2 },
    items: [1, 2],
    conditional: { enabled: true },
  });
  assert.deepEqual(result, {
    errors: [
      "- at '/state': value must be one of 'ready', 'done'",
      "- at '/credentials': missing properties 'user', 'token'",
      "- at '/candidates': 'oneOf' failed, none matched",
      "  - at '/candidates': got boolean, want string",
      "  - at '/candidates': got boolean, want number",
      "- at '/combined': 'allOf' failed",
      "  - at '/combined': minLength: got 1, want 2",
      "- at '/extra': additional properties 'x', 'y' not allowed",
      "- at '/items': no items match contains schema",
      "  - at '/items/0': got number, want string",
      "  - at '/items/1': got number, want string",
      "- at '/conditional': missing property 'value'",
    ],
  });
});

test("uses draft-2020-12 when a schema omits $schema", () => {
  const result = validate({
    type: "object",
    properties: { entries: { type: "array", prefixItems: [{ type: "string" }] } },
  }, { entries: [42] });
  assert.deepEqual(result, { errors: ["- at '/entries/0': got number, want string"] });
});

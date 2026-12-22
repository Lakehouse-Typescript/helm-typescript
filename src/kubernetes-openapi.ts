import { isRecord } from "./record.js";
import { HttpMethod, RequestContext } from "@kubernetes/client-node";
import { Ajv, type AnySchema, type ValidateFunction } from "ajv";
import { request as undiciRequest } from "undici";
import { kubernetesValidationValue } from "./kubernetes-json.js";
import { createHelmKubeConfig, getHelmKubeGroups, getHelmKubeRequestRateLimiter, type HelmReleaseStorageOptions } from "./release-storage.js";

export interface KubernetesOpenApiV2Document extends Readonly<Record<string, unknown>> {
  readonly definitions?: Readonly<Record<string, unknown>>;
}

export async function fetchKubernetesOpenApiV2(options: HelmReleaseStorageOptions): Promise<KubernetesOpenApiV2Document> {
  const kubeConfig = createHelmKubeConfig(options);
  const cluster = kubeConfig.getCurrentCluster();
  if (!cluster) throw new Error("no active Kubernetes cluster is configured");

  const server = cluster.server.replace(/\/+$/u, "");
  const requestContext = new RequestContext(`${server}/openapi/v2`, HttpMethod.GET);
  requestContext.setHeaderParam("Accept", "application/json");
  await kubeConfig.applySecurityAuthentication(requestContext);

  const headers: Record<string, string | string[]> = { ...requestContext.getHeaders() };
  const groups = getHelmKubeGroups(options);
  if (groups.length > 0) headers["Impersonate-Group"] = groups;
  const dispatcher = requestContext.getDispatcher();
  await getHelmKubeRequestRateLimiter(options).wait(options.signal);
  const response = await undiciRequest(requestContext.getUrl(), {
    method: requestContext.getHttpMethod(),
    headers,
    ...(dispatcher === undefined ? {} : { dispatcher }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const body = await response.body.text();
  if (response.statusCode < 200 || response.statusCode > 299) {
    throw new Error(`unable to load Kubernetes OpenAPI schema: received HTTP ${response.statusCode}`);
  }

  let document: unknown;
  try {
    document = JSON.parse(body) as unknown;
  } catch (error) {
    throw new Error(`unable to parse Kubernetes OpenAPI schema: ${errorMessage(error)}`);
  }
  if (!isRecord(document)) throw new Error("unable to parse Kubernetes OpenAPI schema: expected a JSON object");
  return document;
}

export function validateKubernetesResources(
  resources: readonly Record<string, unknown>[],
  openApi: KubernetesOpenApiV2Document,
): void {
  const definitions = openApi.definitions;
  if (!isRecord(definitions)) throw new Error("Kubernetes OpenAPI schema does not contain resource definitions");

  const normalizedDefinitions = normalizeDefinitions(definitions);
  const definitionNames = indexDefinitions(normalizedDefinitions);
  const ajv = new Ajv({ allErrors: true, strict: false, validateFormats: false });
  const validators = new Map<string, ValidateFunction>();

  for (const resource of resources) {
    const apiVersion = typeof resource.apiVersion === "string" ? resource.apiVersion : "";
    const kind = typeof resource.kind === "string" ? resource.kind : "";
    if (apiVersion === "" || kind === "") continue;

    const definitionName = definitionNames.get(`${apiVersion}/${kind}`);
    if (definitionName === undefined) continue;

    const cachedValidator = validators.get(definitionName);
    let validator: ValidateFunction;
    if (cachedValidator) {
      validator = cachedValidator;
    } else {
      try {
        validator = ajv.compile({
          $schema: "http://json-schema.org/draft-07/schema#",
          definitions: normalizedDefinitions,
          $ref: `#/definitions/${escapeJsonPointer(definitionName)}`,
        } as AnySchema);
      } catch (error) {
        throw new Error(`unable to compile Kubernetes OpenAPI schema for ${apiVersion} ${kind}: ${errorMessage(error)}`);
      }
      validators.set(definitionName, validator);
    }

    if (!validator(kubernetesValidationValue(resource))) {
      const messages = (validator.errors ?? []).map((error) => {
        const location = error.instancePath === "" ? "/" : error.instancePath;
        return `${location} ${error.message ?? "is invalid"}`;
      });
      throw new Error(`Kubernetes OpenAPI validation failed for ${apiVersion} ${kind}: ${messages.join("; ")}`);
    }
  }
}

function indexDefinitions(definitions: Readonly<Record<string, unknown>>): Map<string, string> {
  const names = new Map<string, string>();
  for (const [name, definition] of Object.entries(definitions)) {
    if (!isRecord(definition) || !Array.isArray(definition["x-kubernetes-group-version-kind"])) continue;
    for (const groupVersionKind of definition["x-kubernetes-group-version-kind"]) {
      if (!isRecord(groupVersionKind) || typeof groupVersionKind.kind !== "string" || typeof groupVersionKind.version !== "string") continue;
      const group = typeof groupVersionKind.group === "string" ? groupVersionKind.group : "";
      const apiVersion = group === "" ? groupVersionKind.version : `${group}/${groupVersionKind.version}`;
      names.set(`${apiVersion}/${groupVersionKind.kind}`, name);
    }
  }
  return names;
}

function normalizeDefinitions(definitions: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const normalized = structuredClone(definitions) as Record<string, unknown>;
  const normalize = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) normalize(item);
      return;
    }
    if (!isRecord(value)) return;
    if (value["x-kubernetes-int-or-string"] === true || value.format === "int-or-string") {
      delete value.type;
      delete value.format;
      if (!Array.isArray(value.anyOf)) value.anyOf = [{ type: "integer" }, { type: "string" }];
    }
    for (const child of Object.values(value)) normalize(child);
  };
  for (const [name, definition] of Object.entries(normalized)) {
    if (name.endsWith(".resource.Quantity") && isRecord(definition)) {
      delete definition.type;
      definition.anyOf = [{ type: "string" }, { type: "number" }];
    }
  }
  normalize(normalized);
  return normalized;
}

function escapeJsonPointer(value: string): string {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}


function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

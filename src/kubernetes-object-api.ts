import {
  HttpMethod,
  KubernetesObjectApi,
  PatchStrategy,
  type Configuration,
  type KubeConfig,
  type KubernetesObject,
  type ResponseContext,
  type V1APIResource,
} from "@kubernetes/client-node";
import { kubernetesErrorMessage } from "./kubernetes-errors.js";
import { parseKubernetesJson, stringifyKubernetesJson } from "./kubernetes-json.js";

export class HelmKubernetesObjectApi extends KubernetesObjectApi {
  private readonly discoveryRequests = new Map<string, Promise<void>>();

  static override makeApiClient(kubeConfig: KubeConfig): HelmKubernetesObjectApi {
    const client = kubeConfig.makeApiClient(HelmKubernetesObjectApi);
    client.setDefaultNamespace(kubeConfig);
    return client;
  }

  override async create<T extends KubernetesObject>(
    spec: T,
    pretty?: string,
    dryRun?: string,
    fieldManager?: string,
    options?: Configuration,
  ): Promise<T> {
    return this.writeObject(spec, "create", HttpMethod.POST, "application/json", { pretty, dryRun, fieldManager }, options);
  }

  override async patch<T extends KubernetesObject>(
    spec: T,
    pretty?: string,
    dryRun?: string,
    fieldManager?: string,
    force?: boolean,
    patchStrategy: PatchStrategy = PatchStrategy.StrategicMergePatch,
    options?: Configuration,
  ): Promise<T> {
    return this.writeObject(spec, "patch", HttpMethod.PATCH, patchStrategy, {
      pretty, dryRun, fieldManager, force: force === undefined ? undefined : String(force),
    }, options);
  }

  override async replace<T extends KubernetesObject>(
    spec: T,
    pretty?: string,
    dryRun?: string,
    fieldManager?: string,
    options?: Configuration,
  ): Promise<T> {
    return this.writeObject(spec, "replace", HttpMethod.PUT, "application/json", { pretty, dryRun, fieldManager }, options);
  }

  async patchDocument(
    spec: KubernetesObject,
    document: Record<string, unknown>,
    dryRun: boolean,
    fieldManager: string,
  ): Promise<void> {
    await this.writeObject(spec, "patch", HttpMethod.PATCH, PatchStrategy.MergePatch, {
      dryRun: dryRun ? "All" : undefined,
      fieldManager,
    }, undefined, document);
  }

  async readPodLog(namespace: string, name: string, container: string): Promise<string> {
    const request = this.configuration.baseServer.makeRequestContext(
      `/api/v1/namespaces/${encodeURIComponent(namespace)}/pods/${encodeURIComponent(name)}/log`, HttpMethod.GET,
    );
    request.setQueryParam("container", container);
    return await this.requestPromise(request, "raw") as unknown as string;
  }

  protected override async resource(apiVersion: string, kind: string, options?: Configuration): Promise<V1APIResource | undefined> {
    const pending = this.discoveryRequests.get(apiVersion);
    if (pending) {
      await pending;
      return super.resource(apiVersion, kind, options);
    }
    const result = super.resource(apiVersion, kind, options);
    const completed = result.then(() => undefined, () => undefined);
    this.discoveryRequests.set(apiVersion, completed);
    try {
      return await result;
    } finally {
      this.discoveryRequests.delete(apiVersion);
    }
  }

  private async writeObject<T extends KubernetesObject>(
    spec: T,
    action: "create" | "patch" | "replace",
    method: HttpMethod,
    contentType: string,
    query: Readonly<Record<string, string | undefined>>,
    options?: Configuration,
    body: unknown = spec,
  ): Promise<T> {
    const object = { ...spec, metadata: { ...spec.metadata } };
    const uri = await this.specUriPath(object, action);
    const request = (options ?? this.configuration).baseServer.makeRequestContext(uri, method);
    request.setHeaderParam("Accept", "application/json, */*;q=0.8");
    request.setHeaderParam("Content-Type", contentType);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) request.setQueryParam(key, value);
    request.setBody(stringifyKubernetesJson(body === spec ? object : body));
    return this.requestPromise<T>(request, undefined, options);
  }

  protected override async processResponse<T extends KubernetesObject>(response: ResponseContext, type?: string): Promise<T> {
    if (response.httpStatusCode < 200 || response.httpStatusCode > 299) {
      try {
        return await super.processResponse<T>(response, type);
      } catch (error) {
        throw Object.assign(new Error(kubernetesErrorMessage(error)), { code: response.httpStatusCode });
      }
    }
    if (type === "raw") return await response.body.text() as unknown as T;
    if (type !== undefined) {
      return super.processResponse<T>(response, type);
    }
    return parseKubernetesJson(await response.body.text()) as T;
  }
}

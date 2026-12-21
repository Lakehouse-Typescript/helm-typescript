import assert from "node:assert/strict";
import { createServer } from "node:http";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { Observable, type RequestContext, type ResponseContext } from "@kubernetes/client-node";
import { KubernetesRequestRateLimiter } from "../src/kubernetes-rate-limiter.js";
import { installHelmKubeTransport } from "../src/release-storage.js";

test("Kubernetes request limiter applies its burst and QPS to concurrent calls", async () => {
  const limiter = new KubernetesRequestRateLimiter({ qps: 40, burstLimit: 1 });
  const permitTimes: number[] = [];
  await Promise.all(Array.from({ length: 3 }, async () => {
    await limiter.wait();
    permitTimes.push(performance.now());
  }));
  permitTimes.sort((left, right) => left - right);
  assert.equal(permitTimes.length, 3);
  assert.ok(permitTimes[2]! - permitTimes[0]! >= 30, `permits arrived ${permitTimes[2]! - permitTimes[0]!}ms apart`);
});

test("Kubernetes transport observes abort signals while a request waits for its rate limit", async () => {
  const requestCount: number[] = [];
  const server = createServer((_request, response) => {
    requestCount.push(1);
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const api = { configuration: { httpApi: undefined as unknown } };
  installHelmKubeTransport(api, { qps: 5, burstLimit: 1 });
  const httpApi = api.configuration.httpApi as { send(request: RequestContext): Observable<ResponseContext> };
  const requestUrl = `http://127.0.0.1:${address.port}/api/v1/namespaces/demo/secrets`;
  const createRequest = (signal?: AbortSignal): RequestContext => ({
    getHeaders: () => ({}),
    getBody: () => undefined,
    getSignal: () => signal,
    getDispatcher: () => undefined,
    getUrl: () => requestUrl,
    getHttpMethod: () => "GET",
  } as RequestContext);

  try {
    await httpApi.send(createRequest()).toPromise();
    const controller = new AbortController();
    const pendingRequest = httpApi.send(createRequest(controller.signal)).toPromise();
    controller.abort();
    await assert.rejects(pendingRequest, /aborted/u);
    assert.equal(requestCount.length, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("Kubernetes request limiter releases cancelled queued requests", async () => {
  const limiter = new KubernetesRequestRateLimiter({ qps: 50, burstLimit: 1 });
  await limiter.wait();
  const controller = new AbortController();
  const startedAt = performance.now();
  const cancelled = limiter.wait(controller.signal);
  const next = limiter.wait();
  controller.abort();
  await assert.rejects(cancelled, /aborted/u);
  await next;
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed >= 10 && elapsed < 200, `next request waited ${elapsed}ms`);
});

test("Kubernetes request limiter uses the client QPS default when Helm leaves it unset", async () => {
  const limiter = new KubernetesRequestRateLimiter({ qps: 0, burstLimit: 1 });
  await limiter.wait();
  const startedAt = performance.now();
  await limiter.wait();
  const elapsed = performance.now() - startedAt;
  assert.ok(elapsed >= 100 && elapsed < 1_500, `default QPS request waited ${elapsed}ms`);
});

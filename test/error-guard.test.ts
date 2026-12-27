import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  KubernetesApiError, isKubernetesApiError,
} from '../src/error-catalog.js';
import { isKubernetesApiError as fromRoot } from '../src/index.js';

test('isKubernetesApiError matches the public class and code', () => {
  assert.equal(fromRoot, isKubernetesApiError);
  const error: unknown = new KubernetesApiError(
    { code: 404, reason: 'NotFound', message: 'Missing release' },
  );
  assert.ok(isKubernetesApiError(error));
  assert.ok(isKubernetesApiError(error, 404));
  assert.ok(isKubernetesApiError(error, -1, 404));
  assert.equal(isKubernetesApiError(error, 409), false);
  assert.equal(isKubernetesApiError({ code: 404 }), false);
  assert.equal(isKubernetesApiError(null), false);
});

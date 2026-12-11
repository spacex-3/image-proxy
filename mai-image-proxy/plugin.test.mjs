import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
const p = await import('data:text/javascript;base64,' + readFileSync(new URL('./plugin.js', import.meta.url)).toString('base64'));
const model = 'gemini-3-pro-image-preview';
const input = { model, prompt: 'Edit the reference image', size: '1:1', quality: '2k', n: 1, async: true, images: ['https://example.com/ref.png'] };
const ctx = { model, operation: 'edit', body: { kind: 'json', value: input } };
for (const model of p.meta.models) test(model + ': async URL references and upstream mapping', () => {
  const decoded = p.protocols.openai_image.decodeRequest({ ...ctx, model });
  const request = p.buildSubmitRequest({ ...decoded, baseUrl: 'https://api.sourcesdata.com/v1', apiKey: 'fixture', upstreamModel: model });
  assert.equal(request.url, 'https://api.sourcesdata.com/v1/images/generations/async');
  assert.equal(request.body.model, model);
  assert.equal(request.body.size, '1:1');
  assert.equal(request.body.quality, '2k');
  assert.deepEqual(request.body.images, input.images);
  assert.equal(request.body.response_format, 'url');
  assert.equal(decoded.requestBody.quality, '2k');
  assert.deepEqual(p.extractUsage(decoded), { n: 1, image_count: 1, quality: '2k', size: '1:1' });
});
test('all documented task IDs and query escaping', () => {
  for (const body of [{ id: 't' }, { task_id: 't' }, { data: { id: 't' } }]) assert.equal(p.parseSubmitResponse({}, { body }).taskId, 't');
  assert.throws(() => p.parseSubmitResponse({}, { body: {} }));
  assert.equal(p.buildQueryRequest({ baseUrl: 'https://api.sourcesdata.com', taskId: 'a/b', apiKey: 'fixture' }).url, 'https://api.sourcesdata.com/v1/images/tasks/a%2Fb');
});
test('reject invalid count, quality, reference and masks before submit', () => {
  for (const patch of [{ n: 0 }, { n: -1 }, { n: 129 }, { n: 1.5 }, { n: '1' }, { quality: '2K' }, { quality: 'high' }, { quality: '1k', size: '4096x4096' }, { images: ['data:image/png;base64,AAAA'] }, { images: ['https://user:pass@example.com/x'] }, { async: 'true' }, { mask: 'https://example.com/x' }]) {
    assert.throws(() => p.protocols.openai_image.decodeRequest({ ...ctx, body: { kind: 'json', value: { ...input, ...patch } } }));
    assert.throws(() => p.buildSubmitRequest({ model, action: 'image_edit', baseUrl: 'https://api.sourcesdata.com', requestBody: { ...input, ...patch } }));
  }
});
test('resolution conversion preserves price tier', () => {
  for (const [quality, size] of [['1k', '1024x1024'], ['2k', '2048x2048'], ['4k', '4096x4096']]) {
    const request = p.buildSubmitRequest({ model, action: 'image_generation', baseUrl: 'https://api.sourcesdata.com', requestBody: { ...input, quality } });
    assert.equal(request.body.quality, quality);
    assert.equal(request.body.size, '1:1');
  }
});
test('success aliases and response shapes all deliver four images', () => {
  const data = Array.from({ length: 4 }, (_, i) => ({ url: 'https://example.com/' + i }));
  for (const status of ['completed', 'succeeded', 'done']) for (const shape of [{ data }, { result: { data } }]) {
    const body = { state: status, ...shape };
    assert.equal(p.parseTaskResult({}, body).status, 'SUCCESS');
    assert.deepEqual(p.extractUsageOnComplete({}, { status: 'SUCCESS' }, body), { n: 4, image_count: 4 });
    assert.equal(p.native.imageTask({}, { task_id: 'local', status: 'SUCCESS', data: body }).data.length, 4);
  }
  assert.deepEqual(p.extractUsageOnComplete({}, { status: 'SUCCESS' }, { image_url: 'https://example.com/a' }), { n: 1, image_count: 1 });
});
test('object, split, empty and out-of-range payload billing', () => {
  for (const data of [{ url: 'https://example.com/1' }, [{ url: 'https://example.com/1' }, { b64_json: 'AAAA' }, { revised_prompt: 'text' }]]) assert.deepEqual(p.extractUsageOnComplete({}, { status: 'SUCCESS' }, { data }), { n: 1, image_count: 1 });
  for (const data of [{ revised_prompt: 'no image' }, Array(129).fill({ url: 'https://example.com/a' })]) assert.deepEqual(p.extractUsageOnComplete({}, { status: 'SUCCESS' }, { data }), {});
  assert.equal(p.parseTaskResult({}, { status: 'completed', data: [{ revised_prompt: 'no image' }] }).status, 'UNKNOWN');
});
test('failure reaches refund state and exposes no upstream URL or key', () => {
  for (const status of ['failed', 'error', 'expired', 'cancelled']) {
    const parsed = p.parseTaskResult({}, { status, error: { code: 'quota_exceeded', message: 'https://secret.example/a?key=abc sk-secretkey' } });
    assert.equal(parsed.status, 'FAILURE');
    assert.match(parsed.reason, /quota_exceeded/);
    assert.doesNotMatch(parsed.reason, /secret\.example|sk-secretkey/);
    assert.deepEqual(p.extractUsageOnComplete({}, parsed, { data: [{ url: 'https://example.com/a' }] }), {});
  }
  assert.equal(p.parseTaskResult({}, { status: 'not-documented' }).status, 'UNKNOWN');
});
test('customer task uses own ID, hides upstream fields, and signs every artifact', () => {
  const body = { id: 'upstream-id', poll_url: 'https://upstream.example/private', result: { data: [{ url: 'https://upstream.example/a' }, { url: 'https://upstream.example/b' }] } };
  const artifacts = { 'image-1': { url: 'https://site.example/one' }, 'image-2': { url: 'https://site.example/two' } };
  const response = p.native.imageTask({ artifacts }, { task_id: 'local-id', status: 'SUCCESS', data: body });
  assert.deepEqual(response.data, [{ url: artifacts['image-1'].url }, { url: artifacts['image-2'].url }]);
  assert.equal(response.id, 'local-id');
  assert.doesNotMatch(JSON.stringify(response), /upstream/);
  const content = p.buildContentRequest({ data: body, artifactKey: 'image-2', clientRequest: { method: 'HEAD' } });
  assert.equal(content.credentialless, true);
  assert.equal(content.method, 'HEAD');
  assert.equal(content.headers, undefined);
});
test('Base64 artifacts re-fetch original field without embedding payload', () => {
  const result = p.buildContentRequest({ data: { result: { data: [{ revised_prompt: 'ignore' }, { b64_json: 'AAAA' }] } }, artifactKey: 'image-1', clientRequest: { method: 'GET' }, upstreamTaskId: 't', baseUrl: 'https://api.sourcesdata.com', apiKey: 'fixture' });
  assert.deepEqual(result.contentPath, ['result', 'data', 1, 'b64_json']);
  assert.equal(result.url, 'https://api.sourcesdata.com/v1/images/tasks/t');
});
test('sync compatibility and immediate async submission response', () => {
  assert.equal(p.protocols.openai_image.render(ctx, { task_id: 'local', status: 'SUBMITTED' }).status, 'queued');
  const response = p.protocols.openai_image.render({ body: { value: { async: false } } }, { status: 'SUCCESS', created_at: 42, data: { data: [{ url: 'https://example.com/a' }] } });
  assert.equal(response.created, 42);
  assert.equal(response.data.length, 1);
});

test('native MAI creates async once, polls saved ID, and preserves mapped models and 2K references', () => {
  for (const baseUrl of ['https://api.mai-token.com', 'https://api-direct.mai-token.com/v1']) {
    for (const upstreamModel of ['nano-banana-pro', 'nano-banana2', 'gemini-nano-banana-3']) {
      const decoded = p.protocols.openai_image.decodeRequest(ctx);
      const req = p.buildSubmitRequest({ ...decoded, baseUrl, apiKey: 'fixture', upstreamModel });
      assert.equal(req.url, baseUrl.replace(/\/v1$/, '') + '/v1/images/generations');
      assert.equal(req.body.async, true);
      assert.equal(req.body.model, upstreamModel);
      assert.equal(req.body.quality, '2k');
      assert.equal(req.body.resolution, '2k');
      assert.deepEqual(req.body.images, input.images);
      assert.equal(req.body.size, '1:1');
      const task = p.parseSubmitResponse({}, { body: { task_id: 'upstream-id', status: 'queued' } });
      const poll = p.buildQueryRequest({ baseUrl, apiKey: 'fixture', taskId: task.taskId });
      assert.equal(poll.method, 'GET');
      assert.equal(poll.url, baseUrl.replace(/\/v1$/, '') + '/v1/images/generations/upstream-id');
    }
  }
});
test('legacy bridge in-flight tasks keep their original submit and polling contract', () => {
  const decoded = p.protocols.openai_image.decodeRequest(ctx);
  const req = p.buildSubmitRequest({ ...decoded, baseUrl: 'http://mai-image-proxy:8080', apiKey: 'fixture', upstreamModel: 'nano-banana-pro' });
  assert.equal(req.url, 'http://mai-image-proxy:8080/v1/images/generations/async');
  assert.equal(req.body.async, undefined);
  assert.equal(req.body.resolution, undefined);
  assert.equal(p.buildQueryRequest({ baseUrl: 'http://mai-image-proxy:8080', taskId: 'mai_old' }).url, 'http://mai-image-proxy:8080/v1/images/tasks/mai_old');
});
test('native media authenticates only to the exact MAI origin', () => {
  for (const url of ['https://api.mai-token.com/v1/images/t/content', 'https://cdn.example/a', 'https://api.mai-token.com.evil.example/a']) {
    const req = p.buildContentRequest({ baseUrl: 'https://api.mai-token.com', apiKey: 'fixture', data: { data: [{ url }] }, artifactKey: 'image-1', clientRequest: { method: 'GET' } });
    if (url === 'https://api.mai-token.com/v1/images/t/content') assert.deepEqual(req.headers, { Authorization: 'Bearer fixture' });
    else { assert.equal(req.headers, undefined); assert.equal(req.credentialless, true); }
  }
});

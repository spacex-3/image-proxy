// Independent Zexi official banana adapter. Customer routes and prices match the image task API.
const MODELS = ["gemini-3-pro-image-preview", "gemini-3.1-flash-image-preview"];
export const meta = {
  apiVersion: 1, key: "zexi-image", name: "渠道 4", version: "1.0.2",
  author: { name: "QuantumNous" }, icon: "Gemini.Color",
  description: { en: "Asynchronous image generation and reference image editing", zh: "异步图片生成与参考图编辑" },
  models: MODELS, fetchMode: "per_task",
  routes: [
    { method: "GET", path: "/v1/images/generations/:task_id", type: "query", render: "imageTask" },
    { method: "GET", path: "/v1/images/edits/:task_id", type: "query", render: "imageTask" },
  ],
  protocols: [{ name: "openai_image", models: MODELS, supports: ["sync", "background"] }],
  usageSchema: {
    n: { type: "number", unit: "count", description: { en: "Image generation unit price", zh: "图片生成单价" } },
    image_count: { type: "number", unit: "count", description: { en: "Image generation unit price", zh: "图片生成单价" } },
  },
};
function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function text(value) { return typeof value === "string" ? value.trim() : ""; }
function baseURL(ctx) {
  const value = text(ctx.baseUrl).replace(/\/+$/, "").replace(/\/v1$/, "");
  if (!/^https:\/\/[^\s/?#@\\]+(?::[0-9]+)?$/i.test(value)) throw new Error("Image channel requires an HTTPS API origin");
  return value;
}
function count(value) {
  const n = value === undefined ? 1 : value;
  if (!Number.isInteger(n) || n < 1 || n > 128) throw new Error("n must be an integer between 1 and 128");
  return n;
}
function dimensions(size, quality) {
  const value = !size || size === "auto" ? "1:1" : text(size);
  const pixels = /^([1-9][0-9]{0,3})x([1-9][0-9]{0,3})$/.exec(value);
  if (pixels) {
    if (Math.max(Number(pixels[1]), Number(pixels[2])) > 4096) throw new Error("size exceeds 4K");
    // Keep billing resolution and requested pixels aligned; never silently upgrade a 1K bill.
    const limit = quality === "4k" ? 4096 : quality === "2k" ? 2048 : 1024;
    if (Math.max(Number(pixels[1]), Number(pixels[2])) > limit) throw new Error("size exceeds the selected quality; use quality 1k, 2k, or 4k");
    return value;
  }
  if (!["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "5:4", "4:5", "21:9"].includes(value)) throw new Error("Unsupported image aspect ratio");
  const ratio = value.split(":").map(Number);
  const limit = quality === "4k" ? 4096 : quality === "2k" ? 2048 : 1024;
  const scale = Math.floor(limit / Math.max(ratio[0], ratio[1]));
  return (ratio[0] * scale) + "x" + (ratio[1] * scale);
}
function decodeImage(ctx) {
  if (!ctx.body || ctx.body.kind !== "json") throw new Error("Image requests require JSON and public HTTPS reference URLs");
  const body = object(ctx.body.value), model = text(ctx.model || body.model);
  if (!model || !text(body.prompt)) throw new Error("model and prompt are required");
  if (body["async"] !== undefined && typeof body["async"] !== "boolean") throw new Error("async must be a boolean");
  const quality = body.quality === undefined ? "1k" : text(body.quality);
  if (!["1k", "2k", "4k"].includes(quality)) throw new Error("quality must be 1k, 2k, or 4k");
  if (body.response_format !== undefined && !["url", "b64_json"].includes(body.response_format)) throw new Error("Unsupported response_format");
  if (body.mask !== undefined) throw new Error("This image channel does not support masks");
  const request = { model: model, prompt: body.prompt, n: count(body.n), quality: quality, size: body.size || "1:1" };
  dimensions(request.size, quality);
  if (request.n !== 1) throw new Error("This image channel requires n=1");
  if (body.images !== undefined) {
    if (!Array.isArray(body.images)) throw new Error("images must be an array of public HTTPS URLs");
    // This upstream silently discards array-valued image input. Never accept a request we cannot preserve.
    if (body.images.length > 1) throw new Error("This backup image channel currently supports one reference image");
    request.images = body.images.map(function (entry) {
      const url = text(typeof entry === "string" ? entry : object(entry).url);
      if (!/^https:\/\/[^\s/?#@\\]+(?:[/?#][^\s\\]*)?$/i.test(url)) throw new Error("images must contain public HTTPS URLs");
      return url;
    });
  }
  if (ctx.operation === "edit" && (!request.images || !request.images.length)) throw new Error("image editing requires reference images");
  return { kind: "submit", model: model, action: ctx.operation === "edit" ? "image_edit" : "image_generation", requestBody: request };
}
export function buildSubmitRequest(ctx) {
  const intent = decodeImage({ model: ctx.model, operation: ctx.action === "image_edit" ? "edit" : "generate", body: { kind: "json", value: ctx.requestBody } });
  const req = intent.requestBody;
  // Both text-to-image and URL reference edits use the documented unified task endpoint.
  const pixels = dimensions(req.size, req.quality).split("x").map(Number);
  let a = pixels[0], b = pixels[1];
  while (b) { const rest = a % b; a = b; b = rest; }
  const ratio = req.size.includes(":") ? req.size : pixels[0] / a + ":" + pixels[1] / a;
  const body = { model: ctx.upstreamModel || ctx.model, prompt: req.prompt, n: req.n, imageSize: req.quality.toUpperCase(), aspectRatio: ratio, response_format: "url", "async": true };
  if (req.images && req.images.length) body.image = req.images[0];
  return { url: baseURL(ctx) + "/v1/images/generations/async", method: "POST", headers: { Authorization: "Bearer " + ctx.apiKey, "Content-Type": "application/json" }, body: body, action: intent.action };
}
export function parseSubmitResponse(ctx, response) {
  const body = object(response.body);
  const id = text(body.id || body.task_id || object(body.data).id);
  if (!id) throw new Error("Image submission returned no task ID");
  return { taskId: id, taskData: body };
}
export function buildQueryRequest(ctx) {
  return { url: baseURL(ctx) + "/v1/images/tasks/" + encodeURIComponent(ctx.taskId), method: "GET", headers: { Authorization: "Bearer " + ctx.apiKey } };
}
function imageEntries(body) {
  body = object(body);
  const data = body.data === undefined ? object(body.result).data : body.data;
  const items = Array.isArray(data) ? data : data && typeof data === "object" ? [data] : [];
  const payloads = items.filter(function (entry) { return text(object(entry).url) || text(object(entry).b64_json); });
  if (payloads.length) return payloads;
  if (body.data !== undefined && object(body.result).data !== undefined) return imageEntries(body.result);
  return text(body.image_url || body.url) ? [{ url: body.image_url || body.url }] : [];
}
function safeError(value) {
  return text(value).replace(/https?:\/\/[^\s<>]+/gi, "[redacted]").replace(/Bearer\s+\S+|sk-[A-Za-z0-9_-]+/gi, "[redacted]").slice(0, 1000);
}
export function parseTaskResult(ctx, body) {
  body = object(body);
  const states = { queued: "QUEUED", pending: "QUEUED", submitted: "SUBMITTED", processing: "IN_PROGRESS", running: "IN_PROGRESS", in_progress: "IN_PROGRESS", billing_pending: "IN_PROGRESS", completed: "SUCCESS", succeeded: "SUCCESS", done: "SUCCESS", failed: "FAILURE", error: "FAILURE", expired: "FAILURE", cancelled: "FAILURE", result_unavailable: "FAILURE" };
  const status = states[text(body.status || body.state).toLowerCase()] || "UNKNOWN";
  if (status === "SUCCESS" && !imageEntries(body).length) return { status: "UNKNOWN", reason: "Image task completed without image payloads" };
  const error = object(body.error);
  return { status: status, progress: status === "SUCCESS" || status === "FAILURE" ? "100%" : "50%", reason: status === "FAILURE" ? safeError([text(error.code), text(error.message || body.error || body.fail_reason)].filter(Boolean).join(": ")) || "Image generation failed" : "" };
}
export function extractUsage(ctx) {
  if (ctx.usagePurpose === "billing_ratios") return {};
  const req = object(ctx.requestBody), n = count(req.n);
  return { n: n, image_count: n, quality: req.quality || "1k", size: req.size || "1:1" };
}
export function extractUsageOnComplete(ctx, result, body) {
  if (result.status !== "SUCCESS") return {};
  const entries = imageEntries(body);
  const urls = entries.filter(function (x) { return text(x.url); }).length;
  const b64 = entries.filter(function (x) { return text(x.b64_json); }).length;
  const n = Math.max(urls, b64);
  return n > 0 && n <= 128 ? { n: n, image_count: n } : {};
}
function publicImages(ctx, data) {
  return imageEntries(data).map(function (entry, i) {
    const artifact = object(ctx.artifacts)["image-" + (i + 1)];
    if (artifact && artifact.url) return { url: artifact.url };
    return text(entry.url) ? { url: entry.url } : { b64_json: entry.b64_json };
  });
}
function publicTask(ctx, task) {
  const states = { NOT_START: "queued", SUBMITTED: "queued", QUEUED: "queued", IN_PROGRESS: "in_progress", SUCCESS: "completed", FAILURE: "failed" };
  const response = { id: task.task_id, status: states[task.status] || "queued", progress: task.progress || "0%" };
  if (task.status === "SUCCESS") response.data = publicImages(ctx, task.data);
  if (task.status === "FAILURE") response.error = { code: "image_generation_failed", message: safeError(task.fail_reason) || "Image generation failed" };
  return response;
}
export const protocols = { openai_image: {
  decodeRequest: decodeImage,
  render: function (ctx, task) {
    if (object(object(ctx.body).value)["async"] === true || task.status !== "SUCCESS") return publicTask(ctx, task);
    return { created: task.created_at, data: publicImages(ctx, task.data) };
  },
} };
export const native = { imageTask: publicTask, error: function (ctx, error) { return { error: { code: error.code, message: safeError(error.message) } }; } };
export function listArtifacts(task) {
  if (task.status !== "SUCCESS") return [];
  return imageEntries(task.data).map(function (_, i) { return { key: "image-" + (i + 1), type: "image" }; });
}
export function buildContentRequest(ctx) {
  const match = /^image-([1-9][0-9]*)$/.exec(text(ctx.artifactKey));
  const entry = match && imageEntries(ctx.data)[Number(match[1]) - 1];
  if (!entry) throw new Error("artifact_not_found");
  if (text(entry.url)) {
    const origin = baseURL(ctx);
    let url = text(entry.url);
    if (/^\/[^\/\\]/.test(url)) url = origin + url;
    if (!/^https:\/\/[^\s/?#@\\]+(?:[/?#][^\s\\]*)?$/i.test(url)) throw new Error("Invalid image artifact URL");
    // Only our own upstream origin may receive the dedicated channel credential.
    if (url.startsWith(origin + "/")) return { url: url, method: ctx.clientRequest.method, headers: { Authorization: "Bearer " + ctx.apiKey } };
    return { url: url, method: ctx.clientRequest.method, credentialless: true };
  }
  if (!text(entry.b64_json)) throw new Error("artifact_not_found");
  const body = object(ctx.data), result = object(body.result);
  const nested = result.data !== undefined && !imageEntries({ data: body.data }).length;
  const raw = nested ? result.data : body.data;
  const values = Array.isArray(raw) ? raw : [raw];
  let seen = 0, sourceIndex = -1;
  for (let i = 0; i < values.length; i++) {
    if (!text(object(values[i]).url) && !text(object(values[i]).b64_json)) continue;
    if (++seen === Number(match[1])) { sourceIndex = i; break; }
  }
  if (sourceIndex < 0) throw new Error("artifact_not_found");
  const request = buildQueryRequest(Object.assign({}, ctx, { taskId: ctx.upstreamTaskId }));
  request.contentPath = nested ? ["result", "data"] : ["data"];
  if (Array.isArray(raw)) request.contentPath.push(sourceIndex);
  request.contentPath.push("b64_json");
  request.mimeType = text(entry.b64_json).startsWith("/9j/") ? "image/jpeg" : text(entry.b64_json).startsWith("UklGR") ? "image/webp" : "image/png";
  return request;
}

"""Durable asynchronous bridge for MAI's synchronous image endpoint."""
import concurrent.futures
import hashlib
import hmac
import http.server
import json
import os
from pathlib import Path
import re
import threading
import time
import urllib.error
import urllib.request
import uuid

MODELS = {'gemini-3-pro-image', 'gemini-3.1-flash-image', 'gemini-nano-banana-3'}
RATIOS = {'auto', '1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '5:4', '4:5', '21:9'}
MAX_BODY = 256 * 1024


def normalize(body):
    if not isinstance(body, dict) or body.get('model') not in MODELS:
        raise ValueError('Unsupported image model')
    if not isinstance(body.get('prompt'), str) or not body['prompt'].strip():
        raise ValueError('prompt is required')
    if type(body.get('n', 1)) is not int or body.get('n', 1) != 1:
        raise ValueError('n must be 1; multiple returned images are billed individually')
    quality = body.get('quality', '1k')
    if quality not in ('1k', '2k', '4k'):
        raise ValueError('quality must be 1k, 2k, or 4k')
    size = body.get('size', '1:1')
    if not isinstance(size, str) or size not in RATIOS:
        raise ValueError('Unsupported image aspect ratio')
    images = body.get('images', [])
    if not isinstance(images, list) or len(images) > 14 or any(not isinstance(x, str) or not re.match(r'^https://[^\s/?#@\\]+(?:[/?#][^\s\\]*)?$', x) for x in images):
        raise ValueError('images must contain at most 14 public HTTPS URLs')
    result = {'model': body['model'], 'prompt': body['prompt'], 'n': 1, 'quality': quality, 'resolution': quality, 'size': size, 'response_format': 'url'}
    if images:
        result['images'] = images
    for name in ('background', 'output_format', 'layer', 'layer_max_count'):
        if name in body:
            result[name] = body[name]
    if 'layer' in result and type(result['layer']) is not bool:
        raise ValueError('layer must be a boolean')
    if 'layer_max_count' in result and (type(result['layer_max_count']) is not int or not 1 <= result['layer_max_count'] <= 6):
        raise ValueError('layer_max_count must be between 1 and 6')
    return result


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class Store:
    def __init__(self, root, upstream, api_key, workers=2, capacity=32, timeout=300):
        self.root = Path(root)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.upstream, self.api_key, self.timeout = upstream.rstrip('/'), api_key, timeout
        self.capacity = capacity
        self.lock = threading.RLock()
        self.jobs = {}
        self.pool = concurrent.futures.ThreadPoolExecutor(max_workers=workers)
        self.opener = urllib.request.build_opener(NoRedirect())
        for path in self.root.glob('mai_*.json'):
            job = json.loads(path.read_text())
            if job['status'] == 'processing':
                job.update(status='failed', error={'code': 'upstream_interrupted', 'message': 'Generation interrupted; upstream completion is unknown'})
                job.pop('request', None)
                self.save(job)
            self.jobs[job['id']] = job
        for job in list(self.jobs.values()):
            if job['status'] == 'queued':
                self.pool.submit(self.run, job['id'])

    def save(self, job):
        path = self.root / (job['id'] + '.json')
        temporary = path.with_suffix('.tmp')
        with open(temporary, 'w') as stream:
            json.dump(job, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)

    def submit(self, body):
        request = normalize(body)
        with self.lock:
            now = int(time.time())
            for identifier, job in list(self.jobs.items()):
                if job['status'] in ('completed', 'failed') and job['updated_at'] < now - 604800:
                    (self.root / (identifier + '.json')).unlink(missing_ok=True)
                    del self.jobs[identifier]
            if sum(j['status'] in ('queued', 'processing') for j in self.jobs.values()) >= self.capacity:
                raise OverflowError('Image queue is full; retry later')
            job = {'id': 'mai_' + uuid.uuid4().hex, 'status': 'queued', 'created_at': now, 'updated_at': now, 'request': request}
            self.save(job)
            self.jobs[job['id']] = job
            self.pool.submit(self.run, job['id'])
            return self.view(job['id'])

    def view(self, identifier):
        with self.lock:
            job = self.jobs.get(identifier)
            return {k: v for k, v in job.items() if k != 'request'} if job else None

    def safe_error(self, value):
        value = str(value).replace(self.api_key, '[redacted]')
        return re.sub(r'https?://\S+|Bearer\s+\S+|sk-[\w-]+', '[redacted]', value, flags=re.I)[:800]

    def run(self, identifier):
        with self.lock:
            job = dict(self.jobs[identifier])
            job.update(status='processing', updated_at=int(time.time()))
            self.save(job)
            self.jobs[identifier] = job
        request = urllib.request.Request(self.upstream + '/v1/images/generations', data=json.dumps(job['request']).encode(), headers={'Authorization': 'Bearer ' + self.api_key, 'Content-Type': 'application/json', 'User-Agent': 'Zpika-Image-Bridge/1.0'})
        try:
            # One generation POST only; never retry ambiguous transport failures.
            with self.opener.open(request, timeout=self.timeout) as response:
                data = response.read(1024 * 1024 + 1)
                if len(data) > 1024 * 1024:
                    raise ValueError('Upstream image response exceeds URL response limit')
                body = json.loads(data)
            if body.get('error'):
                raise ValueError(self.safe_error(body['error']))
            entries = body.get('data', [])
            if isinstance(entries, dict):
                entries = [entries]
            urls = [{'url': x['url']} for x in entries if isinstance(x, dict) and isinstance(x.get('url'), str) and x['url'].startswith('https://')]
            if not 1 <= len(urls) <= 128:
                raise ValueError('Upstream returned no usable image URLs')
            job.update(status='completed', data=urls)
        except urllib.error.HTTPError as error:
            try:
                raw = error.read(16384)
            except Exception:
                raw = b''
            try:
                upstream_error = json.loads(raw).get('error', {})
                message = upstream_error.get('message', '') if isinstance(upstream_error, dict) else str(upstream_error)
            except (ValueError, AttributeError):
                message = ''
            job.update(status='failed', error={'code': 'image_generation_failed', 'message': self.safe_error(message or 'Upstream returned HTTP ' + str(error.code))})
        except Exception as error:
            job.update(status='failed', error={'code': 'image_generation_failed', 'message': self.safe_error(error)})
        job.pop('request', None)
        job['updated_at'] = int(time.time())
        with self.lock:
            self.save(job)
            self.jobs[identifier] = job
        print(json.dumps({'task_id': identifier, 'status': job['status'], 'images': len(job.get('data', []))}), flush=True)


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = 'ImageBridge/1.0'
    def log_message(self, *_):
        pass

    def reply(self, status, data):
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def authorized(self):
        supplied = self.headers.get('Authorization', '')
        return hmac.compare_digest(hashlib.sha256(supplied.encode()).digest(), self.server.auth_digest)

    def do_GET(self):
        if self.path == '/healthz':
            return self.reply(200, {'ok': True})
        if not self.authorized():
            return self.reply(401, {'error': 'Invalid API key'})
        match = re.fullmatch(r'/v1/images/tasks/(mai_[a-f0-9]{32})', self.path)
        job = self.server.store.view(match[1]) if match else None
        self.reply(200 if job else 404, job or {'error': 'Task not found'})

    def do_POST(self):
        if not self.authorized():
            return self.reply(401, {'error': 'Invalid API key'})
        if self.path != '/v1/images/generations/async':
            return self.reply(404, {'error': 'Not found'})
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= MAX_BODY or self.headers.get('Transfer-Encoding'):
                return self.reply(413, {'error': 'Invalid request size'})
            self.connection.settimeout(15)
            body = json.loads(self.rfile.read(length))
            job = self.server.store.submit(body)
            self.reply(202, job)
        except (ValueError, TypeError) as error:
            self.reply(400, {'error': {'message': str(error)}})
        except OverflowError as error:
            self.reply(429, {'error': {'message': str(error)}})


if __name__ == '__main__':
    os.umask(0o077)
    key = os.environ['PROXY_API_KEY']
    if len(key) < 32:
        raise ValueError('Proxy key must be at least 32 characters')
    upstream = os.environ.get('UPSTREAM_BASE_URL', 'https://api.mai-token.com')
    if upstream not in ('https://api.mai-token.com', 'https://api-direct.mai-token.com'):
        raise ValueError('Unrecognized upstream origin')
    server = http.server.ThreadingHTTPServer(('0.0.0.0', 8080), Handler)
    server.auth_digest = hashlib.sha256(('Bearer ' + key).encode()).digest()
    server.store = Store(os.environ.get('DATA_PATH', '/data'), upstream, os.environ['UPSTREAM_API_KEY'], workers=int(os.environ.get('UPSTREAM_WORKERS', '4')))
    server.serve_forever()

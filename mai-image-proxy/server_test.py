import hashlib
import http.server
import json
import tempfile
import threading
import unittest
import urllib.request
import urllib.error
from unittest.mock import patch
from server import Handler, Store, normalize

class BridgeTest(unittest.TestCase):
    def test_async_reference_resolution_multiimage_failure_and_restart(self):
        for fail in (False, True):
            with self.subTest(fail=fail), tempfile.TemporaryDirectory() as directory:
                entered, release, done = threading.Event(), threading.Event(), threading.Event()
                requests = []
                class Upstream(http.server.BaseHTTPRequestHandler):
                    def log_message(self, *_): pass
                    def do_POST(self):
                        requests.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
                        entered.set(); release.wait(3)
                        self.send_response(402 if fail else 200); self.end_headers()
                        self.wfile.write(json.dumps({'error': {'message': 'https://private.example upstream-secret'}} if fail else {'data': [{'url': 'https://media.example/a'}, {'url': 'https://media.example/b'}]}).encode())
                upstream = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Upstream)
                thread = threading.Thread(target=upstream.serve_forever, daemon=True); thread.start()
                store = Store(directory, 'http://127.0.0.1:'+str(upstream.server_port), 'upstream-secret', workers=1)
                body = {'model':'gemini-nano-banana-3','prompt':'Edit image','images':['https://media.example/ref'],'quality':'2k','size':'1:1','async':True}
                original = store.run
                def run(identifier):
                    try:original(identifier)
                    finally:done.set()
                with patch.object(store, 'run', run):job = store.submit(body)
                self.assertIn(job['status'], ('queued', 'processing')); self.assertNotIn('request', job)
                self.assertTrue(entered.wait(3)); self.assertEqual(store.view(job['id'])['status'], 'processing')
                release.set(); self.assertTrue(done.wait(3))
                self.assertEqual(len(requests), 1); self.assertEqual(requests[0]['resolution'], '2k'); self.assertEqual(requests[0]['images'], body['images']); self.assertNotIn('async',requests[0])
                result=store.view(job['id']); self.assertEqual(result['status'], 'failed' if fail else 'completed')
                if fail:self.assertNotIn('private.example',json.dumps(result));self.assertNotIn('upstream-secret',json.dumps(result))
                else:self.assertEqual(len(result['data']),2)
                store.pool.shutdown(); recovered=Store(directory, 'http://unused', 'unused'); self.assertEqual(recovered.view(job['id']),result); recovered.pool.shutdown()
                upstream.shutdown();upstream.server_close();thread.join()

    def test_upstream_model_names(self):
        for model in ('nano-banana-pro', 'nano-banana2', 'gemini-nano-banana-3'):
            self.assertEqual(normalize({'model': model, 'prompt': 'edit', 'quality': '2k'})['model'], model)

    def test_invalid_parameters_and_no_replay(self):
        body={'model':'gemini-nano-banana-3','prompt':'test','quality':'2k'}
        for patch_body in ({'n':-1},{'n':128},{'n':True},{'quality':'8k'},{'images':['https://user:pass@example.com']},{'layer_max_count':7}):
            with self.assertRaises(ValueError):normalize(dict(body,**patch_body))
        with tempfile.TemporaryDirectory() as directory:
            from pathlib import Path
            job={'id':'mai_'+'a'*32,'status':'processing','created_at':1,'updated_at':1,'request':body}
            Path(directory,job['id']+'.json').write_text(json.dumps(job))
            store=Store(directory,'http://unused','key');self.assertEqual(store.view(job['id'])['status'],'failed');self.assertNotIn('request',store.view(job['id']));store.pool.shutdown()

    def test_private_bearer_auth_all_task_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            server=http.server.ThreadingHTTPServer(('127.0.0.1',0),Handler); server.auth_digest=hashlib.sha256(b'Bearer correct-secret').digest();server.store=Store(directory,'http://unused','key')
            thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start();base='http://127.0.0.1:'+str(server.server_port)
            for path,body in [('/v1/images/tasks/mai_'+'b'*32,None),('/v1/images/generations/async',b'{}')]:
                for authorization in ['', 'Bearer wrong-secret']:
                    with self.assertRaises(urllib.error.HTTPError) as ctx:urllib.request.urlopen(urllib.request.Request(base+path,data=body,headers={'Authorization':authorization}))
                    self.assertEqual(ctx.exception.code,401)
            with urllib.request.urlopen(base+'/healthz') as r:self.assertEqual(r.status,200)
            server.shutdown();server.server_close();thread.join();server.store.pool.shutdown()

if __name__=='__main__':unittest.main()

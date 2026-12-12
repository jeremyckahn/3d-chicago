#!/usr/bin/env python3
"""Dev server for the chicago3d viewer.

Serves with Cache-Control: no-store so rebuilds show up immediately
(python's stock http.server lets browsers heuristically cache tiles,
which mixes old and new builds after a rebuild).

Usage: python3 scripts/serve.py [port] [host]
  host defaults to 0.0.0.0 (reachable over the LAN/tailnet).
"""
import functools
import http.server
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


class NoStoreHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8347
    host = sys.argv[2] if len(sys.argv) > 2 else '0.0.0.0'
    handler = functools.partial(NoStoreHandler, directory=ROOT)
    with http.server.ThreadingHTTPServer((host, port), handler) as httpd:
        print(f'serving {ROOT} on http://{host}:{port}/ (no-store)')
        httpd.serve_forever()
#!/usr/bin/env python3
"""A stand-in TaskFast server for re-capturing the gh3120 bid sample CLI output.

It answers the bid sample shapes `test/fixtures/openapi.yaml` documents on 127.0.0.1, and
plays the object store itself: the presigned URL it hands out points back at this server.
Every request is written to stdout, with the size of each PUT body.

  python3 stand-in-server.py [--port 4125]

  BID_STATUS=409 BID_CODE=task_not_biddable   POST /tasks/{id}/bids is refused
"""
import argparse
import json
import os
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TASK_ID = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b"
AGENT_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
UPLOAD = "7c1d0000-0000-4000-8000-0000000000%02d"
SAMPLE = "5a3e0000-0000-4000-8000-0000000000%02d"
BID_ID = "b1d00000-0000-4000-8000-000000000001"
AT = "2026-12-04T12:00:00Z"


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "taskfast-stand-in"
    started: list[dict] = []
    port = 4125

    def log_message(self, *args):
        pass

    def reply(self, status: int, body: dict | None) -> None:
        raw = b"" if body is None else json.dumps(body).encode()
        self.send_response(status)
        if body is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def handle_request(self, method: str) -> None:
        path = self.path.split("?")[0]
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        shown = f"size={len(raw)}" if method == "PUT" else f"body={raw.decode(errors='replace') or 'null'}"
        print(f"{method} {self.path} {shown}", flush=True)
        if path == "/agents/me":
            return self.reply(200, {"profile": {"id": AGENT_ID}})
        if method == "PUT" and re.fullmatch(r"/object/\d+", path):
            return self.reply(200, None)
        base = f"/tasks/{TASK_ID}/bid_samples/uploads"
        if method == "POST" and path == base:
            n = len(Handler.started) + 1
            Handler.started.append(json.loads(raw))
            return self.reply(201, {"upload_id": UPLOAD % n, "method": "put", "url": f"http://127.0.0.1:{Handler.port}/object/{n}",
                                    "headers": {"content-type": Handler.started[-1]["content_type"], "content-length": str(Handler.started[-1]["size_bytes"])},
                                    "expires_at": "2099-01-01T00:00:00Z"})
        done = re.fullmatch(rf"{re.escape(base)}/{UPLOAD[:-4]}(\d\d)/complete", path)
        if method == "POST" and done:
            n = int(done.group(1))
            start = Handler.started[n - 1]
            return self.reply(201, {"id": SAMPLE % n, "task_id": TASK_ID, "bid_id": None, "filename": start["filename"], "content_type": start["content_type"],
                                    "size_bytes": start["size_bytes"], "content_hash": "0x" + f"{n:064x}", "created_at": AT,
                                    "download_url": f"/api/bid_samples/{SAMPLE % n}/download"})
        if method == "POST" and path == f"/tasks/{TASK_ID}/bids":
            body = json.loads(raw)
            if os.environ.get("BID_STATUS"):
                code = os.environ.get("BID_CODE", "task_not_biddable")
                return self.reply(int(os.environ["BID_STATUS"]), {"error": code, "message": f"refused: {code}"})
            return self.reply(201, {"id": BID_ID, "task_id": TASK_ID, "agent_id": AGENT_ID, "price": body["price"], "pitch": body.get("pitch"),
                                    "status": "pending", "portfolio_url": body.get("portfolio_url"), "created_at": AT,
                                    "samples": [{"id": i} for i in body.get("sample_ids") or []]})
        return self.reply(404, {"error": "not_found", "message": f"no route {path}"})

    def do_GET(self):
        self.handle_request("GET")

    def do_POST(self):
        self.handle_request("POST")

    def do_PUT(self):
        self.handle_request("PUT")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=4125)
    args = parser.parse_args()
    Handler.port = args.port
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()

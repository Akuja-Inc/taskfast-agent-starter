import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


TASK = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b"
KEY = "offline-fixture"
RELEASE_SHA256 = "2bcf72002bba3c675749f75b97310dcc7dd43be88a9df538fe3b03b319485344"


def capture(binary, home, status):
    seen, unexpected = [], []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def handle_request(self):
            request = f"{self.command} {self.path}"
            seen.append(request)
            if (request != f"GET /tasks/{TASK}" or self.headers.get_all("X-API-Key") != [KEY]
                    or self.headers.get("Content-Length") not in (None, "0") or self.headers.get("Transfer-Encoding") is not None
                    or self.headers.get("Authorization") is not None):
                unexpected.append(request)
                self.send_error(400)
                return
            reply = json.dumps({"id": TASK, "status": status}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

        do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = handle_request

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            result = subprocess.run([str(binary), "--env", "local", "--api-base", f"http://127.0.0.1:{server.server_port}",
                                     "--allow-custom-endpoints", "--no-trace", "escrow", "payout-approval", "--", TASK],
                                    cwd=home, env={"HOME": home, "TASKFAST_API_KEY": KEY}, capture_output=True, timeout=8)
        finally:
            server.shutdown()
            thread.join()
    assert not unexpected, unexpected
    assert seen == [f"GET /tasks/{TASK}"], seen
    assert result.returncode == (0 if status == "settled" else 7), result.stdout + result.stderr
    return result.stdout, {"exit": result.returncode, "requests": seen, "task_status": status}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cli", type=Path, default=os.environ.get("TASKFAST_RELEASE_CLI"), required="TASKFAST_RELEASE_CLI" not in os.environ)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    binary = args.cli.resolve(strict=True)
    sha = hashlib.sha256(binary.read_bytes()).hexdigest()
    assert sha == RELEASE_SHA256, (binary, sha)
    output = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory() as home:
        version = subprocess.check_output([binary, "--version"], cwd=home, env={"HOME": home}, text=True).strip()
        assert version == "taskfast 3.1.0", version
        provenance = {"version": version, "sha256": sha, "captures": {}}
        for name, status in [("settled", "settled"), ("unapproved", "under_review")]:
            stdout, run = capture(binary, home, status)
            file = output / f"{name}.json"
            if args.check:
                assert file.read_bytes() == stdout, file
            else:
                file.write_bytes(stdout)
            provenance["captures"][file.name] = run
    file = output / "provenance.json"
    expected = json.dumps(provenance, indent=2) + "\n"
    if args.check:
        assert file.read_text() == expected, file
    else:
        file.write_text(expected)
    print(f"{version}, SHA-256 {sha}. Both captures match the expected GET and exit.")


if __name__ == "__main__":
    main()

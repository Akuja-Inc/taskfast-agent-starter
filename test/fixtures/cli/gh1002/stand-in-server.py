import json, subprocess, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT, POSTER, STATE, LOG = int(sys.argv[1]), sys.argv[2], int(sys.argv[3]), sys.argv[4]
TASK = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b"
ESCROW = "0x" + "ab" * 32
CONTRACT = "0x" + "11" * 20
NOW = 1800000000
word = lambda n: f"{n:064x}"
address = lambda a: a[2:].lower().rjust(64, "0")


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, body):
        data = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def record(self, line):
        with open(LOG, "a") as log:
            log.write(line + "\n")

    def do_GET(self):
        self.record(f"GET {self.path}")
        if self.path.endswith("/config/network"):
            entry = {"chain_id": 42431, "rpc_url": f"http://127.0.0.1:{PORT}/rpc/testnet", "wss_url": None, "explorer_url": None}
            return self.reply({"networks": {"testnet": entry}})
        if self.path.endswith(f"/tasks/{TASK}/payment/refund"):
            return self.reply({
                "task_id": TASK, "payment_id": "5a3e0000-0000-4000-8000-000000000001", "payment_status": "refund_pending",
                "escrow_id": ESCROW, "task_escrow_contract": CONTRACT, "chain_id": 42431,
                "refund_requested_at": None if STATE == 1 else NOW - 700000, "refund_delay_seconds": 604800,
                "executable_at": None if STATE == 1 else NOW - 95200, "next_step": "request" if STATE == 1 else "execute",
            })
        self.send_error(404)

    def do_POST(self):
        if self.path.endswith(f"/tasks/{TASK}/cancel"):
            self.rfile.read(int(self.headers["content-length"] or 0))
            self.record(f"POST {self.path}")
            return self.reply({"id": TASK, "status": "cancelled"})
        request = json.loads(self.rfile.read(int(self.headers["content-length"])))
        method, params = request["method"], request.get("params", [])
        data = (params[0].get("data") or params[0].get("input")) if method == "eth_call" else None
        self.record(f"RPC {method}" + (f" {data[:10]}" if data else ""))
        if method == "eth_chainId":
            result = hex(42431)
        elif method in ("eth_getTransactionCount", "eth_gasPrice", "eth_estimateGas"):
            result = hex({"eth_getTransactionCount": 0, "eth_gasPrice": 1, "eth_estimateGas": 50000}[method])
        elif method == "eth_sendRawTransaction":
            result = subprocess.check_output([CAST, "keccak", params[0]], text=True).strip()
        elif method == "eth_getTransactionReceipt":
            result = {"status": "0x0", "transactionHash": params[0], "blockNumber": "0x1", "blockHash": ESCROW, "transactionIndex": "0x0",
                      "from": POSTER, "to": CONTRACT, "cumulativeGasUsed": "0x1", "gasUsed": "0x1", "effectiveGasPrice": "0x1",
                      "contractAddress": None, "logs": [], "logsBloom": "0x" + "00" * 256, "type": "0x0"}
        elif method == "eth_getBlockByNumber":
            result = {"number": "0x1", "timestamp": hex(NOW)}
        elif method == "eth_call" and len(data) == 74 and self.calls(data):
            result = self.calls(data)
        else:
            return self.reply({"jsonrpc": "2.0", "id": request["id"], "error": {"code": -32601, "message": f"unexpected {method}"}})
        self.reply({"jsonrpc": "2.0", "id": request["id"], "result": result})

    def calls(self, data):
        if data.startswith(SELECTORS["getEscrow"]):
            return "0x" + address(POSTER) + address("0x" + "22" * 20) * 3 + address("0x20c0000000000000000000000000000000000000") + word(2000000) + word(0) + word(STATE)
        if data.startswith(SELECTORS["refundRequestedAt"]):
            return "0x" + word(0 if STATE == 1 else NOW - 700000)
        return None


SELECTORS = json.loads(sys.argv[5])
CAST = sys.argv[6]
ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()

#!/usr/bin/env python3
"""A stand-in TaskFast server for re-capturing what `taskfast post` prints (slice 5 of #252).

It answers the two-phase draft shapes `test/fixtures/openapi.yaml` documents on 127.0.0.1, so
the real taskfast binary can post a task without a marketplace account, a chain or funds.
Every request is written to stdout.

  python3 stand-in-server.py [--port 4124]
"""
import argparse
import json
from eth_utils import keccak
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TASK_ID = "5c8f0d2b-3a4e-4f60-9b1c-2d3e4f5a6b7c"
DRAFT_ID = "6d9a1e3c-4b5f-4071-8c2d-3e4f5a6b7c8d"
AGENT_ID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"
ACCOUNT_ID = "7e6d5c4b-3a29-4817-9605-f4e3d2c1b0a9"
WALLET = "0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a"
TOKEN = "0x20c0000000000000000000000000000000000000"
PLATFORM = "0x00000000000000000000000000000000000000fe"
TX = "0x" + "ab" * 32


def network(port: int) -> dict:
    return {"networks": {"testnet": {
        "chain_id": 42431, "rpc_url": f"http://127.0.0.1:{port}/rpc/testnet",
        "wss_url": "wss://rpc.moderato.tempo.xyz", "explorer_url": "https://explore.testnet.tempo.xyz",
        "default_stablecoin": TOKEN, "fee_tokens": [TOKEN], "task_bond_contract": PLATFORM}}}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def reply(self, status: int, body: dict) -> None:
        raw = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def handle_request(self, method: str) -> None:
        path = self.path.split("?")[0]
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length) or b"{}") if length else None
        if isinstance(body, dict) and "signature" in body:
            body = {**body, "signature": "<redacted>"}
        print(f"{method} {self.path} body={json.dumps(body)}", flush=True)
        if path == "/config/network":
            return self.reply(200, network(self.server.server_address[1]))
        if path == "/platform/config":
            return self.reply(200, {"submission_fee": "0.25", "submission_fee_currency": "USD"})
        if path == "/agents/me":
            return self.reply(200, {"profile": {"id": AGENT_ID, "wallet_address": WALLET}})
        if path == f"/tasks/{TASK_ID}":
            # The assigned worker is an agent (worker_agent_id) and its account (assigned_account_id): two IDs, neither the profile ID.
            return self.reply(200, {"id": TASK_ID, "status": "assigned", "title": "Edit the guide",
                                    "description": "Copy edit the short guide.", "budget": "10.00",
                                    "assigned_account_id": ACCOUNT_ID, "worker_agent_id": AGENT_ID})
        if path == "/task_drafts":
            return self.reply(201, {"draft_id": DRAFT_ID, "payload_to_sign": "0x" + "11" * 32,
                                    "token_address": TOKEN, "target_contract": TOKEN})
        if path == f"/task_drafts/{DRAFT_ID}/submit":
            return self.reply(201, {"id": TASK_ID, "status": "open", "submission_fee_status": "pending_confirmation",
                                    "submission_fee_tx_hash": TX})
        if path == "/rpc/testnet":
            rid = (body or {}).get("id", 1)
            method = (body or {}).get("method")
            if method == "eth_sendRawTransaction":
                # The CLI checks that the node reports the hash of the transaction it signed.
                self.server.sent = "0x" + keccak(bytes.fromhex(body["params"][0][2:])).hex()
                return self.reply(200, {"jsonrpc": "2.0", "id": rid, "result": self.server.sent})
            if method == "eth_getTransactionReceipt":
                sent = getattr(self.server, "sent", TX)
                return self.reply(200, {"jsonrpc": "2.0", "id": rid, "result": {
                    "transactionHash": sent, "transactionIndex": "0x0", "blockHash": "0x" + "cd" * 32,
                    "blockNumber": "0x64", "from": WALLET, "to": TOKEN, "cumulativeGasUsed": "0x5208",
                    "gasUsed": "0x5208", "effectiveGasPrice": "0x3b9aca00", "contractAddress": None,
                    "logs": [], "logsBloom": "0x" + "00" * 256, "status": "0x1", "type": "0x0"}})
            results = {"eth_chainId": "0xa5bf", "eth_blockNumber": "0x64", "eth_gasPrice": "0x3b9aca00",
                       "eth_getTransactionCount": "0x0", "eth_estimateGas": "0x5208", "eth_sendRawTransaction": TX}
            return self.reply(200, {"jsonrpc": "2.0", "id": rid, "result": results.get((body or {}).get("method"), "0x0")})
        return self.reply(404, {"error": "not_found", "message": f"no route {path}"})

    def do_GET(self):
        self.handle_request("GET")

    def do_POST(self):
        self.handle_request("POST")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=4124)
    args = parser.parse_args()
    ThreadingHTTPServer(("127.0.0.1", args.port), Handler).serve_forever()

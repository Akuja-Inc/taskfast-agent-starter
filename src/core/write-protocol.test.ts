import { expect, it } from "vitest";
import { TOOLS } from "./tools.js";
import { proofRead } from "./write-protocol.js";

it("write lane (AGENTS.md, Reserve before dispatch): a protocol's reads never reach a file download", async () => {
  const sent: string[][] = [];
  const read = proofRead(async (args) => { sent.push(args); return { outcome: "ok" }; });
  for (const args of [["task", "file", "download", "--", "t", "f"], ["artifact", "download", "--", "t", "a"]]) {
    await expect(read(args), args.join(" ")).rejects.toThrow("a write protocol cannot send");
  }
  expect(sent).toEqual([]);
});

it("write lane (AGENTS.md, Reserve before dispatch): a protocol's reads refuse every write command and pass a read or a dry run", async () => {
  const sent: string[][] = [];
  const read = proofRead(async (args) => { sent.push(args); return { outcome: "ok" }; });
  const writes = Object.values(TOOLS).flatMap((tool) => (tool.kind === "write" || tool.kind === "money") && tool.command ? [tool.command.split(" ")] : []);
  expect(writes.length).toBeGreaterThan(10);
  for (const args of [...writes, ["artifact", "delete"], ["escrow", "sweep", "--dry-run"], ["cast", "rpc", "--", "eth_sendRawTransaction", "[]"], ["cast", "rpc", "--", "eth_getTransactionReceipt", "[]"], ["escrow", "sign", "--", "--dry-run"], ["escrow", "refund", "--", "--dry-run"]]) {
    await expect(read(args), args.join(" ")).rejects.toThrow("a write protocol cannot send");
  }
  expect(sent).toEqual([]);
  const allowed = [["escrow", "sign", "--dry-run", "--", "b"], ["task", "bids", "--limit=100", "--", "t"], ["task", "bids", "--limit=100", "--cursor=c", "--", "t"], ["task", "get", "--", "t"], ["escrow", "refund", "--dry-run", "--", "t"], ["cast", "rpc", "--", "eth_chainId"], ["cast", "rpc", "--", "eth_getTransactionReceipt", JSON.stringify([`0x${"cd".repeat(32)}`])]];
  for (const args of allowed) await expect(read(args)).resolves.toEqual({ outcome: "ok" });
  expect(sent).toEqual(allowed);
});

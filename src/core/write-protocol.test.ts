import { expect, it } from "vitest";
import { TOOLS } from "./tools.js";
import { proofRead } from "./write-protocol.js";

it("write lane (AGENTS.md, Reserve before dispatch): a protocol's reads refuse every write command and pass a read or a dry run", async () => {
  const sent: string[][] = [];
  const read = proofRead(async (args) => { sent.push(args); return { outcome: "ok" }; });
  const writes = Object.values(TOOLS).flatMap((tool) => (tool.kind === "write" || tool.kind === "money") && tool.command ? [tool.command.split(" ")] : []);
  expect(writes.length).toBeGreaterThan(10);
  for (const args of [...writes, ["artifact", "delete"], ["escrow", "sweep"], ["cast", "rpc", "--", "eth_sendRawTransaction"], ["escrow", "sign", "--", "--dry-run"]]) {
    await expect(read(args), args.join(" ")).rejects.toThrow("a write protocol cannot send");
  }
  expect(sent).toEqual([]);
  const allowed = [["task", "get", "--", "t"], ["task", "bids", "--limit=100", "--", "t"], ["cast", "rpc", "--", "eth_chainId"], ["escrow", "sign", "--dry-run", "--", "b"], ["escrow", "refund", "--dry-run", "--", "t"]];
  for (const args of allowed) await expect(read(args)).resolves.toEqual({ outcome: "ok" });
  expect(sent).toEqual(allowed);
});

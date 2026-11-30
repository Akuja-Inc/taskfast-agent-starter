import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { consoleLink } from "./console-link.js";

it("waits for the newline before it trusts a console link, so a split token is never used", async () => {
  const out = new PassThrough();
  const found = consoleLink(out, 1_000);
  out.write("console: http://127.0.0.1:7070/#token=abc");
  const early = await Promise.race([found, new Promise((resolve) => setTimeout(() => resolve("pending"), 50))]);
  expect(early).toBe("pending");
  out.write("def\n");
  expect((await found).hash).toBe("#token=abcdef");
});

it("rejects when no link arrives before its deadline", async () => {
  await expect(consoleLink(new PassThrough(), 30)).rejects.toThrow("no console link");
});

it("rejects at once when stdout ends without a full link", async () => {
  const out = new PassThrough();
  const found = consoleLink(out, 5_000);
  out.write("console: http://127.0.0.1:7070/#token=ab");
  out.end();
  await expect(found).rejects.toThrow("ended");
});

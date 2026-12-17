import { describe, expect, it } from "vitest";
import { cliOutcome, uploadNotSent } from "./cli.js";

const TASK = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const HASH = `0x${"ab".repeat(32)}`;
const envelope = (code: string, extra: object = {}) => JSON.stringify({ ok: false, error: { code, message: "upload did not finish", ...extra } });
const sent = (args: string[], stdout: string) => {
  const result = cliOutcome(stdout, "exit 11");
  return uploadNotSent(args, result) ? { ...result, notSent: true } : result;
};
const submit = ["task", "submit", "--summary=Done", "--artifact=a.png", "--", TASK];
const remedy = ["task", "remedy", "--summary=Fixed", "--artifact=a.png", "--", TASK];

describe("upload not completed", () => {
  it("treats a submit that ends with upload_not_completed as not sent", () => {
    for (const args of [submit, remedy]) {
      expect(sent(args, envelope("upload_not_completed"))).toMatchObject({ outcome: "uncertain", notSent: true, error: "upload_not_completed: upload did not finish" });
    }
  });

  it("keeps every other submit failure uncertain", () => {
    const others: Array<[string, "uncertain" | "failed"]> = [
      [envelope("server"), "uncertain"],
      [envelope("network"), "uncertain"],
      [envelope("rate_limited"), "failed"],
      [envelope("decode"), "uncertain"],
      [envelope("handed_in_clock_not_started", { partial: { signed_tx_hash: HASH } }), "uncertain"],
      [envelope("upload_not_completed", { partial: { signed_tx_hash: HASH } }), "uncertain"],
      ["not json", "uncertain"],
      ["", "uncertain"],
      [JSON.stringify({ ok: false, error: { message: "upload_not_completed: text only" } }), "uncertain"],
    ];
    for (const args of [submit, remedy]) {
      for (const [stdout, outcome] of others) {
        const result = sent(args, stdout);
        expect(result.outcome).toBe(outcome);
        expect(result.notSent).toBeUndefined();
      }
    }
  });

  it("ignores the code on other commands", () => {
    for (const args of [["bid", "create", "--price=1.00", "--", TASK], ["task", "claim", "--", TASK], ["task", "approve", "--", TASK], ["me"]]) {
      expect(sent(args, envelope("upload_not_completed")).notSent).toBeUndefined();
    }
  });
});

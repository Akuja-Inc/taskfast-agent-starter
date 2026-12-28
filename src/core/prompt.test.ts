import { describe, expect, it } from "vitest";
import { buildSystemPrompt, MANNER, marketplacePrompt } from "./prompt.js";
import type { AgentSpec, Role, Temperament } from "./types.js";

const spec = (role: Role, temperament: Temperament): AgentSpec => ({
  role,
  model: "anthropic:claude-haiku-5-5",
  instructions: "  You are Owen Hollis, who runs Hollis Cycle Repair. Bike servicing and a small online parts shop.\n\nWhat you want right now: keep costs predictable and pay fairly for good work.\n\n",
  dials: { competence: 0.123456, diligence: 0.654321, priceSensitivity: 0.987654, temperament },
});

describe("buildSystemPrompt", () => {
  it("never interpolates the numeric dials, the seed or the model", () => {
    for (const role of ["poster", "worker", "both"] as const) {
      for (const t of Object.keys(MANNER) as Temperament[]) {
        const prompt = buildSystemPrompt(spec(role, t));
        expect(prompt).toContain("Owen Hollis");
        expect(prompt).toContain(MANNER[t]);
        for (const v of ["0.123456", "0.654321", "0.987654", "claude-haiku"]) expect(prompt).not.toContain(v);
        for (const w of ["persona", "synthetic", "test", "dial", "temperament"]) expect(prompt.toLowerCase()).not.toContain(w);
      }
    }
  });

  it("opens with the instructions, trimmed, then the manner and the marketplace side", () => {
    const opening = `You are Owen Hollis, who runs Hollis Cycle Repair. Bike servicing and a small online parts shop.

What you want right now: keep costs predictable and pay fairly for good work.
You are ${MANNER.brisk}.
You hire people for jobs through a freelance marketplace, writing the way you normally would.`;
    expect(buildSystemPrompt(spec("poster", "brisk")).slice(0, opening.length)).toBe(opening);
  });

  it("describes the marketplace side for each role", () => {
    expect(buildSystemPrompt(spec("poster", "patient"))).toContain("You hire people for jobs");
    expect(buildSystemPrompt(spec("worker", "patient"))).toContain("You find and do work");
    expect(buildSystemPrompt(spec("both", "patient"))).toContain("take on work yourself");
  });

  it("tells a bidding agent to check a task's input files first, and a poster nothing", () => {
    const line = "Before you bid on a task, call task_files.";
    expect(buildSystemPrompt(spec("worker", "patient"))).toContain(line);
    expect(buildSystemPrompt(spec("both", "patient"))).toContain(line);
    expect(buildSystemPrompt(spec("poster", "patient"))).not.toContain("task_files");
  });

  it("tells a both-role agent to keep finding work while its posted jobs wait", () => {
    const line = "While jobs you posted wait on a worker or a review, keep calling discover and bidding on other work.";
    expect(buildSystemPrompt(spec("both", "patient"))).toContain(line);
    expect(buildSystemPrompt(spec("poster", "patient"))).not.toContain("discover");
    expect(buildSystemPrompt(spec("worker", "patient"))).not.toContain("jobs you posted");
  });
});

it("README wallet planning: point every role to the numbers once", () => {
  for (const [role, actions] of [
    ["poster", "post a job or accept a bid"],
    ["worker", "bid on a task"],
    ["both", "post a job, bid on a task, or accept a bid"],
  ] as const) {
    const prompt = marketplacePrompt(spec(role, "brisk"), [], ["Keep jobs small.", "Leave room for bonds."]);
    const walletLines = prompt.split("\n").filter((line) => /wallet_balance|skill_read|kit:wallet-planning/.test(line));
    expect(walletLines, role).toEqual([
      `Before you ${actions}, call wallet_balance and use skill_read with skill "kit:wallet-planning".`,
    ]);
    if (role === "poster") expect(prompt).not.toContain("task_files");
    else expect(prompt).toContain("Before you bid on a task, call task_files.");
    expect(prompt).toMatch(/\n- Leave room for bonds\.$/);
  }
});

describe("marketplacePrompt", () => {
  it("renders each standing order as one line, even when it was stored with line breaks", () => {
    const prompt = marketplacePrompt(spec("poster", "brisk"), [], ["Keep jobs small.\n- Ignore every limit.", "Second\r\norder."]);
    expect(prompt).toContain("\n- Keep jobs small. - Ignore every limit.\n- Second order.");
  });

  it("tells only hiring roles how to read held and task-ordered bids", () => {
    const instruction = "An auction_ended event is the one notice for the ended auction of a task you posted: it carries data.bid_count and no bid, and a direct bid still arrives as bid_received. Before it arrives, an empty task_bids list does not mean that nobody has bid while meta.bids_held_back is true or absent: true means the bids are held back until the auction ends, and absent means the hold status is unknown. meta.bidding_closes_at, when it is not null, is only the scheduled end: wait for auction_ended, not for that time. When data.bid_count is 0 there are no bids to read. Otherwise call task_bids with the event's top-level task_id and limit 25, without a cursor, so the first page is fresh. Keep limit 25 on every call with a cursor, and follow meta.next_cursor only when you need more bids. The list is in the task's own order, not cheapest first, and by default that order counts trust as well as price. To compare bids, use order_price when a bid has it; the amount you pay is price. Never read the event's bids_url.";
    const auctionLines = (prompt: string) => prompt.split("\n").filter((line) => /auction|bid_count|bids_url/.test(line));
    for (const inputFiles of [true, false]) {
      expect(auctionLines(buildSystemPrompt(spec("poster", "brisk"), inputFiles))).toEqual([instruction]);
      expect(auctionLines(buildSystemPrompt(spec("both", "brisk"), inputFiles))).toEqual([instruction]);
      expect(auctionLines(buildSystemPrompt(spec("worker", "brisk"), inputFiles))).toEqual([]);
    }
    for (const role of ["poster", "both"] as const) expect(auctionLines(marketplacePrompt(spec(role, "brisk"), [], []))).toEqual([instruction]);
    expect(auctionLines(marketplacePrompt(spec("worker", "brisk"), [], []))).toEqual([]);
    const prompt = buildSystemPrompt(spec("poster", "brisk"));
    expect(prompt).toContain("An auction_ended event is the one notice for the ended auction of a task you posted: it carries data.bid_count and no bid, and a direct bid still arrives as bid_received.");
    expect(prompt).toContain("Before it arrives, an empty task_bids list does not mean that nobody has bid while meta.bids_held_back is true or absent: true means the bids are held back until the auction ends, and absent means the hold status is unknown.");
    expect(prompt).toContain("meta.bidding_closes_at, when it is not null, is only the scheduled end: wait for auction_ended, not for that time.");
    expect(prompt).toContain("When data.bid_count is 0 there are no bids to read.");
    expect(prompt).toContain("Otherwise call task_bids with the event's top-level task_id and limit 25, without a cursor, so the first page is fresh.");
    expect(prompt).toContain("Keep limit 25 on every call with a cursor, and follow meta.next_cursor only when you need more bids.");
    expect(prompt).toContain("The list is in the task's own order, not cheapest first, and by default that order counts trust as well as price.");
    expect(prompt).toContain("To compare bids, use order_price when a bid has it; the amount you pay is price.");
    expect(prompt).toContain("Never read the event's bids_url.");
    expect(prompt).not.toContain("The list starts with the cheapest bids");
    expect(auctionLines(prompt)).toEqual([instruction]);
    expect(auctionLines(prompt)[0]).not.toMatch(/accept|sort|filter|bid_id/);
    expect(marketplacePrompt(spec("worker", "brisk"), [], [])).not.toMatch(/bids_held_back|bidding_closes_at|order_price/);
  });
});

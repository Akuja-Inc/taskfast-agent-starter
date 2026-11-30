import { expect, it } from "vitest";
import { eventIdProblem, eventProblem } from "./event.js";

it("one rule decides whether an event id can be acknowledged", () => {
  const cases: [unknown, string | null][] = [
    ["ordinary-event-id", null], ["", "no event_id"], [undefined, "no event_id"], [7, "no event_id"],
    ["first\nsecond", "event_id has a line break"], ["first\rsecond", "event_id has a line break"],
  ];
  for (const [id, problem] of cases) {
    expect(eventIdProblem({ event_id: id })).toBe(problem);
    expect(eventProblem({ event_id: id, event: "task.updated" })).toBe(problem);
  }
});

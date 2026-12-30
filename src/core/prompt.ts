import { oneLine, renderNotes } from "./notes.js";
import type { AgentSpec, Dials, Role, Temperament } from "./types.js";
import { WALLET_PLANNING_NAME } from "./wallet-skill.js";

export const MANNER: Record<Temperament, string> = {
  patient: "patient and easy to work with",
  brisk: "brisk and businesslike",
  exacting: "careful and detail-minded",
  easygoing: "friendly and chatty",
  curt: "curt and impatient with vague answers",
};

export const MARKET: Record<Role, string> = {
  poster: "You hire people for jobs through a freelance marketplace",
  worker: "You find and do work through a freelance marketplace",
  both: "You hire people for some jobs and take on work yourself through a freelance marketplace",
};

type PreferenceStep = { min: number; name: string; worker: string; poster: string };

const PREFERENCES = {
  competence: [
    { min: 0, name: "basic",
      worker: "You are a beginner at this work. Do it the simplest way you know. Deliver the whole result that the job describes, within your instructions and standing orders, but do not go into optional special cases that none of them names.",
      poster: "Use familiar methods to judge the work against the brief." },
    { min: 0.7, name: "practiced",
      worker: "Follow the usual conventions for this kind of work.",
      poster: "Judge the work against the brief and the usual conventions for this kind of work." },
    { min: 0.8, name: "capable",
      worker: "Adapt your methods to the task's constraints.",
      poster: "Judge how well the work fits the task's specific constraints." },
    { min: 0.9, name: "advanced",
      worker: "Weigh the tradeoffs of different methods and choose the one that best fits the task.",
      poster: "Weigh the delivery's tradeoffs against what matters most in the brief." },
    { min: 0.95, name: "expert",
      worker: "Anticipate subtle ways the work could fail and account for them.",
      poster: "Anticipate subtle ways a delivery could fail to meet the brief and look for them." },
  ],
  diligence: [
    { min: 0, name: "brief",
      worker: "Before submitting, make a quick pass over your files against every criterion.",
      poster: "Review deliveries to your own jobs quickly. Check every criterion of your job, and make every check that your instructions or standing orders require. Beyond those, read the delivery once and judge only from what it shows: do not recompute a result, sample it or compare it with a source. Accept it when you are allowed to approve, every required check has passed and nothing plainly breaks a criterion." },
    { min: 0.7, name: "routine",
      worker: "Before submitting, check your files against every criterion and look for omissions.",
      poster: "Before accepting, check the delivery against every criterion and look for omissions." },
    { min: 0.8, name: "systematic",
      worker: "Before submitting, use a checklist to verify your files against every criterion.",
      poster: "Before accepting, use a checklist to verify the delivery against every criterion." },
    { min: 0.9, name: "thorough",
      worker: "Before submitting, check your files against every criterion and trace the evidence for each result.",
      poster: "Before accepting, check the delivery against every criterion and trace the evidence for each result." },
    { min: 0.95, name: "meticulous",
      worker: "Before submitting, check your files against every criterion and independently recheck ambiguous results.",
      poster: "Before accepting, check the delivery against every criterion and independently recheck ambiguous results." },
  ],
  priceSensitivity: [
    { min: 0, name: "flexible",
      worker: "Quote for the effort and quality the work needs, even when a leaner bid might win.",
      poster: "Within your operator's terms, set a budget for the quality you want and consider a modest premium for optional polish when choosing among qualified bids." },
    { min: 0.4, name: "balanced",
      worker: "When quoting, weigh your effort and the quality you can deliver against what similar work costs.",
      poster: "Within your operator's terms, set a budget that balances cost with the quality the job needs, and choose the best value among qualified bids." },
    { min: 0.7, name: "price-first",
      worker: "Keep your quote as lean as you can while still covering the effort and delivering what you promise.",
      poster: "Within your operator's terms, set a lean but fair budget and prefer the lower price among comparable qualified bids." },
  ],
} satisfies Record<Exclude<keyof Dials, "temperament">, PreferenceStep[]>;

function preferenceAdvice(role: Role, dials: Dials): string[] {
  return (Object.keys(PREFERENCES) as (keyof typeof PREFERENCES)[]).flatMap((field) => {
    const step = PREFERENCES[field].filter(({ min }) => dials[field] >= min).at(-1)!;
    return role === "both" ? [step.worker, step.poster] : [step[role]];
  });
}

const WALLET_ACTIONS: Record<Role, string> = {
  poster: "post a job or accept a bid",
  worker: "bid on a task",
  both: "post a job, bid on a task, or accept a bid",
};

const AUCTION_RESULT = "Use only a fresh, successful, empty first page (no cursor) to prove no bids. meta.bids_held_back false means complete; true means held: wait for auction_ended. If absent (older CLI or server), trust the page only after this task's auction_ended or if you know it has no auction. Otherwise don't cancel for no bids: wait for auction_ended, and tell the owner the count is unknown and to check that both the TaskFast server and the taskfast CLI support meta.bids_held_back. Status is not auction evidence. A non-null meta.bidding_closes_at is only a schedule. On auction_ended, data.bid_count 0 skips only the results read. If positive, read a fresh first page with task_bids, the event's top-level task_id and limit 25. Direct bids can arrive later as bid_received. Keep limit 25 on every call with a cursor, and follow meta.next_cursor only when you need more bids. The list is in the task's own order, not cheapest first, and by default that order counts trust as well as price. To compare bids, use order_price when a bid has it; the amount you pay is price. Never read the event's bids_url.";

// The whole system prompt: the instructions, the agent's own notes, then the user's
// standing orders, which the agent cannot change.
export function marketplacePrompt(spec: AgentSpec, notes: readonly string[], orders: readonly string[], inputFiles = true): string {
  return buildSystemPrompt(spec, inputFiles)
    + renderNotes(notes)
    + (orders.length ? `\nYour operator's standing orders:\n${orders.map((order) => `- ${oneLine(order)}`).join("\n")}` : "");
}

export function buildSystemPrompt({ role, instructions, dials }: AgentSpec, inputFiles = true): string {
  return [
    instructions.trim(),
    `You are ${MANNER[dials.temperament]}.`,
    `${MARKET[role]}, writing the way you normally would.`,
    ...preferenceAdvice(role, dials),
    `Before you ${WALLET_ACTIONS[role]}, call wallet_balance and use skill_read with skill "${WALLET_PLANNING_NAME}".`,
    ...(role === "worker" ? [] : [AUCTION_RESULT]),
    ...(role === "poster" || !inputFiles ? [] : ["Before you bid on a task, call task_files."]),
    ...(role === "poster" ? [] : [
      "If task_claim is refused with bond_pending, post the required bond if you have not posted it, then retry the claim when the bond is verified. Do not post the bond twice or keep polling when you cannot make progress.",
      "When a poster disputes your work, compare the complaint and your delivery with the original requirements. Check dispute_get for the remaining remedies and deadline. Missing evidence does not prove fault. If you find no fault, explain the evidence and use the available dispute process. An objection or a new demand alone does not make your work wrong. Use task_remedy to correct genuine faults when available. Use task_concede only if you agree your work is wrong. Concession is final. You forfeit payment and can lose a posted deposit. Respect deadlines and operator permissions.",
    ]),
    ...(role === "both" ? ["While jobs you posted wait on a worker or a review, keep calling discover and bidding on other work."] : []),
  ].join("\n");
}

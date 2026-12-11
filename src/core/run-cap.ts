import type { Context } from "@earendil-works/chord/context";
import type { Conversation, ConversationId, Harness } from "@earendil-works/pi-durable";
import { Conversations, type ConversationRow, type RunClass } from "./conversation-list.js";

// The most conversations whose model runs at once. A run starts only when the kit submits an input to an
// idle conversation, so every such submit goes through `start`. An input to a conversation that is already
// running queues in its Pi inbox and starts nothing, so it is never held.
// A waiting conversation is a row in the conversation list with `pendingRun`, durable across restarts.
export const STARVED_MS = 10 * 60_000;
export const CLASS_RANK: Record<RunClass, number> = { operator: 0, job: 1, event: 2, background: 3 };

export type Waiting = { id: ConversationId; class: RunClass; since: string };

// The order the line is served in: operator work first; then job, event and background work by class;
// first come first served inside a class. Any other work that has waited past STARVED_MS ranks with job
// work, so a steady stream of new work cannot hold it back for good. Operator work never yields.
export function lineOrder(line: readonly Waiting[], nowMs: number): Waiting[] {
  const rank = (item: Waiting): number => item.class === "operator" ? 0 : nowMs - Date.parse(item.since) > STARVED_MS ? CLASS_RANK.job : CLASS_RANK[item.class];
  return [...line].sort((a, b) => rank(a) - rank(b) || (a.since < b.since ? -1 : a.since > b.since ? 1 : a.id - b.id));
}

export interface RunCapHost {
  harness: Pick<Harness, "inspect" | "snapshot">;
  root: Pick<Conversation, "commit">;
  context: Context;
  // The most conversations that may run at once.
  limit: number;
  now(): Date;
  log(line: string): void;
}
export type Started<S> = { started: true; value: S } | { started: false };

export function openRunCap(host: RunCapHost) {
  const { harness, root, context } = host;
  // One line decides who starts, so two submitters cannot both take the last slot.
  let tail: Promise<unknown> = Promise.resolve();
  const onLine = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  };
  let overshoot = 0;
  const open = async (): Promise<Record<string, ConversationRow>> => (await harness.snapshot(Conversations, context))?.open ?? {};
  const waitingOf = (rows: Record<string, ConversationRow>): Waiting[] => Object.entries(rows).flatMap(([key, row]) => row.pendingRun ? [{ id: Number(key) as ConversationId, ...row.pendingRun }] : []);

  async function running(): Promise<Set<number>> {
    const work = await harness.inspect(context);
    const live = new Set<number>(work.tasks.map((task) => task.record.conversationId as number));
    // Pi places an input into an idle conversation, and starts its task, in the commit that admits it.
    for (const submission of work.submissions) if (submission.status === "placed") live.add(submission.conversationId as number);
    const free = host.limit - live.size;
    if (free < 0 && live.size !== overshoot) host.log(`${live.size} conversations run at once, over the limit of ${host.limit}; nothing new starts until fewer run`);
    overshoot = free < 0 ? live.size : 0;
    return live;
  }
  const mark = (id: ConversationId, put: Waiting | undefined) => root.commit(async (tx) => {
    const index = await tx.doc(Conversations);
    const row = index.open[String(id)];
    if (!row) return;
    if (put) row.pendingRun = { class: put.class, since: put.since };
    else delete row.pendingRun;
    index.revision++;
  }, context);

  return {
    limit: host.limit,
    running: (): Promise<Set<number>> => onLine(running),
    waiting: async (): Promise<Waiting[]> => lineOrder(waitingOf(await open()), host.now().getTime()),
    // Runs `submit` now when the conversation may start a run, else records it in the line (when `wait`)
    // and returns false. The caller keeps the work where it was, so the next pass offers it again.
    start: <S,>(id: ConversationId, cls: RunClass, submit: () => Promise<S>, wait = true): Promise<Started<S>> => onLine(async () => {
      const live = await running();
      // A conversation that already runs takes the input as a busy one and needs no place: no list read.
      // A row left waiting from before is cleared by the next reconcile.
      if (live.has(id as number)) return { started: true, value: await submit() };
      const index = await open();
      const row = index[String(id)];
      const own = row?.pendingRun;
      const now = host.now();
      const line = lineOrder([...waitingOf(index).filter((item) => item.id !== id), { id, class: own && CLASS_RANK[own.class] < CLASS_RANK[cls] ? own.class : cls, since: own?.since ?? now.toISOString() }], now.getTime());
      if (line.findIndex((item) => item.id === id) >= host.limit - live.size) {
        if (wait && row && (!own || CLASS_RANK[cls] < CLASS_RANK[own.class])) await mark(id, { id, class: cls, since: own?.since ?? now.toISOString() });
        return { started: false };
      }
      const submitted = await submit();
      if (own) await mark(id, undefined);
      return { started: true, value: submitted };
    }),
    // Makes the line hold exactly the conversations in `wanted` (those idle and wanting a run), keeping each
    // one's first waiting time and best class. Run before a pass offers any work, so a conversation whose work
    // went away (a withdrawn message) stops holding a place.
    reconcile: (wanted: ReadonlyMap<number, RunClass>): Promise<void> => onLine(async () => {
      const live = await running();
      const index = await open();
      const now = host.now().toISOString();
      for (const [key, row] of Object.entries(index)) {
        const id = Number(key) as ConversationId;
        const cls = wanted.get(id);
        const want = cls !== undefined && !live.has(id);
        if (!want && row.pendingRun) await mark(id, undefined);
        else if (want && (!row.pendingRun || CLASS_RANK[cls] < CLASS_RANK[row.pendingRun.class])) await mark(id, { id, class: cls, since: row.pendingRun?.since ?? now });
      }
    }),
  };
}
export type RunCap = ReturnType<typeof openRunCap>;

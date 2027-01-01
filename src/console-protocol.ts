// The one home of the console host's refusal names, of the request bodies its clients share and of how a
// client reads a refusal. Like consoleSession, it is one self-contained factory with no imports, so the
// page embeds its source and Bun imports it.

// A name is a reason, not a sentence. The host may reword a refusal; it does not rename one.
export type RefusalName =
  | "invalid_request" | "not_found" | "no_conversation" | "message_not_found" | "message_placed"
  | "orders_changed" | "notes_changed" | "limits_changed" | "conversations_changed" | "lifecycle_changed" | "startup_changed"
  | "not_ready" | "not_archivable" | "question_open" | "read_only" | "too_many_streams"
  | "unauthorized" | "no_console_token" | "unknown_host" | "cross_origin"
  | "capabilities_unavailable" | "capability_refused" | "host_unavailable" | "internal";
export interface Refusal { status: number; refusal?: RefusalName; message?: string }

export interface MessageBody { requestId: string; text: string; steer?: true; conversation?: number }
export interface ChatBody { requestId: string; text: string; title?: string }
export interface ConversationBody { action: "archive" | "answer" | "checked"; revision: number; requestId?: string; text?: string }
export interface ListBody { text?: string; expect?: string; revision?: number }
export interface StartupBody { generation: number }

export function consoleProtocol() {
  const HEADER = "x-console-refusal";
  // A host from an older checkout sends no name, so the exact status and sentence it sent stand in for
  // one. These are the refusals that change what a client does, and no other code reads the words.
  const OLDER: [number, RegExp, RefusalName][] = [
    [404, /^Queued message not found\.$/, "message_not_found"],
    [409, /^The agent already has this message\.$/, "message_placed"],
    [409, /^orders changed; refresh$/, "orders_changed"],
    [409, /^notes changed; refresh$/, "notes_changed"],
    [409, /^limits changed; refresh$/, "limits_changed"],
    [409, /^conversations changed; refresh$/, "conversations_changed"],
    [404, /^no conversation \d+$/, "no_conversation"],
  ];
  const older = (status: number | undefined, message: string | undefined): RefusalName | undefined =>
    OLDER.find(([at, words]) => at === status && words.test(message ?? ""))?.[2];

  // What a failed response says. With no message, the caller shows the status text.
  async function read(response: { status: number; headers: { get(name: string): string | null }; json(): Promise<unknown> }): Promise<Refusal> {
    let message: string | undefined;
    try {
      const error = ((await response.json()) as { error?: unknown } | null)?.error;
      if (typeof error === "string" && error.length <= 4096) message = error;
    } catch {}
    const name = response.headers.get(HEADER);
    // A newer host's name is kept as it is: it matches no branch, and its words are never read.
    return { status: response.status, refusal: name === null ? older(response.status, message) : name as RefusalName, message };
  }
  return { HEADER, read, older };
}

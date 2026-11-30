import type { Readable } from "node:stream";

// Resolves with the link on the first complete "console: <url>" line, or rejects when the stream ends or at the deadline.
export function consoleLink(out: Readable, deadlineMs: number): Promise<URL> {
  return new Promise((resolve, reject) => {
    let text = "";
    const deadline = setTimeout(() => reject(new Error("no console link in time")), deadlineMs);
    out.on("end", () => { clearTimeout(deadline); reject(new Error("stdout ended without a console link")); });
    out.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      const line = text.split("\n").slice(0, -1).find((entry) => entry.startsWith("console: "));
      if (line) { clearTimeout(deadline); resolve(new URL(line.slice("console: ".length))); }
    });
  });
}

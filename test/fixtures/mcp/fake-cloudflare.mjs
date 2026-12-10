import { appendFileSync } from "node:fs";
import { JPEG } from "./jpeg.mjs";

// FAKE_CF_LOG records one line per request; FAKE_CF_FAIL makes the request fail with the token in its message.
globalThis.fetch = async () => {
  if (process.env.FAKE_CF_LOG) appendFileSync(process.env.FAKE_CF_LOG, "request\n");
  if (process.env.FAKE_CF_FAIL) throw new Error(`refused for ${process.env.CLOUDFLARE_API_TOKEN}`);
  return new Response(JSON.stringify({ success: true, result: { image: JPEG.toString("base64") } }));
};

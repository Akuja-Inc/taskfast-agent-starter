import { JPEG } from "./jpeg.mjs";

globalThis.fetch = async () => new Response(JSON.stringify({ success: true, result: { image: JPEG.toString("base64") } }));

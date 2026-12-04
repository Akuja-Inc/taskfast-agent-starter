export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("fake cloudflare jpeg")]);
globalThis.fetch = async () => new Response(JSON.stringify({ success: true, result: { image: JPEG.toString("base64") } }));

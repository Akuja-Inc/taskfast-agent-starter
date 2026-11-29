import { resolve } from "node:path";
import { defineConfig } from "vitest/config";

const stub = (name: string) => resolve(import.meta.dirname, "test/cloudflare-stubs", name);

export default defineConfig({
  resolve: {
    alias: [
      { find: /^cloudflare:workers$/, replacement: stub("workers.ts") },
      { find: /^@cloudflare\/containers$/, replacement: stub("containers.ts") },
      { find: /^@earendil-works\/pi-durable\/storage\/sqlite\/cloudflare$/, replacement: stub("storage.ts") },
      { find: /^\.\.\/agent\/agent\.json$/, replacement: stub("agent-file.ts") },
      { find: /^\.\.\/agent\/INSTRUCTIONS\.md$/, replacement: stub("instructions.ts") },
    ],
  },
  test: {
    environment: "node",
    globalSetup: ["test/build.ts"],
    // A test that asserts nothing can't fail.
    expect: { requireAssertions: true },
    include: ["test/**/*.test.ts", "src/**/*.test.ts", "cloudflare/src/**/*.test.ts"],
  },
});

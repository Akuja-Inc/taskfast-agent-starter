import { join } from "node:path";
import { openAgentStorage } from "../../src/core/storage.js";

export const store = { dir: "", opens: 0 };

export async function openDurableObjectSqliteStorage(_storage: unknown) {
  store.opens++;
  return openAgentStorage(join(store.dir, "state.sqlite"));
}

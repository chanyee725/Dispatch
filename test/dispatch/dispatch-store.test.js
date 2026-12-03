// The Dispatch state file: writes run one at a time, and close() writes the last state and stops writing,
// so a child that exits after shutdown cannot race the next server on the same .dispatch/state.json (E205).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stateLayout } from "../../server/dispatch/paths.js";
import { Store } from "../../server/dispatch/dispatch-store.js";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const scratch = () => { const d = mkdtempSync(path.join(tmpdir(), "drawing-store-")); dirs.push(d); return d; };

test("store: flushes that overlap do not trip over the shared temp file", async () => {
  const root = scratch();
  const store = new Store(root);
  store.data.seq = 1;
  const writes = Array.from({ length: 8 }, (_, i) => { store.data.seq = i + 1; return store.flush(); });
  await Promise.all(writes);
  assert.equal(JSON.parse(readFileSync(store.file, "utf8")).seq, 8);
  assert.equal(existsSync(store.file + ".tmp"), false);
});

test("store: close() writes the pending save once and later saves write nothing", async () => {
  const root = scratch();
  const store = new Store(root);
  store.data.seq = 5;
  store.save();
  await store.close();
  assert.equal(JSON.parse(readFileSync(store.file, "utf8")).seq, 5);
  // A late save (a child that exits after shutdown) is dropped; a restart reads the closed state.
  store.data.seq = 6;
  store.save();
  assert.equal(store.timer, null);
  await store.writing;
  assert.equal(JSON.parse(readFileSync(store.file, "utf8")).seq, 5);
});

async function loadGuard(enabled, legacy = false) {
  const root = scratch();
  const store = new Store(root, stateLayout(root, { legacy }));
  mkdirSync(path.dirname(store.file));
  writeFileSync(store.file, JSON.stringify({ settings: { guard: { enabled, five: 0.4 } } }));
  await store.load();
  return store;
}

test("store: disabled project guard survives shared threshold updates and state saves", async () => {
  const store = await loadGuard(false);
  let shared = { guard: { five: 0.6, openai: { five: 0.7 } } };
  store.useSharedSettings(() => shared);
  assert.deepEqual(store.data.settings.guard, { enabled: false, five: 0.6, seven: 0.85, openai: { five: 0.7 } });

  shared = { guard: { five: 0.5, seven: 0.75 } };
  assert.deepEqual(store.data.settings.guard, { enabled: false, five: 0.5, seven: 0.75 });
  await store.close();
  assert.deepEqual(JSON.parse(readFileSync(store.file, "utf8")).settings.guard, { enabled: false, five: 0.4 });
});

test("store: Atelier guard off stays local when another project uses the same thresholds", async () => {
  const atelier = await loadGuard(false, true);
  const other = await loadGuard(undefined);
  const read = () => ({ guard: { five: 0.65 } });
  atelier.useSharedSettings(read);
  other.useSharedSettings(read);
  assert.deepEqual([atelier.data.settings.guard.enabled, other.data.settings.guard.enabled], [false, true]);
  assert.deepEqual([atelier.data.settings.guard.five, other.data.settings.guard.five], [0.65, 0.65]);
});

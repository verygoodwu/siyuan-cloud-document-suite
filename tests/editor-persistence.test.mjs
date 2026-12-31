import assert from "node:assert/strict";
import test from "node:test";
import { MissingAssetError, SaveConflictError, SiyuanFileStore } from "../static/siyuan-file-store.js";

const bytes = text => new TextEncoder().encode(text);

function fixture(t, options = {}) {
  const storage = new Map();
  const state = { remote: bytes("remote"), backup: bytes("backup"), puts: 0, markers: 0 };
  function replace(name, value) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    });
  }
  replace("location", new URL("https://test.invalid/editor?block=test"));
  replace("localStorage", {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key)
  });
  replace("fetch", async (url, init) => {
    switch (new URL(url, location.origin).pathname) {
      case "/api/file/getFile":
      case "/assets/test.txt":
        return state.readError?.() ?? new Response(state.remote);
      case "/api/file/putFile":
        state.puts++;
        state.remote = new Uint8Array(await init.body.get("file").arrayBuffer());
        return Response.json({ code: 0 });
      case "/api/attr/setBlockAttrs":
        state.markers++;
        return Response.json({ code: 0 });
      default:
        throw Error("Unexpected URL: " + url);
    }
  });
  const makeStore = () => new SiyuanFileStore("/assets/test.txt", "draft", {
    ...options,
    backupStore: {
      read: async () => state.backup,
      write: async (_asset, value) => { state.backup = value; }
    }
  });
  return { state, store: makeStore(), makeStore };
}

test("getFile HTTP 202 errors cannot become text or replace the last good backup", async t => {
  const { state, store } = fixture(t, { rawApi: true });
  for (const code of [404, 403, 503, null]) {
    state.readError = () => code
      ? Response.json({ code }, { status: 202 })
      : new Response("invalid", { status: 202 });
    await assert.rejects(store.loadRemote(), error => code === 404
      ? error instanceof MissingAssetError && error.recoverable
      : !(error instanceof MissingAssetError) && error.message.includes(String(code ?? 202)));
    assert.deepEqual(state.backup, bytes("backup"));
    assert.equal(store.baseHash, null);
  }
  state.readError = undefined;
  state.remote = bytes('{"code":404}');
  assert.deepEqual(await store.loadRemote(), state.remote);
});

test("restore rechecks for a reappeared attachment and aborts on an ambiguous read", async t => {
  const { state, store } = fixture(t, { rawApi: true });
  state.readError = () => Response.json({ code: 404 }, { status: 202 });
  await assert.rejects(store.loadRemote(), MissingAssetError);
  state.readError = () => Response.json({ code: 503 }, { status: 202 });
  await assert.rejects(store.restoreBackup(), /503/);
  state.readError = undefined;
  await assert.rejects(store.restoreBackup(), SaveConflictError);
  assert.equal(state.puts, 0);
  assert.deepEqual(state.remote, bytes("remote"));
  assert.deepEqual(state.backup, bytes("backup"));
});

test("pending conflict protects even a freshly loaded base until explicit overwrite", async t => {
  const { state, store, makeStore } = fixture(t);
  await store.loadRemote();
  store.conflicted = true;
  store.cacheRecovery({ revision: "local" });
  await assert.rejects(store.save(bytes("local")), SaveConflictError);
  await assert.rejects(store.save(bytes("remote")), SaveConflictError);
  assert.equal(state.puts, 0);
  assert.equal(state.markers, 0);
  const reopened = makeStore();
  await reopened.loadRemote();
  assert.notEqual(reopened.readRecovery().baseHash, reopened.baseHash);
  assert.equal(reopened.readRecovery().payload.revision, "local");
  await store.save(bytes("local"), { force: true });
  assert.equal(store.conflicted, false);
  assert.equal(store.readRecovery(), null);
  assert.equal(state.puts, 1);
  assert.deepEqual(state.remote, bytes("local"));
});

test("a full draft edited while the lock check is pending survives on the new base", async t => {
  const { state, store } = fixture(t);
  await store.loadRemote();
  const lock = Promise.withResolvers();
  store.assertEditLease = () => lock.promise;
  store.cacheRecovery({ text: "A" });
  const writing = store.save(bytes("A"));
  store.cacheRecovery({ text: "B" });
  lock.resolve();
  await writing;
  assert.deepEqual(state.remote, bytes("A"));
  assert.equal(store.readRecovery().payload.text, "B");
  assert.equal(store.readRecovery().baseHash, store.baseHash);
  await store.save(bytes("B"));
  assert.equal(store.readRecovery(), null);
});

for (const mode of ["other tab", "incremental operations"]) {
  test("an in-flight write does not rebase a draft from " + mode, async t => {
    const { store, makeStore } = fixture(t, { incrementalRecovery: mode === "incremental operations" });
    const writer = mode === "other tab" ? makeStore() : store;
    await store.loadRemote();
    writer.baseHash = store.baseHash;
    const writing = store.save(bytes("A"));
    writer.cacheRecovery({ revision: "pending" });
    const draft = writer.readRecovery();
    await writing;
    assert.deepEqual(writer.readRecovery(), draft);
  });
}

test("unchanged bytes skip both the attachment upload and sync marker", async t => {
  const { state, store } = fixture(t);
  await store.loadRemote();
  await store.save(state.remote);
  assert.equal(state.markers, 0);
  await store.save(bytes("changed"));
  assert.equal(state.markers, 1);
  assert.equal((await store.save(bytes("changed"))).unchanged, true);
  assert.equal(state.markers, 1);
  assert.equal(state.puts, 1);
});

test("an outstanding optional marker retries once the host block is available", async t => {
  const { state, store } = fixture(t);
  await store.loadRemote();
  store.findHostBlockId = () => null;
  assert.equal((await store.save(bytes("changed"))).syncMarked, false);
  delete store.findHostBlockId;
  assert.equal((await store.save(bytes("changed"))).syncMarked, true);
  await store.save(bytes("changed"));
  assert.equal(state.markers, 1);
  assert.equal(state.puts, 1);
});

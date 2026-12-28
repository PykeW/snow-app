// node --test scripts/check-private-sync-disconnect.mjs
// Only the handler source is read. Each boot runs it in a fresh VM with no
// Electron, native storage, network, real timers or filesystem access.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import { Script } from "node:vm";
import ts from "typescript";

const source = new URL(
  "../src/main/ipc/handlers/privateSyncHandlers.ts",
  import.meta.url,
);
const handler = new Script(
  ts.transpileModule(readFileSync(source, "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText,
  { filename: source.pathname },
);
const file = "/memory/private-sync.bin";
const disabled = `${file}.disabled`;
const temp = `${file}.tmp`;
const original = {
  endpoint: "https://test.invalid",
  accountId: "old-account",
  deviceName: "fixture",
  deviceId: "private-device",
  token: "private-token",
  key: Buffer.alloc(32, 1).toString("base64"),
  bindings: { local: "private-identity" },
  mappings: [{ directoryId: "local:fixture", alias: "sample" }],
  automatic: true,
};
const replacement = { ...original, accountId: "new-account" };
class SyncError extends Error {}

// Store only opaque handles on the simulated disk; the safeStorage stub is
// the only place where the synthetic account can be decoded across boots.
function memoryDisk() {
  const files = new Map();
  const sealed = new Map();
  const blocked = new Set();
  const check = (op) => {
    if (blocked.has(op)) throw new Error("internal disk detail");
  };
  const fs = {
    existsSync: (path) => files.has(path),
    lstatSync(path) {
      check(`stat:${path}`);
      return files.has(path) ? {} : undefined;
    },
    readFileSync: (path) => files.get(path),
    writeFileSync(path, bytes, options) {
      check(`write:${path}`);
      if (options.flag === "wx" && files.has(path)) throw new Error("EEXIST");
      assert.equal(options.mode, 0o600);
      assert(sealed.has(bytes) || (path === disabled && !bytes.length));
      files.set(path, bytes);
    },
    renameSync(from, to) {
      check(`rename:${from}`);
      if (!files.has(from)) throw new Error("ENOENT");
      files.set(to, files.get(from));
      files.delete(from);
    },
    rmSync(path) {
      check(`remove:${path}`);
      files.delete(path);
    },
  };
  const safeStorage = {
    reads: 0,
    isEncryptionAvailable: () => true,
    encryptString(plain) {
      const handle = Buffer.from(`sealed-${sealed.size}`);
      sealed.set(handle, plain);
      return handle;
    },
    decryptString(bytes) {
      this.reads++;
      return sealed.get(bytes);
    },
  };
  return { files, blocked, fs, safeStorage };
}

function boot(disk = memoryDisk()) {
  const ipc = new Map();
  const timers = new Map();
  const sender = { mainFrame: {} };
  const event = { sender, senderFrame: sender.mainFrame };
  const app = Object.assign(new EventEmitter(), { getPath: () => "/memory" });
  const native = { getAppLockState: async () => ({ locked: false }) };
  const client = {
    SyncError,
    publicError: (err) => (err instanceof SyncError ? err.message : "同步失败"),
    authorize: async (settings) => settings,
    synchronize: assert.fail,
  };
  const modules = {
    "node:fs": disk.fs,
    "node:path": posix,
    electron: {
      app,
      safeStorage: disk.safeStorage,
      ipcMain: { handle: (name, fn) => ipc.set(name, fn), on: () => {} },
    },
    "../../app/mainWindow": { getMainWindow: () => ({ webContents: sender }) },
    "../../app/detachedPanelWindow": {
      isDetachedPanelWebContents: () => false,
    },
    "../../app/appLock": { lockAppOnStartup: async () => {} },
    "../../privateSync/client": client,
    "../../utils/safeSend": { safeSend: assert.fail },
  };
  const exports = {};
  handler.runInNewContext({
    exports,
    Buffer,
    AbortController,
    process: { platform: "win32" },
    require(id) {
      assert(Object.hasOwn(modules, id), `Unexpected import: ${id}`);
      return modules[id];
    },
    setTimeout(fn, delay) {
      timers.set(fn, delay);
      return fn;
    },
    clearTimeout: (fn) => timers.delete(fn),
  });
  exports.registerPrivateSyncHandlers(native, () => false, new Set());
  const invoke = (name, data, caller = event) =>
    ipc.get(`private-sync:${name}`)(caller, data);
  return { disk, timers, event, app, native, client, invoke };
}

function pause(target, method) {
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  target[method] = (...args) => {
    started.resolve(args);
    return pending.promise;
  };
  return { started: started.promise, ...pending };
}

test("manual run aborts immediately; late completion cannot replace a new authorization or clear its controller", async () => {
  const { client, timers, disk, invoke } = boot();
  const saved = await invoke("save", original);
  for (const field of ["token", "key", "deviceId", "bindings"])
    assert(!(field in saved));
  assert.deepEqual([...timers.values()], [60000]);
  const sync = pause(client, "synchronize");
  const run = invoke("run");
  const [, , signal] = await sync.started;
  await assert.rejects(invoke("save", replacement), /同步正在进行/);
  const off = await invoke("disconnect");
  assert(signal.aborted);
  assert(!off.configured && !off.running && !off.error);
  assert.equal(timers.size, 0);
  assert.equal(disk.files.size, 0);

  const auth = pause(client, "authorize");
  const save = invoke("save", replacement);
  const [, previous] = await auth.started;
  assert.equal(previous, null);
  sync.resolve({ sent: 99, error: "stale result" });
  await run;
  const current = await invoke("status");
  assert(current.running && !current.error && !current.sent);
  assert.equal(current.lastRun, null);
  assert.equal(timers.size, 0);
  auth.resolve(replacement);
  assert.equal((await save).accountId, replacement.accountId);
});

for (const remove of [disabled, file, temp]) {
  test(`failed removal of ${remove} blocks restart until cleanup retry and fresh authorization`, async () => {
    const { disk, invoke, timers } = boot();
    await invoke("save", original);
    if (remove === file) disk.blocked.add(`rename:${file}`); // locked: empty marker fallback
    if (remove === temp) disk.files.set(temp, disk.files.get(file));
    disk.blocked.add(`remove:${remove}`);
    await assert.rejects(invoke("disconnect"), /授权文件移除失败/);
    assert(disk.files.has(disabled) && disk.files.has(remove));
    assert.equal(timers.size, 0);
    const failed = await invoke("status");
    assert(failed.cleanupPending && !failed.automatic && !failed.running);
    assert.match(failed.error, /重试断开/);

    const restart = boot(disk);
    assert.equal(disk.safeStorage.reads, 0);
    assert.equal(restart.timers.size, 0);
    assert((await restart.invoke("run")).cleanupPending);
    await assert.rejects(
      restart.invoke("save", replacement),
      /授权文件移除失败/,
    );
    disk.blocked.clear();
    const off = await restart.invoke("disconnect");
    assert(!off.configured && !off.cleanupPending && !off.error);
    assert.equal(disk.files.size, 0);
    restart.client.authorize = async (next, previous) => {
      assert.equal(previous, null);
      return next;
    };
    await restart.invoke("save", replacement);
    const fresh = boot(disk);
    assert.equal(
      (await fresh.invoke("status")).accountId,
      replacement.accountId,
    );
    assert.deepEqual([...fresh.timers.values()], [5000]);
  });
}

test("unwritable disk: abort auto sync, warn about restart and revocation, block runs and accept retry", async () => {
  const { client, invoke, timers, disk } = boot();
  await invoke("save", original);
  const sync = pause(client, "synchronize");
  const [tick] = timers.keys();
  tick();
  const [, , signal] = await sync.started;
  disk.blocked
    .add(`rename:${file}`)
    .add(`write:${disabled}`)
    .add(`remove:${file}`);
  await assert.rejects(invoke("disconnect"), /重启.*撤销设备/);
  assert(signal.aborted);
  sync.reject(new Error("late error"));
  const current = await invoke("status");
  assert(
    current.cleanupPending &&
      current.configured &&
      !current.automatic &&
      !current.running,
  );
  assert.match(current.error, /重启.*撤销设备/);
  assert.equal(timers.size, 0);
  assert(disk.files.has(file));
  assert((await invoke("run")).cleanupPending);
  await assert.rejects(invoke("save", replacement), /撤销设备/);
  disk.blocked.clear();
  await invoke("disconnect");
  assert.equal(disk.files.size, 0);
});

test("marker inspection errors fail closed before reading credentials", async () => {
  const { invoke, disk } = boot();
  await invoke("save", original);
  disk.blocked.add(`stat:${disabled}`);
  const restart = boot(disk);
  assert((await restart.invoke("status")).cleanupPending);
  assert.equal(disk.safeStorage.reads, 0);
  assert.equal(restart.timers.size, 0);
});

test("verification or atomic save failure preserves previous configuration and hides disk errors", async () => {
  const { client, invoke, disk } = boot();
  await invoke("save", original);
  const before = disk.files.get(file);
  const verify = client.authorize;
  client.authorize = async () => {
    throw new SyncError("同步映射冲突");
  };
  await assert.rejects(invoke("save", replacement), /同步映射冲突/);
  client.authorize = verify;
  disk.blocked.add(`rename:${temp}`);
  await assert.rejects(invoke("save", replacement), { message: "同步失败" });
  assert.equal(disk.files.get(file), before);
  assert.equal((await invoke("status")).accountId, original.accountId);
  assert.equal(
    (await boot(disk).invoke("status")).accountId,
    original.accountId,
  );
});

test("disconnect invalidates a pending save even before authorization and after a later reauthorization", async () => {
  const { client, native, invoke, disk } = boot();
  const check = native.getAppLockState;
  const lock = pause(native, "getAppLockState");
  const queued = invoke("save", original);
  await lock.started;
  native.getAppLockState = check;
  await invoke("disconnect");
  lock.resolve({ locked: false });
  await assert.rejects(queued, /配置已变更/);
  assert.equal(disk.files.size, 0);

  const verify = client.authorize;
  const auth = pause(client, "authorize");
  const saving = invoke("save", original);
  const [, , , signal] = await auth.started;
  await invoke("disconnect");
  assert(signal.aborted);
  client.authorize = verify;
  await invoke("save", replacement);
  auth.resolve(original);
  await assert.rejects(saving);
  assert.equal(
    (await boot(disk).invoke("status")).accountId,
    replacement.accountId,
  );
});

test("only the unlocked main frame can disconnect", async () => {
  const { invoke, event, native, timers } = boot();
  await invoke("save", original);
  for (const caller of [
    { ...event, senderFrame: {} },
    { ...event, sender: {} },
  ]) {
    await assert.rejects(invoke("disconnect", null, caller), /主窗口/);
  }
  native.getAppLockState = async () => ({ locked: true });
  await assert.rejects(invoke("disconnect"), /解锁/);
  assert.equal(timers.size, 1);
});

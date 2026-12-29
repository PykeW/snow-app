import { app, ipcMain, safeStorage, type IpcMainInvokeEvent } from "electron";
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { getMainWindow } from "../app/mainWindow";
import {
  getDetachedConversationIds,
  subscribeDetachedConversationOwners,
} from "../app/detachedPanelWindow";
import { validate, type SyncConfig } from "./transport";
import type { synchronize } from "./engine";

type Stats = Awaited<ReturnType<typeof synchronize>>;
let config: SyncConfig | undefined;
let database = "";
let running = false;
let last = "";
let busy: string[] = [];
let epoch = new Int32Array(new SharedArrayBuffer(4));
const file = () => join(app.getPath("userData"), "snow-sync-v1.bin");
const secure = () =>
  safeStorage.isEncryptionAvailable() &&
  (process.platform !== "linux" ||
    !["basic_text", "unknown"].includes(
      safeStorage.getSelectedStorageBackend(),
    ));
const status = () => ({
  running,
  last,
  secure: secure(),
  configured: !!config,
  url: config?.url ?? "",
  automatic: config?.automatic ?? false,
  projects: config?.projects ?? [],
});

export function startSnowSync(path: string) {
  database = path;
  subscribeDetachedConversationOwners(() => Atomics.store(epoch, 0, 1));
  if (existsSync(file())) {
    try {
      if (!secure()) throw Error();
      config = validate(
        JSON.parse(safeStorage.decryptString(readFileSync(file()))),
      );
    } catch {
      last = "Cannot unlock stored settings";
    }
  }
  const auto = () => {
    if (config?.automatic && !running) void run();
  };
  setTimeout(auto, 15000).unref();
  setInterval(auto, 300000).unref();
}

async function run() {
  if (running || !config || !database) return status();
  running = true;
  epoch = new Int32Array(new SharedArrayBuffer(4));
  try {
    const stats = await new Promise<Stats>((resolve, reject) => {
      const worker = new Worker(
        join(import.meta.dirname, "snowSyncWorker.js"),
        {
          workerData: {
            config,
            path: database,
            epoch,
            busy: [...busy, ...getDetachedConversationIds()],
          },
        },
      );
      worker.once("message", ({ stats, error }) =>
        error ? reject(Error(error)) : resolve(stats),
      );
      worker.once("error", () => reject(Error("Sync worker unavailable")));
      worker.once("exit", () => reject(Error("Sync worker stopped")));
    });
    last = `${new Date().toLocaleString()} · ↑ ${stats.pushed} ↓ ${stats.pulled} · forks ${stats.branches} · skipped ${stats.skipped}`;
    if (stats.changed.length)
      getMainWindow()?.webContents.send("snow-sync:changed", stats.changed);
  } catch (e) {
    last = e instanceof Error ? e.message : "Sync failed";
  } finally {
    running = false;
  }
  return status();
}

export function registerSnowSync() {
  const assertMain = (e: IpcMainInvokeEvent) => {
    if (
      e.sender !== getMainWindow()?.webContents ||
      e.senderFrame !== e.sender.mainFrame
    )
      throw Error("Main window only");
  };
  ipcMain.handle("snow-sync:busy", (e, ids: string[]) => {
    assertMain(e);
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string"))
      throw Error("Invalid IDs");
    if (ids.some((id) => !busy.includes(id))) Atomics.store(epoch, 0, 1);
    busy = ids;
  });
  ipcMain.handle("snow-sync:status", (e) => {
    assertMain(e);
    return status();
  });
  ipcMain.handle("snow-sync:run", (e) => {
    assertMain(e);
    if (!database || !config)
      throw Error("Storage or sync configuration unavailable");
    return run();
  });
  ipcMain.handle("snow-sync:save", (e, value: SyncConfig | null) => {
    assertMain(e);
    if (running) throw Error("Sync in progress");
    if (!value) {
      rmSync(file(), { force: true });
      config = undefined;
    } else {
      // Never send saved credentials to a newly entered server.
      const existing = value.url === config?.url ? config : undefined;
      const next = validate({
        ...value,
        token: value.token || existing?.token || "",
        passphrase: value.passphrase || existing?.passphrase || "",
      });
      if (secure()) {
        writeFileSync(
          file() + ".tmp",
          safeStorage.encryptString(JSON.stringify(next)),
          { mode: 0o600 },
        );
        renameSync(file() + ".tmp", file());
      } else if (existsSync(file()))
        throw Error("Unlock or remove existing settings first");
      config = next;
    }
    last = "";
    return status();
  });
}

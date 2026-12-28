import {
  app,
  BrowserWindow,
  ipcMain,
  safeStorage,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import {
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getMainWindow } from "../../app/mainWindow";
import { isDetachedPanelWebContents } from "../../app/detachedPanelWindow";
import { lockAppOnStartup } from "../../app/appLock";
import type { NativeBridge } from "../../native/types";
import {
  authorize,
  publicError,
  synchronize,
  SyncError,
  type SyncAccount,
  type SyncHost,
} from "../../privateSync/client";
import type { SyncSettings, SyncStatus } from "../../../shared/privateSync";
import { safeSend } from "../../utils/safeSend";

const requireSecureStorage = (): void => {
  if (
    !safeStorage.isEncryptionAvailable() ||
    (process.platform === "linux" &&
      safeStorage.getSelectedStorageBackend() === "basic_text")
  ) {
    throw new SyncError("系统安全存储不可用，不能保存设备授权。");
  }
};

const empty = (): SyncStatus => ({
  configured: false,
  endpoint: "",
  accountId: "",
  deviceName: "",
  automatic: false,
  mappings: [],
  running: false,
  lastRun: null,
  error: "",
  sent: 0,
  received: 0,
  conflicts: 0,
  pending: 0,
});

export function registerPrivateSyncHandlers(
  native: NativeBridge,
  hasRequest: (id: string) => boolean,
  applying: Set<string>,
): void {
  const file = join(app.getPath("userData"), "private-sync.bin");
  const temp = `${file}.tmp`;
  const disabled = `${file}.disabled`;
  // Unlike existsSync, distinguish a missing marker from a permissions error.
  const isDisabled = () => !!lstatSync(disabled, { throwIfNoEntry: false });
  const cleanupFailure = (persisted: boolean): SyncStatus => ({
    ...empty(),
    cleanupPending: true,
    error: persisted
      ? "已停用同步，但本机授权文件移除失败，请检查权限后重试断开。"
      : "无法持久停用同步，重启后可能恢复。请在服务端撤销设备并重试断开。",
  });
  let account: SyncAccount | null = null;
  let report = empty();
  let generation = 0;
  let active: AbortController | null = null;
  let timer: NodeJS.Timeout | undefined;
  const renderers = new Map<WebContents, Set<string>>();
  const trusted = (sender: WebContents) =>
    sender === getMainWindow()?.webContents ||
    isDetachedPanelWebContents(sender);
  const check = async (event?: IpcMainInvokeEvent) => {
    if (
      event &&
      (event.sender !== getMainWindow()?.webContents ||
        event.senderFrame !== event.sender.mainFrame)
    )
      throw new SyncError("仅限 Snow 主窗口管理同步。");
    await lockAppOnStartup();
    if ((await native.getAppLockState()).locked)
      throw new SyncError("请先解锁 Snow。");
  };
  // Whitelist fields instead of spreading account. In particular, never return
  // a token, encryption key, server response or a raw database error to the UI.
  const status = (): SyncStatus => ({
    ...report,
    configured: !!account,
    running: !!active,
    endpoint: account?.endpoint ?? "",
    accountId: account?.accountId ?? "",
    deviceName: account?.deviceName ?? "",
    automatic: !report.cleanupPending && !!account?.automatic,
    mappings: account?.mappings ?? [],
  });
  const host: SyncHost = {
    native,
    applying,
    busy: (id) =>
      hasRequest(id) || [...renderers.values()].some((ids) => ids.has(id)),
    changed: (change) => {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed() && trusted(win.webContents))
          safeSend(win.webContents, "private-sync:change", change);
      }
    },
  };
  ipcMain.on("private-sync:busy", (event, ids: unknown) => {
    const sender = event.sender;
    if (
      !trusted(sender) ||
      event.senderFrame !== sender.mainFrame ||
      !Array.isArray(ids) ||
      !ids.every((id) => typeof id === "string")
    )
      return;
    if (!renderers.has(sender)) {
      sender.once("destroyed", () => renderers.delete(sender));
      sender.on("render-process-gone", () => renderers.get(sender)?.clear());
      sender.on("did-start-loading", () => renderers.get(sender)?.clear());
    }
    renderers.set(sender, new Set(ids));
  });

  const schedule = (delay = 60000) => {
    clearTimeout(timer);
    if (account?.automatic && !report.cleanupPending)
      timer = setTimeout(() => void run(), delay);
  };
  const finish = (controller: AbortController) => {
    // A cancelled request may settle after a new authorization has started.
    if (active !== controller) return;
    active = null;
    schedule();
  };
  const run = async (): Promise<SyncStatus> => {
    if (!account || active || report.cleanupPending) return status();
    const controller = new AbortController();
    active = controller;
    try {
      await check();
      if (!controller.signal.aborted) {
        const result = await synchronize(account, host, controller.signal);
        if (!controller.signal.aborted)
          report = { ...empty(), ...result, lastRun: Date.now() };
      }
    } catch (err) {
      if (!controller.signal.aborted)
        report = { ...empty(), lastRun: Date.now(), error: publicError(err) };
    } finally {
      finish(controller);
    }
    return status();
  };
  ipcMain.handle("private-sync:status", async (event) => {
    await check(event);
    return status();
  });
  ipcMain.handle("private-sync:save", async (event, settings: SyncSettings) => {
    const started = generation;
    const previous = account;
    await check(event);
    if (started !== generation || previous !== account)
      throw new SyncError("同步配置已变更，请刷新后重试。");
    if (report.cleanupPending) throw new SyncError(report.error);
    if (active) throw new SyncError("同步正在进行，请稍后再保存。");
    requireSecureStorage();
    const controller = new AbortController();
    active = controller;
    try {
      const verified = await authorize(
        settings,
        account,
        native,
        controller.signal,
      );
      await check(event);
      controller.signal.throwIfAborted();
      writeFileSync(temp, safeStorage.encryptString(JSON.stringify(verified)), {
        mode: 0o600,
      });
      renameSync(temp, file);
      account = verified;
      report = empty();
    } catch (err) {
      throw new Error(publicError(err));
    } finally {
      finish(controller);
    }
    return status();
  });
  ipcMain.handle("private-sync:run", async (event) => {
    const started = generation;
    await check(event);
    return started === generation ? run() : status();
  });
  const stop = () => {
    // Invalidate even IPC requests still waiting for the initial lock check.
    generation++;
    clearTimeout(timer);
    active?.abort();
    active = null;
  };
  ipcMain.handle("private-sync:disconnect", async (event) => {
    const started = generation;
    await check(event);
    if (started !== generation) return status();
    stop();
    let persisted = false;
    try {
      // Move the encrypted account out of the load path atomically. If the
      // file is locked, a separate empty marker also blocks startup recovery.
      if (!isDisabled()) {
        try {
          renameSync(file, disabled);
        } catch {
          writeFileSync(disabled, "", { flag: "wx", mode: 0o600, flush: true });
        }
      }
      persisted = true;
      account = null;
      rmSync(file, { force: true });
      rmSync(temp, { force: true });
      // Always remove the marker last, including on retry after a restart.
      rmSync(disabled, { force: true });
      report = empty();
    } catch {
      report = cleanupFailure(persisted);
      throw new SyncError(report.error);
    }
    return status();
  });
  app.once("before-quit", stop);
  // An unconfigured installation never starts a timer, touches the history
  // store, or contacts the network. A damaged key file fails closed.
  try {
    if (isDisabled()) {
      report = cleanupFailure(true);
      return;
    }
  } catch {
    report = cleanupFailure(false);
    return;
  }
  if (existsSync(file)) {
    try {
      requireSecureStorage();
      const saved: SyncAccount = JSON.parse(
        safeStorage.decryptString(readFileSync(file)),
      );
      if (
        !saved.accountId ||
        !saved.deviceId ||
        !saved.token ||
        !saved.key ||
        Buffer.from(saved.key, "base64").length !== 32 ||
        !Array.isArray(saved.mappings) ||
        typeof saved.automatic !== "boolean"
      )
        throw new Error();
      account = saved;
      schedule(5000);
    } catch {
      report.error = "无法解密本机设备授权，请重新配置同步。";
    }
  }
}

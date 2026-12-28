// 更新入口：按平台分发。
//   - macOS：无签名更新流程（macUpdater）—— 应用无证书，不走签名更新方案
//   - Windows / Linux：保留 electron-updater 方案（electronUpdater）
//
// 两套实现共用 updateStatus.ts 的状态存储与 "updater:status-changed" 推送通道，
// 渲染层 UI（侧边栏更新入口）无需感知差异。

import { app, ipcMain, type BrowserWindow } from "electron";
import { isSnowSyncBuild } from "../app/constants";
import { getUpdateStatus } from "./updateStatus";
import { initElectronUpdater } from "./electronUpdater";
import { initMacUpdater } from "./macUpdater";

export type { UpdateStatus } from "./updateStatus";

let appVersionIpcRegistered = false;

export const initAutoUpdater = (mainWindow: BrowserWindow): void => {
  // app:get-version 对所有平台生效，与更新方案无关
  if (!appVersionIpcRegistered) {
    appVersionIpcRegistered = true;
    ipcMain.handle("app:get-version", () => app.getVersion());
    if (isSnowSyncBuild) {
      // 测试包只允许手动更换，不能从上游稳定渠道下载或安装更新。
      const manualUpdate = () => ({
        ...getUpdateStatus(),
        error: "Snow Sync Beta: https://github.com/PykeW/snow-app/releases",
      });
      ipcMain.handle("updater:get-status", () => getUpdateStatus());
      ipcMain.handle("updater:check-for-updates", manualUpdate);
      ipcMain.handle("updater:download-update", manualUpdate);
      ipcMain.handle("updater:install-update", manualUpdate);
    }
  }
  if (isSnowSyncBuild) return;

  if (process.platform === "darwin") {
    initMacUpdater(mainWindow);
    return;
  }

  initElectronUpdater(mainWindow);
};

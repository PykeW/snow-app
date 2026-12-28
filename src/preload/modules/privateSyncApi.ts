import { ipcRenderer, type IpcRendererEvent } from "electron";
import type {
  SyncChange,
  SyncSettings,
  SyncStatus,
} from "../../shared/privateSync";

export const privateSyncApi = {
  getPrivateSyncStatus: (): Promise<SyncStatus> =>
    ipcRenderer.invoke("private-sync:status"),
  savePrivateSync: (settings: SyncSettings): Promise<SyncStatus> =>
    ipcRenderer.invoke("private-sync:save", settings),
  runPrivateSync: (): Promise<SyncStatus> =>
    ipcRenderer.invoke("private-sync:run"),
  disconnectPrivateSync: (): Promise<SyncStatus> =>
    ipcRenderer.invoke("private-sync:disconnect"),
  onPrivateSyncChange: (
    listener: (value: SyncChange) => void,
  ): (() => void) => {
    const handler = (_event: IpcRendererEvent, value: SyncChange): void => {
      listener(value);
    };
    ipcRenderer.on("private-sync:change", handler);
    return () => {
      ipcRenderer.removeListener("private-sync:change", handler);
    };
  },
  reportPrivateSyncBusy: (conversationIds: string[]): void => {
    ipcRenderer.send("private-sync:busy", conversationIds);
  },
};

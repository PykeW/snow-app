export type SyncMapping = {
  directoryId: string;
  alias: string;
};

export type SyncSettings = {
  endpoint: string;
  token?: string;
  passphrase?: string;
  automatic: boolean;
  mappings: SyncMapping[];
};

/** 仅返回可展示的状态，设备令牌与加密口令只用于提交。 */
export type SyncStatus = {
  configured: boolean;
  endpoint: string;
  accountId: string;
  deviceName: string;
  automatic: boolean;
  mappings: SyncMapping[];
  running: boolean;
  /** 断开未完成：禁止同步和保存，允许重试清理本机授权。 */
  cleanupPending?: boolean;
  lastRun: number | null;
  error: string;
  sent: number;
  received: number;
  conflicts: number;
  pending: number;
};

export type SyncChange = {
  directoryId: string;
  conversationIds: string[];
};

import { AlertTriangle, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useReducer, useRef, useState } from "react";
import type { WorkspaceDirectoryRecord } from "../../../preload";
import type { SyncSettings, SyncStatus } from "../../../shared/privateSync";
import { useI18n, type Locale } from "../../i18n";
import { ConfirmDialog } from "../common/ConfirmDialog";

const messages = {
  "zh-CN": {
    summary: "跨设备同步项目会话，不是整库备份",
    off: "未配置",
    manual: "手动同步",
    automatic: "每 60 秒自动同步",
    running: "正在同步…",
    account: "账号",
    device: "本机",
    lastRun: "上次运行",
    lastTotals: "上次运行统计",
    never: "尚未同步",
    sent: "已发送",
    received: "已接收",
    conflicts: "冲突",
    pending: "待处理",
    endpoint: "私有服务地址",
    instance:
      "一个私有服务实例就是一个账号。所有设备连接同一地址，使用服务端为各自设备单独签发的令牌。",
    token: "本机设备令牌",
    passphrase: "独立加密口令（至少 12 个字符）",
    protect:
      "所有设备共用同一加密口令，不能用设备令牌代替。口令不会上传，请妥善保管，丢失后无法解密历史会话。",
    required: "首次配置或更换地址时，必须重新输入令牌和口令。",
    reuse: "服务地址未变，留空沿用已保存的值。",
    projects: "本地项目（不支持 SSH）",
    empty: "请先在项目列表中添加本地目录，再刷新。",
    alias: "云端别名",
    aliases:
      "同一项目在不同设备上须使用相同别名。本机目录与别名一对一，区分大小写，最长 64 个字符，不能含 / 或 \\。",
    privacy:
      "仅同步勾选项目中所有已有及未来的普通主会话、消息和工具历史，可能包含隐私或代码。请只连接可信服务。",
    excluded: "不同步工程文件、API 配置、附件实体、删除操作和归档。",
    save: "保存并验证",
    saved: "已保存并验证，可立即同步。",
    run: "立即同步",
    disconnect: "断开连接",
    disconnectInfo:
      "停止本机同步，不删除本地或服务端的会话。重新连接时需要再次输入令牌和口令。",
    invalidUrl:
      "请使用 HTTPS 或 http://127.0.0.1 地址，不要包含账号、密码、查询参数或片段。",
    invalidPhrase: "请使用与令牌不同的加密口令，长度为 12–1024 个字符。",
    select: "请勾选 1–100 个本地项目。",
    invalidAlias: "请为每个勾选项目填写有效且在本机唯一的云端别名。",
    loadFailed: "无法读取同步状态或项目列表，请刷新重试。",
    saveFailed: "保存验证失败，请核对服务地址、设备令牌和加密口令。",
    runFailed: "同步未完成，请检查项目关联、存储状态和客户端版本。",
    disconnectFailed: "未能断开连接，请刷新后重试。",
    unauthorized: "设备授权失败，请检查本机令牌是否有效。",
    decryption: "无法解密，请确认所有设备使用相同的加密口令。",
    network: "无法连接私有服务，请检查地址、网络和 HTTPS 证书。",
    storage: "系统安全存储不可用，请解锁或启用系统密钥环后重试。",
    disconnectPending: "断开未完成",
    retryDisconnect: "重试断开",
    cleanup: "同步已停用，但未能移除本机授权文件。请检查文件权限后重试断开。",
    revoke:
      "仅本次运行已暂停同步，重启后可能恢复。请立即在服务端撤销此设备，检查文件权限后重试断开。",
    mappingConflict:
      "同步映射冲突。请保留该项目原有的云端别名和账号，再重新保存。",
    projectChanged:
      "项目身份已变化，或旧配置缺少身份信息。请手动核对本机目录，确认无误后重新保存。",
    identity: "账号或设备已变更，请断开连接，核实服务后再重新授权。",
    reconfigure: "无法读取本机授权，请重新配置同步。",
    folder: "关联的本地目录不可用，请在项目库核对路径后刷新。",
    oversized: "会话变更超过同步大小限制，已保留本地数据。",
    stale: "会话版本不一致，本地会话已保留，请稍后重新同步。",
    inProgress: "同步正在进行，请稍后再试。",
    locked: "请在 Snow 主窗口解锁后重试。",
  },
  "zh-TW": {
    summary: "跨裝置同步專案對話，不是整庫備份",
    off: "未設定",
    manual: "手動同步",
    automatic: "每 60 秒自動同步",
    running: "正在同步…",
    account: "帳號",
    device: "本機",
    lastRun: "上次執行",
    lastTotals: "上次執行統計",
    never: "尚未同步",
    sent: "已傳送",
    received: "已接收",
    conflicts: "衝突",
    pending: "待處理",
    endpoint: "私有服務位址",
    instance:
      "一個私有服務執行個體就是一個帳號。所有裝置連線至同一位址，使用伺服器為各自裝置單獨核發的權杖。",
    token: "本機裝置權杖",
    passphrase: "獨立加密密語（至少 12 個字元）",
    protect:
      "所有裝置共用同一加密密語，不能以裝置權杖代替。密語不會上傳，請妥善保管，遺失後無法解密歷史對話。",
    required: "首次設定或更換位址時，必須重新輸入權杖和密語。",
    reuse: "服務位址未變，留空沿用已儲存的值。",
    projects: "本機專案（不支援 SSH）",
    empty: "請先在專案清單中新增本機目錄，再重新整理。",
    alias: "雲端別名",
    aliases:
      "同一專案在不同裝置上須使用相同別名。本機目錄與別名一對一，區分大小寫，最長 64 個字元，不能含 / 或 \\。",
    privacy:
      "僅同步勾選專案中所有既有及未來的一般主對話、訊息和工具歷程，可能包含隱私或程式碼。請只連線至可信任的服務。",
    excluded: "不同步專案檔案、API 設定、附件實體、刪除操作和封存。",
    save: "儲存並驗證",
    saved: "已儲存並驗證，可立即同步。",
    run: "立即同步",
    disconnect: "中斷連線",
    disconnectInfo:
      "停止本機同步，不刪除本機或伺服器上的對話。重新連線時需要再次輸入權杖和密語。",
    invalidUrl:
      "請使用 HTTPS 或 http://127.0.0.1 位址，不要包含帳號、密碼、查詢參數或片段。",
    invalidPhrase: "請使用與權杖不同的加密密語，長度為 12–1024 個字元。",
    select: "請勾選 1–100 個本機專案。",
    invalidAlias: "請為每個勾選專案填寫有效且在本機唯一的雲端別名。",
    loadFailed: "無法讀取同步狀態或專案清單，請重新整理後再試。",
    saveFailed: "儲存驗證失敗，請核對服務位址、裝置權杖和加密密語。",
    runFailed: "同步未完成，請檢查專案關聯、儲存狀態和用戶端版本。",
    disconnectFailed: "未能中斷連線，請重新整理後再試。",
    unauthorized: "裝置授權失敗，請檢查本機權杖是否有效。",
    decryption: "無法解密，請確認所有裝置使用相同的加密密語。",
    network: "無法連線至私有服務，請檢查位址、網路和 HTTPS 憑證。",
    storage: "系統安全儲存空間無法使用，請解鎖或啟用系統鑰匙圈後再試。",
    disconnectPending: "中斷連線未完成",
    retryDisconnect: "重試中斷連線",
    cleanup:
      "同步已停用，但無法移除本機授權檔案。請檢查檔案權限後重試中斷連線。",
    revoke:
      "僅本次執行已暫停同步，重新啟動後可能恢復。請立即在伺服器上撤銷此裝置，檢查檔案權限後重試中斷連線。",
    mappingConflict:
      "同步對應衝突。請保留此專案原有的雲端別名和帳號，再重新儲存。",
    projectChanged:
      "專案身分已變更，或舊設定缺少身分資訊。請手動核對本機目錄，確認無誤後重新儲存。",
    identity: "帳號或裝置已變更，請中斷連線，確認服務後再重新授權。",
    reconfigure: "無法讀取本機授權，請重新設定同步。",
    folder: "無法使用關聯的本機目錄，請在專案庫核對路徑後重新整理。",
    oversized: "對話變更超過同步大小限制，已保留本機資料。",
    stale: "對話版本不一致，已保留本機對話，請稍後重新同步。",
    inProgress: "正在同步，請稍後再試。",
    locked: "請在 Snow 主視窗解鎖後再試。",
  },
  en: {
    summary:
      "Sync project conversations across devices, not a full database backup",
    off: "Not configured",
    manual: "Manual sync",
    automatic: "Sync automatically every 60 seconds",
    running: "Syncing…",
    account: "Account",
    device: "This device",
    lastRun: "Last run",
    lastTotals: "Last run totals",
    never: "Never",
    sent: "Sent",
    received: "Received",
    conflicts: "Conflicts",
    pending: "Pending",
    endpoint: "Private server URL",
    instance:
      "One private server instance is one account. Connect all devices to the same URL. The server issues a separate token for each device.",
    token: "Token for this device",
    passphrase: "Separate encryption passphrase (12+ characters)",
    protect:
      "Use the same passphrase on all devices, not a device token. It is never uploaded. Keep it safe — without it, encrypted history cannot be read.",
    required:
      "Enter both the token and passphrase on first setup or when changing the URL.",
    reuse: "Same server: leave either field blank to keep its saved value.",
    projects: "Local projects (no SSH)",
    empty: "Add a local folder to your project list, then refresh.",
    alias: "Cloud alias",
    aliases:
      "Use the same alias for a project across devices. Aliases are unique per device, case-sensitive, up to 64 characters, with no / or \\.",
    privacy:
      "Only checked projects sync. All existing and future regular main conversations, messages and tool history may include private data or code. Only use a trusted server.",
    excluded:
      "Project files, API settings, attachment files, deletions and archives are not synced.",
    save: "Save and verify",
    saved: "Saved and verified. You can sync now.",
    run: "Sync now",
    disconnect: "Disconnect",
    disconnectInfo:
      "Stop syncing this device without deleting local or server conversations. You will need the token and passphrase to reconnect.",
    invalidUrl:
      "Use HTTPS or http://127.0.0.1 without a username, password, query or fragment.",
    invalidPhrase:
      "Use 12–1024 characters and a passphrase different from the device token.",
    select: "Select 1–100 local projects.",
    invalidAlias:
      "Give each selected project a valid alias unique to this device.",
    loadFailed:
      "Could not read sync status or projects. Refresh and try again.",
    saveFailed:
      "Verification failed. Check the URL, device token and passphrase.",
    runFailed:
      "Sync incomplete. Check project mappings, storage and the app version.",
    disconnectFailed: "Could not disconnect. Refresh and try again.",
    unauthorized: "Device authorization failed. Check this device’s token.",
    decryption:
      "Could not decrypt. Check that all devices use the same passphrase.",
    network:
      "Could not reach the server. Check the URL, network and HTTPS certificate.",
    storage:
      "Secure storage is unavailable. Unlock or enable your system keyring and retry.",
    disconnectPending: "Disconnect incomplete",
    retryDisconnect: "Retry disconnect",
    cleanup:
      "Sync is disabled, but the local authorization file could not be removed. Check file permissions and retry disconnecting.",
    revoke:
      "Sync is paused only for this session and may resume on restart. Revoke this device on the server now, then check file permissions and retry disconnecting.",
    mappingConflict:
      "Sync mapping conflict. Keep the project's original cloud alias and account, then save again.",
    projectChanged:
      "The project identity changed or is missing from older settings. Check the local folder manually, then save again to confirm it.",
    identity:
      "The account or device has changed. Disconnect and verify the server before reconnecting.",
    reconfigure: "Could not read local authorization. Set up sync again.",
    folder:
      "A mapped folder is unavailable. Check its path in the project library and refresh.",
    oversized:
      "A conversation change exceeds the sync size limit. Local data was kept.",
    stale:
      "Conversation versions differ. Local history was kept. Sync again later.",
    inProgress: "Sync is running. Try again shortly.",
    locked: "Unlock Snow in the main window and try again.",
  },
};

type Message = keyof (typeof messages)[Locale];
type Action = "save" | "run" | "disconnect";
type Draft = {
  endpoint: string;
  automatic: boolean;
  aliases: Map<string, string>;
};

function validEndpoint(value: string): boolean {
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s\\?#]/.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      (url.protocol === "https:" ||
        /^http:\/\/127\.0\.0\.1(:\d+)?(\/|$)/i.test(value))
    );
  } catch {
    return false;
  }
}

// IPC 异常可能带内部通道、请求或凭据信息，只展示本地化的安全提示。
function failure(error: unknown, action: Action | "load"): Message {
  const detail = error instanceof Error ? error.message : String(error);
  if (/主窗口|解锁 Snow/.test(detail)) return "locked";
  if (detail.includes("安全存储")) return "storage";
  if (detail.includes("无法持久停用同步")) return "revoke";
  if (detail.includes("授权文件移除失败")) return "cleanup";
  if (detail.includes("同步映射冲突")) return "mappingConflict";
  if (detail.includes("项目身份已变化")) return "projectChanged";
  if (detail.includes("无法解密本机设备授权")) return "reconfigure";
  if (detail.includes("服务账号")) return "identity";
  if (detail.includes("同步正在进行")) return "inProgress";
  if (detail.includes("本地目录不可用")) return "folder";
  if (detail.includes("会话变更过大")) return "oversized";
  if (/版本与本机不符|已先更新/.test(detail)) return "stale";
  if (/401|unauthori[sz]ed|token|令牌|權杖/i.test(detail))
    return "unauthorized";
  if (/403|decrypt|passphrase|解密|口令|密語/i.test(detail))
    return "decryption";
  if (
    /fetch failed|network|ECONN|ENOTFOUND|timeout|certificate|网络|超时|证书|响应异常/i.test(
      detail,
    )
  )
    return "network";
  return `${action}Failed`;
}

export function PrivateSyncSection(): React.JSX.Element {
  const { locale, t } = useI18n();
  const text = messages[locale];
  const [expanded, setExpanded] = useState(false);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [directories, setDirectories] = useState<
    WorkspaceDirectoryRecord[] | null
  >(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [notice, setNotice] = useState<Message | null>(null);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [loadError, setLoadError] = useState<Message | null>(null);
  const loadFailed = loadError !== null;
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);
  const tokenInput = useRef<HTMLInputElement>(null);
  const phraseInput = useRef<HTMLInputElement>(null);
  const operation = useRef(0);

  // 轮询只读状态，自动同步由主进程调度。取消旧请求，避免迟到的响应覆盖操作结果。
  useEffect(() => {
    if (action) return;
    const id = operation.current;
    let cancelled = false;
    let timer: number | undefined;
    const read = async (includeDirectories: boolean): Promise<void> => {
      try {
        const [next, items] = await Promise.all([
          window.snow.getPrivateSyncStatus(),
          includeDirectories ? window.snow.listWorkspaceDirectories() : null,
        ]);
        if (cancelled || id !== operation.current) return;
        setStatus(next);
        if (items) {
          setDirectories(items.filter((item) => item.kind === "local"));
        }
        setLoadError(null);
        if (next.running || (expanded && next.configured && next.automatic)) {
          timer = window.setTimeout(
            () => void read(false),
            next.running ? 1500 : 5000,
          );
        }
      } catch (reason) {
        if (!cancelled && id === operation.current)
          setLoadError(failure(reason, "load"));
      }
    };
    void read(expanded);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [expanded, revision, action]);

  // 只有开始编辑才建立非敏感草稿。密码仅留在非受控输入框，绝不从状态回填。
  const form = draft ?? {
    endpoint: status?.endpoint ?? "",
    automatic: status?.configured ? status.automatic : false,
    aliases: new Map(
      status?.configured
        ? status.mappings.map(({ directoryId, alias }) => [directoryId, alias])
        : [],
    ),
  };
  const endpoint = form.endpoint.trim();
  const required = !status?.configured || endpoint !== status.endpoint;
  const mappings = (directories ?? []).flatMap(({ directoryId }) => {
    const alias = form.aliases.get(directoryId)?.trim().normalize("NFC");
    return alias === undefined ? [] : [{ directoryId, alias }];
  });
  const disconnecting = action === "disconnect";
  const cleanupPending =
    status?.cleanupPending || notice === "cleanup" || notice === "revoke";
  const busy = !!action || !!status?.running || cleanupPending;
  const running = !cleanupPending && (action === "run" || status?.running);
  const mode = cleanupPending
    ? text.disconnectPending
    : !status?.configured
      ? text.off
      : status.automatic
        ? text.automatic
        : text.manual;
  const error =
    notice && notice !== "saved"
      ? notice
      : status?.error
        ? failure(status.error, "run")
        : null;

  const edit = (change: Partial<Draft> = {}): void => {
    setDraft({ ...form, ...change });
    setNotice(null);
  };
  const editAlias = (directoryId: string, value?: string): void => {
    const aliases = new Map(form.aliases);
    if (value === undefined) aliases.delete(directoryId);
    else aliases.set(directoryId, value);
    edit({ aliases });
  };
  const reset = (): void => {
    if (tokenInput.current) tokenInput.current.value = "";
    if (phraseInput.current) phraseInput.current.value = "";
    setDraft(null);
    setNotice(null);
  };

  const perform = async (
    kind: Action,
    invoke: () => Promise<SyncStatus>,
  ): Promise<void> => {
    if (kind === "disconnect" ? disconnecting : busy) return;
    // 断开可以抢占手动同步或验证。旧操作不得更新状态、错误或清除新操作。
    const id = ++operation.current;
    setAction(kind);
    setNotice(null);
    try {
      const next = await invoke();
      if (id !== operation.current) return;
      setStatus(next);
      if (kind === "save" && !next.configured) {
        setNotice(failure(next.error, kind));
        return;
      }
      if (kind !== "run") reset();
      if (kind === "save") setNotice("saved");
    } catch (reason) {
      if (id === operation.current) setNotice(failure(reason, kind));
    } finally {
      if (id === operation.current) setAction(null);
    }
  };

  const save = (): void => {
    if (!validEndpoint(endpoint)) return setNotice("invalidUrl");
    const token = tokenInput.current?.value.trim();
    const passphrase = phraseInput.current?.value;
    if (required && (!token || !passphrase)) return setNotice("required");
    if (
      passphrase &&
      ([...passphrase.trim()].length < 12 ||
        passphrase.length > 1024 ||
        passphrase === token)
    ) {
      return setNotice("invalidPhrase");
    }
    if (!mappings.length || mappings.length > 100) return setNotice("select");
    const aliases = mappings.map((mapping) => mapping.alias);
    if (
      aliases.some(
        (alias) => !alias || alias.length > 64 || /[\\/\p{Cc}]/u.test(alias),
      ) ||
      new Set(aliases).size !== aliases.length
    ) {
      return setNotice("invalidAlias");
    }
    const settings: SyncSettings = {
      endpoint,
      automatic: form.automatic,
      mappings,
    };
    if (token) settings.token = token;
    if (passphrase) settings.passphrase = passphrase;
    void perform("save", () => window.snow.savePrivateSync(settings));
  };

  return (
    <section className="storage-card" aria-label="Snow Sync">
      <div className="storage-card-row">
        <div className="storage-card-text">
          <span className="storage-card-title">Snow Sync</span>
          <span className="storage-card-desc" role="status">
            {text.summary} ·{" "}
            {loadError
              ? text[loadError]
              : running
                ? text.running
                : status
                  ? mode
                  : t("common.loading")}
          </span>
        </div>
        <button
          type="button"
          className="general-storage-action"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {t(expanded ? "settings.storageCollapse" : "settings.storageManage")}
        </button>
      </div>
      {expanded && (
        <div
          className="storage-card-detail"
          style={{ overflowWrap: "anywhere" }}
        >
          <div className="general-storage-row">
            <div className="general-storage-text">
              {status ? (
                <>
                  <span className="general-storage-label">
                    {text.device}: {status.deviceName || "—"} · {text.account}:{" "}
                    {status.accountId || "—"}
                  </span>
                  <span className="storage-card-desc">
                    {text.lastRun}:{" "}
                    {status.lastRun === null
                      ? text.never
                      : new Date(status.lastRun).toLocaleString(locale)}
                  </span>
                  {status.lastRun !== null && !status.error && (
                    <span className="storage-card-desc">
                      {text.lastTotals}: {text.sent} {status.sent} ·{" "}
                      {text.received} {status.received} · {text.conflicts}{" "}
                      {status.conflicts} · {text.pending} {status.pending}
                    </span>
                  )}
                </>
              ) : (
                <span className="storage-card-desc">
                  {loadFailed ? "—" : t("common.loading")}
                </span>
              )}
            </div>
            {(status?.configured ||
              running ||
              action === "save" ||
              cleanupPending) && (
              <button
                type="button"
                className="general-storage-action"
                disabled={disconnecting}
                onClick={() => setConfirmDisconnect(true)}
              >
                {cleanupPending ? text.retryDisconnect : text.disconnect}
              </button>
            )}
            <button
              type="button"
              className="general-storage-action"
              onClick={refresh}
              disabled={!!action}
            >
              <RefreshCw size={11} aria-hidden="true" />
              {t(loadFailed ? "common.retry" : "settings.storageRefresh")}
            </button>
          </div>
          {error && (
            <div role="alert" className="api-settings-form-error">
              {text[error]}
            </div>
          )}
          {status && directories && !cleanupPending && (
            <fieldset
              className="storage-embedded-section"
              disabled={!!action}
              style={{ minWidth: 0, border: 0, padding: 0, margin: 0 }}
            >
              <div className="api-settings-form-grid api-settings-form-grid-responsive">
                <label className="api-settings-field wide">
                  <span>{text.endpoint} · HTTPS / http://127.0.0.1</span>
                  <input
                    type="url"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="https://"
                    required
                    value={form.endpoint}
                    onChange={(event) => edit({ endpoint: event.target.value })}
                  />
                  <span className="api-settings-field-hint">
                    {text.instance}
                  </span>
                </label>
                <label className="api-settings-field">
                  <span>{text.token}</span>
                  <input
                    key={endpoint}
                    type="password"
                    autoComplete="new-password"
                    ref={tokenInput}
                    required={required}
                    onChange={() => edit()}
                  />
                </label>
                <label className="api-settings-field">
                  <span>{text.passphrase}</span>
                  <input
                    key={endpoint}
                    type="password"
                    autoComplete="new-password"
                    ref={phraseInput}
                    minLength={12}
                    required={required}
                    onChange={() => edit()}
                  />
                </label>
              </div>
              <div className="api-settings-field">
                <span className="api-settings-field-hint">
                  {required ? text.required : text.reuse}
                </span>
                <span className="api-settings-field-hint is-warning">
                  {text.protect}
                </span>
              </div>
              <div className="general-storage-text">
                <strong className="general-storage-label">
                  <AlertTriangle size={12} aria-hidden="true" /> {text.privacy}
                </strong>
                <span className="storage-card-desc">{text.excluded}</span>
                <span className="storage-card-desc">{text.aliases}</span>
              </div>
              <div className="backup-list-panel">
                <div className="backup-list-head">
                  <span className="backup-list-title">{text.projects}</span>
                  <span className="backup-list-count">
                    {mappings.length} / {directories.length}
                  </span>
                </div>
                <div style={{ maxHeight: 220, overflowY: "auto" }}>
                  {!directories.length && (
                    <div className="backup-list-empty">{text.empty}</div>
                  )}
                  {directories.map(({ directoryId, name, path }) => {
                    const alias = form.aliases.get(directoryId);
                    return (
                      <div className="backup-list-row" key={directoryId}>
                        <label className="general-storage-info" title={path}>
                          <span className="cleanup-category-check">
                            <input
                              type="checkbox"
                              checked={alias !== undefined}
                              onChange={(event) =>
                                editAlias(
                                  directoryId,
                                  event.target.checked ? "" : undefined,
                                )
                              }
                            />
                            <span
                              className="cleanup-category-box"
                              aria-hidden="true"
                            />
                          </span>
                          <span className="general-storage-text">
                            <span className="general-storage-label">
                              {name}
                            </span>
                            <span className="general-storage-path">{path}</span>
                          </span>
                        </label>
                        {alias !== undefined && (
                          <div
                            className="api-settings-field"
                            style={{ width: "43%" }}
                          >
                            <input
                              type="text"
                              required
                              value={alias}
                              maxLength={64}
                              spellCheck={false}
                              placeholder={text.alias}
                              aria-label={`${text.alias}: ${name}`}
                              onChange={(event) =>
                                editAlias(directoryId, event.target.value)
                              }
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
              <label className="toggle-switch cleanup-category-check">
                <input
                  type="checkbox"
                  style={{ display: "block" }}
                  checked={form.automatic}
                  onChange={(event) =>
                    edit({ automatic: event.target.checked })
                  }
                />
                <span className="toggle-slider" aria-hidden="true" />
                <span className="general-storage-label">{text.automatic}</span>
              </label>
              {!error && notice === "saved" && (
                <span className="general-storage-size" role="status">
                  {text.saved}
                </span>
              )}
              <div
                className="api-settings-form-actions"
                style={{ flexWrap: "wrap" }}
              >
                {draft && (
                  <button
                    type="button"
                    className="general-storage-action"
                    onClick={reset}
                  >
                    {t("common.cancel")}
                  </button>
                )}
                <button
                  type="button"
                  className="api-settings-form-btn primary"
                  onClick={save}
                  disabled={busy || loadFailed}
                >
                  {action === "save" && (
                    <LoaderCircle
                      size={12}
                      className="tool-call-icon-spinning"
                      aria-hidden="true"
                    />
                  )}
                  {text.save}
                </button>
                <button
                  type="button"
                  className="api-settings-form-btn secondary"
                  disabled={
                    busy ||
                    loadFailed ||
                    !status.configured ||
                    !!draft ||
                    !mappings.length
                  }
                  onClick={() =>
                    void perform("run", () => window.snow.runPrivateSync())
                  }
                >
                  {running && (
                    <LoaderCircle
                      size={12}
                      className="tool-call-icon-spinning"
                      aria-hidden="true"
                    />
                  )}
                  {running ? text.running : text.run}
                </button>
              </div>
            </fieldset>
          )}
        </div>
      )}
      {confirmDisconnect && (
        <ConfirmDialog
          open
          title={text.disconnect}
          message={text.disconnectInfo}
          confirmLabel={text.disconnect}
          cancelLabel={t("common.cancel")}
          confirmTone="primary"
          confirmDisabled={disconnecting}
          onCancel={() => setConfirmDisconnect(false)}
          onConfirm={() => {
            setConfirmDisconnect(false);
            void perform("disconnect", () =>
              window.snow.disconnectPrivateSync(),
            );
          }}
        />
      )}
    </section>
  );
}

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt,
} from "node:crypto";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import type { NativeBridge } from "../native/types";
import type {
  SyncChange,
  SyncMapping,
  SyncSettings,
  SyncStatus,
} from "../../shared/privateSync";

// One account per private server. Credentials and the derived key never cross
// the main -> renderer boundary or enter the application database.
type Identity = { accountId: string; deviceId: string; deviceName: string };
type Access = { endpoint: string; token: string };
export type SyncAccount = Access &
  Identity & {
    key: string;
    automatic: boolean;
    mappings: SyncMapping[];
    // Stored only in the encrypted account file. Old path-only grants fail closed.
    bindings: Record<string, { workspace: string; file: string }>;
  };
type Native = Pick<
  NativeBridge,
  "privateSyncStore" | "listWorkspaceDirectories"
>;
type Local = {
  id: string;
  version: number;
  conversationId: string;
  dirty: boolean;
  missing: boolean;
};
type Change = {
  version: number;
  delta: object | null;
  stamp?: object;
  forked?: boolean;
};
type Applied = {
  status: "applied" | "identical" | "forked" | "missing";
  conversationId: string;
};
type Totals = Pick<
  SyncStatus,
  "sent" | "received" | "pending" | "conflicts" | "error"
>;
export type SyncHost = {
  native: Native;
  busy: (id: string) => boolean;
  applying: Set<string>;
  changed: (change: SyncChange) => void;
};
const wireLimit = 16 * 1024 * 1024;
const plainLimit = 64 * 1024 * 1024;
const compress = promisify(gzip);
const expand = promisify(gunzip);
const streamId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const tooLarge =
  "单次会话变更过大（明文 64 MiB，压缩加密后请求 16 MiB），已保留在本地。";
const invalid = "同步数据或版本无效，已停止应用该变更。";
// Only explicitly authored messages may be returned to the renderer. Never
// echo server bodies, JSON parse errors, paths, headers or message text.
export class SyncError extends Error {}
class ConnectionError extends SyncError {}
class StaleVersion extends SyncError {}
export const publicError = (err: unknown): string =>
  err instanceof SyncError
    ? err.message
    : "同步失败，请检查项目关联、存储状态和客户端版本。";

function endpointOf(raw: string): string {
  const bad = new SyncError(
    "请填写 HTTPS 服务地址（仅本机调试允许 HTTP 回环地址）。",
  );
  if (typeof raw !== "string" || raw.length > 2048) throw bad;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw bad;
  }
  const loopback =
    url.protocol === "http:" &&
    ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (
    (!loopback && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    /[?#]/.test(url.href)
  )
    throw bad;
  return url.href.replace(/\/+$/, "");
}

function validateMappings(input: SyncMapping[]): SyncMapping[] {
  if (!Array.isArray(input) || !input.length || input.length > 100)
    throw new SyncError("请选择 1–100 个本地项目。");
  const aliases = new Set<string>();
  const folders = new Set<string>();
  return input.map((item) => {
    const alias =
      typeof item?.alias === "string" ? item.alias.trim().normalize("NFC") : "";
    const directoryId = item?.directoryId;
    if (
      !alias ||
      alias.length > 64 ||
      /[\\/\p{Cc}]/u.test(alias) ||
      typeof directoryId !== "string" ||
      !directoryId.startsWith("local:") ||
      aliases.has(alias) ||
      folders.has(directoryId)
    ) {
      throw new SyncError("请检查本地项目与同步别名是否有效且一一对应。");
    }
    aliases.add(alias);
    folders.add(directoryId);
    return { directoryId, alias };
  });
}

const projectChanged = "项目身份已变化，请核对目录后重新保存同步设置。";

async function fileIdentity(path: string) {
  const info = await stat(path, { bigint: true }).catch(() => null);
  if (!info?.isDirectory() || !info.ino) throw new SyncError(projectChanged);
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

async function ensureLocal(native: Native, directoryId: string) {
  const dir = (await native.listWorkspaceDirectories()).find(
    (d) => d.directoryId === directoryId,
  );
  if (
    !dir ||
    dir.kind !== "local" ||
    !["ok", "unknown", ""].includes(dir.pathState)
  ) {
    throw new SyncError(projectChanged);
  }
  return dir.path;
}

async function checkMapping(
  native: Native,
  directoryId: string,
  project: string,
) {
  const { binding, conflict } = JSON.parse(
    await native.privateSyncStore(
      JSON.stringify({ op: "check", project, directoryId }),
    ),
  );
  if (conflict)
    throw new SyncError("同步映射冲突，请保留原项目的账号和云端别名。");
  if (conflict !== false || typeof binding !== "string" || !binding)
    throw new SyncError(invalid);
  return binding;
}

async function request(
  account: Access,
  path: string,
  signal: AbortSignal,
  body?: string,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${account.token}`,
  };
  if ("key" in account && typeof account.key === "string") {
    headers["x-sync-key"] = createHmac(
      "sha256",
      Buffer.from(account.key, "base64"),
    )
      .update("private-sync:v1:check")
      .digest("hex");
  }
  if (body) {
    if (Buffer.byteLength(body) > wireLimit) throw new SyncError(tooLarge);
    headers["Content-Type"] = "application/json";
  }
  try {
    const response = await fetch(`${account.endpoint}/v1/${path}`, {
      headers,
      method: body ? "POST" : "GET",
      body,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.any([
        signal,
        AbortSignal.timeout(path === "me" ? 15000 : 90000),
      ]),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      switch (response.status) {
        case 401:
          throw new ConnectionError("设备未授权或已撤销，请重新签发令牌。");
        case 403:
          throw new ConnectionError("加密口令不匹配，请使用首次同步时的口令。");
        case 409:
          throw new StaleVersion("另一台设备已先更新，下一轮将重新拉取。");
        case 413:
          throw new SyncError(tooLarge);
        default:
          throw new ConnectionError(
            `同步服务响应异常（HTTP ${response.status}）。`,
          );
      }
    }
    // Enforce bounds on the actual stream, including chunked/decoded responses.
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > wireLimit + 1024) {
        await reader.cancel();
        throw new SyncError(tooLarge);
      }
      chunks.push(value);
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof parsed !== "object" || !parsed || Array.isArray(parsed))
      throw new SyncError(invalid);
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof SyncError) throw err;
    throw new ConnectionError(
      "无法连接同步服务，请检查地址、网络和 HTTPS 证书。",
    );
  }
}

async function identity(
  access: Access,
  signal: AbortSignal,
): Promise<Identity> {
  const { accountId, deviceId, deviceName } = await request(
    access,
    "me",
    signal,
  );
  if (
    typeof accountId !== "string" ||
    !/^[a-zA-Z0-9_-]{8,128}$/.test(accountId) ||
    typeof deviceId !== "string" ||
    !deviceId ||
    typeof deviceName !== "string" ||
    deviceName.length > 128
  )
    throw new SyncError(invalid);
  return { accountId, deviceId, deviceName };
}

function projectId(account: SyncAccount, alias: string): string {
  // Never use a device path in URLs. An alias has the same meaning only within one account.
  return createHash("sha256")
    .update(JSON.stringify(["private-sync:v1", account.accountId, alias]))
    .digest("hex");
}

export async function authorize(
  settings: SyncSettings,
  previous: SyncAccount | null,
  native: Native,
  signal: AbortSignal,
): Promise<SyncAccount> {
  const endpoint = endpointOf(settings?.endpoint);
  const old = previous?.endpoint === endpoint ? previous : null;
  const token = settings.token?.trim() || old?.token;
  const passphrase = settings.passphrase;
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw new SyncError("请填写此服务为本机签发的设备令牌。");
  if (
    (!passphrase && !old) ||
    (passphrase &&
      (typeof passphrase !== "string" ||
        passphrase.length > 1024 ||
        [...passphrase.trim()].length < 12 ||
        passphrase === token))
  )
    throw new SyncError("请使用至少 12 个字符的独立加密口令。");
  if (typeof settings.automatic !== "boolean")
    throw new SyncError("自动同步配置无效。");
  const mappings = validateMappings(settings.mappings);
  const bindings: SyncAccount["bindings"] = {};
  for (const { directoryId } of mappings) {
    const path = await ensureLocal(native, directoryId);
    bindings[directoryId] = { file: await fileIdentity(path), workspace: "" };
  }
  const me = await identity({ endpoint, token }, signal);
  if (old && old.accountId !== me.accountId)
    throw new SyncError("服务账号已更改，请先断开并核实服务器。");
  let key = old?.key;
  if (passphrase) {
    key = await new Promise<string>((resolve, reject) => {
      scrypt(
        passphrase,
        `private-sync:v1:${me.accountId}`,
        32,
        { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
        (err, derived) => {
          if (err) reject(err);
          else resolve(derived.toString("base64"));
        },
      );
    });
  }
  if (!key) throw new SyncError(invalid);
  const account = {
    endpoint,
    token,
    key,
    ...me,
    mappings,
    bindings,
    automatic: settings.automatic,
  };
  // Check the server and key BEFORE replacing the last working credentials.
  await readHeads(account, projectId(account, mappings[0].alias), signal);
  for (const { directoryId, alias } of mappings) {
    signal.throwIfAborted();
    const entry = bindings[directoryId];
    entry.workspace = await checkMapping(
      native,
      directoryId,
      projectId(account, alias),
    );
    const path = await ensureLocal(native, directoryId);
    if ((await fileIdentity(path)) !== entry.file)
      throw new SyncError(projectChanged);
  }
  return account;
}

async function readHeads(
  account: SyncAccount,
  project: string,
  signal: AbortSignal,
): Promise<Map<string, number>> {
  const { heads } = await request(account, `projects/${project}/heads`, signal);
  if (!Array.isArray(heads)) throw new SyncError(invalid);
  const result = new Map<string, number>();
  for (const head of heads) {
    if (
      typeof head?.id !== "string" ||
      !streamId.test(head.id) ||
      !Number.isSafeInteger(head.version) ||
      head.version < 1 ||
      result.has(head.id)
    )
      throw new SyncError(invalid);
    result.set(head.id, head.version);
  }
  return result;
}

// Version, project and stream are authenticated too: a valid encrypted change
// cannot be transplanted to another project, version or conversation.
async function seal(key: Buffer, aad: Buffer, delta: object): Promise<string> {
  const raw = Buffer.from(JSON.stringify(delta));
  if (raw.length > plainLimit) throw new SyncError(tooLarge);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(aad);
  const encrypted = cipher.update(await compress(raw));
  return Buffer.concat([
    nonce,
    encrypted,
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
}

async function openChange(
  key: Buffer,
  aad: Buffer,
  data: unknown,
): Promise<object> {
  try {
    if (typeof data !== "string" || data.length > wireLimit) throw new Error();
    const bytes = Buffer.from(data, "base64");
    if (bytes.length < 29 || bytes.toString("base64") !== data)
      throw new Error();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      bytes.subarray(0, 12),
    );
    decipher.setAAD(aad).setAuthTag(bytes.subarray(-16));
    const plain = Buffer.concat([
      decipher.update(bytes.subarray(12, -16)),
      decipher.final(),
    ]);
    const delta: unknown = JSON.parse(
      (await expand(plain, { maxOutputLength: plainLimit })).toString("utf8"),
    );
    if (!delta || typeof delta !== "object" || Array.isArray(delta))
      throw new Error();
    return delta;
  } catch {
    throw new SyncError("会话变更未通过解密或完整性校验，已拒绝写入。");
  }
}

async function syncProject(
  account: SyncAccount,
  mapping: SyncMapping,
  host: SyncHost,
  signal: AbortSignal,
  totals: Totals,
): Promise<() => Promise<void>> {
  const { directoryId, alias } = mapping;
  const grant = account.bindings?.[directoryId];
  if (!grant?.workspace || !grant.file) throw new SyncError(projectChanged);
  const folder = await ensureLocal(host.native, directoryId);
  const project = projectId(account, alias);
  signal.throwIfAborted();
  if (
    (await fileIdentity(folder)) !== grant.file ||
    (await checkMapping(host.native, directoryId, project)) !== grant.workspace
  )
    throw new SyncError(projectChanged);
  const key = Buffer.from(account.key, "base64");
  const heads = await readHeads(account, project, signal);
  const changed = new Set<string>();
  const store = async <T>(op: string, args: object = {}): Promise<T> => {
    signal.throwIfAborted();
    if ((await fileIdentity(folder)) !== grant.file)
      throw new SyncError(projectChanged);
    signal.throwIfAborted();
    const json = JSON.stringify({
      op,
      project,
      directoryId,
      binding: grant.workspace,
      ...args,
    });
    return JSON.parse(await host.native.privateSyncStore(json)) as T;
  };
  const list = async () => (await store<{ items: Local[] }>("list")).items;
  const path = (id: string) => `projects/${project}/changes/${id}`;
  const aad = (id: string, version: number) =>
    Buffer.from(`v1:${project}:${id}:${version}`);
  const blocked = new Set<string>();
  const defer = (id: string, error?: unknown) => {
    if (error instanceof ConnectionError || signal.aborted) throw error;
    if (error) totals.error ||= publicError(error);
    if (!blocked.has(id)) totals.pending++;
    blocked.add(id);
  };
  let locals = await list();
  const index = new Map(locals.map((item) => [item.id, item]));
  try {
    for (const [id, latest] of heads) {
      const local = index.get(id);
      if (local?.missing) continue;
      let previous = local?.version ?? 0;
      let conversationId = local?.conversationId;
      let replaying = false;
      try {
        while (previous < latest) {
          if (conversationId && host.busy(conversationId)) {
            defer(id);
            break;
          }
          const event = await request(
            account,
            `${path(id)}?after=${previous}`,
            signal,
          );
          const version = previous + 1;
          if (event.version !== version) throw new SyncError(invalid);
          const delta = await openChange(key, aad(id, version), event.data);
          // Never hold a local write gate while waiting on the network.
          if (conversationId && host.busy(conversationId)) {
            defer(id);
            break;
          }
          if (conversationId) host.applying.add(conversationId);
          let result: Applied;
          try {
            result = await store<Applied>("apply", { id, version, delta });
          } finally {
            if (conversationId) host.applying.delete(conversationId);
          }
          if (result.status === "missing") break;
          conversationId = result.conversationId;
          if (result.status === "forked") {
            if (replaying) throw new SyncError(invalid);
            // Rust reassigned local unsent history to a new stream. Rebuild
            // the original independently, keeping both sides of the conflict.
            totals.conflicts++;
            changed.add(conversationId);
            replaying = true;
            conversationId = undefined;
            previous = 0;
            continue;
          }
          if (result.status === "applied") {
            changed.add(conversationId);
            totals.received++;
          } else if (result.status !== "identical")
            throw new SyncError(invalid);
          previous = version;
        }
      } catch (err) {
        defer(id, err);
      }
    }
  } finally {
    if (changed.size)
      host.changed({ directoryId, conversationIds: [...changed] });
  }
  // A conflict may have created a new local branch, and an interrupted POST
  // may already have been acknowledged by applying the identical event.
  if (
    changed.size ||
    [...heads].some(([id, v]) => v !== index.get(id)?.version)
  )
    locals = await list();
  for (const item of locals) {
    const { id, conversationId, version: baseVersion } = item;
    if (item.missing || blocked.has(id)) continue;
    if (baseVersion !== (heads.get(id) ?? 0)) {
      defer(id, new SyncError("云端版本与本机不符，已保留本地会话。"));
      continue;
    }
    if (!item.dirty) continue;
    if (host.busy(conversationId)) {
      defer(id);
      continue;
    }
    try {
      const { version, delta, stamp, forked } = await store<Change>("export", {
        id,
      });
      if (!delta) {
        // A local-only edit can clear dirty without emitting an event. A fork
        // gets a new stream id. Count remaining dirty streams in the final scan.
        if (forked) {
          totals.conflicts++;
          host.changed({ directoryId, conversationIds: [conversationId] });
        }
        continue;
      }
      if (version !== baseVersion || !stamp || !streamId.test(id))
        throw new SyncError(invalid);
      const data = await seal(key, aad(id, version + 1), delta);
      // Compression can take long enough for a workspace move or merge.
      const proof = await store<{ valid: boolean }>("check");
      if (proof.valid !== true) throw new SyncError(projectChanged);
      if (host.busy(conversationId)) {
        defer(id);
        continue;
      }
      const result = await request(
        account,
        path(id),
        signal,
        JSON.stringify({ baseVersion, data }),
      );
      if (result.version !== version + 1) throw new SyncError(invalid);
      await store("ack", { id, version: result.version, stamp });
      totals.sent++;
    } catch (err) {
      defer(id, err);
    }
  }
  // Re-read after ALL projects: an ACK only covers its exported generation.
  // Include newly discovered conversations; never count a blocked stream twice.
  return async () => {
    for (const item of await list()) {
      if (!item.missing && item.dirty) defer(item.id);
    }
  };
}

export async function synchronize(
  account: SyncAccount,
  host: SyncHost,
  signal: AbortSignal,
): Promise<Totals> {
  const totals: Totals = {
    sent: 0,
    received: 0,
    pending: 0,
    conflicts: 0,
    error: "",
  };
  const mappings = validateMappings(account.mappings);
  if (
    mappings.some(
      ({ directoryId }) => !account.bindings?.[directoryId]?.workspace,
    )
  )
    return { ...totals, pending: mappings.length, error: projectChanged };
  const me = await identity(
    { endpoint: endpointOf(account.endpoint), token: account.token },
    signal,
  );
  if (me.accountId !== account.accountId || me.deviceId !== account.deviceId)
    throw new SyncError("服务账号或设备标识已改变，请重新授权。");
  const rechecks: (() => Promise<void>)[] = [];
  for (const mapping of mappings) {
    try {
      rechecks.push(await syncProject(account, mapping, host, signal, totals));
    } catch (err) {
      totals.error ||= publicError(err);
      totals.pending++;
      if (err instanceof ConnectionError || signal.aborted) break;
    }
  }
  for (const recheck of rechecks) {
    if (signal.aborted) break;
    try {
      await recheck();
    } catch (err) {
      totals.error ||= publicError(err);
      totals.pending++;
    }
  }
  return totals;
}

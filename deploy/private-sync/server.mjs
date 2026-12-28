import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Server, STATUS_CODES } from "node:http";
import { DatabaseSync } from "node:sqlite";

const MAX_BODY = 16 * 1024 * 1024;
const HEX = /^[0-9a-f]{64}$/;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROJECT = /^\/v1\/projects\/([^/?]+)\/(heads|changes\/([^/?]+))(\?.*)?$/;

function openDatabase(dbPath) {
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec(`
    CREATE TABLE IF NOT EXISTS account (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      accountId TEXT NOT NULL, syncKey TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS devices (
      deviceId TEXT PRIMARY KEY, deviceName TEXT NOT NULL,
      digest BLOB NOT NULL UNIQUE, revoked INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS changes (
      project TEXT NOT NULL, id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991),
      data TEXT NOT NULL, PRIMARY KEY (project, id, version)
    ) STRICT;
  `);
  db.prepare(
    "INSERT OR IGNORE INTO account (singleton, accountId) VALUES (1, ?)",
  ).run(randomUUID());
  return db;
}

function digest(token) {
  return createHash("sha256").update(token).digest();
}

function addDevice(db, name) {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 128 ||
    /[\x00-\x1f\x7f-\x9f]/.test(name)
  ) {
    throw new TypeError("设备名须为 1–128 个字符且不含控制字符");
  }
  const deviceId = randomUUID();
  const token = randomBytes(32).toString("base64url");
  db.prepare(
    "INSERT INTO devices (deviceId, deviceName, digest) VALUES (?, ?, ?)",
  ).run(deviceId, name.trim(), digest(token));
  return { deviceId, token };
}

function revokeDevice(db, deviceId) {
  return (
    db
      .prepare(
        "UPDATE devices SET revoked = 1 WHERE deviceId = ? AND revoked = 0",
      )
      .run(deviceId).changes === 1
  );
}

class HttpError extends Error {
  constructor(status) {
    super(STATUS_CODES[status]);
    this.status = status;
  }
}

async function readChange(req) {
  if (Number(req.headers["content-length"]) > MAX_BODY)
    throw new HttpError(413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413);
    chunks.push(chunk);
  }
  let body;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks, size),
    );
    body = JSON.parse(text);
  } catch {
    throw new HttpError(400);
  }
  if (!body || typeof body !== "object" || Object.keys(body).length !== 2)
    throw new HttpError(400);
  const { baseVersion, data } = body;
  if (
    !Number.isSafeInteger(baseVersion) ||
    baseVersion < 0 ||
    baseVersion >= Number.MAX_SAFE_INTEGER ||
    typeof data !== "string" ||
    !data.length ||
    data.length % 4 !== 0 ||
    Buffer.from(data, "base64").toString("base64") !== data
  ) {
    throw new HttpError(400);
  }
  return { baseVersion, data };
}

// CLI 与嵌入测试都只允许 TCP 回环端口，不接受外部地址或管道路径。
class LoopbackServer extends Server {
  listen(options, ...args) {
    const port = typeof options === "object" ? options.port : options;
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw new RangeError("端口无效");
    return super.listen(
      port,
      "127.0.0.1",
      args.find((arg) => typeof arg === "function"),
    );
  }
}

export function createSyncServer(dbPath) {
  const db = openDatabase(dbPath);
  const lookup = db.prepare(`SELECT accountId, deviceId, deviceName, syncKey
    FROM devices CROSS JOIN account WHERE digest = ? AND revoked = 0`);
  const bindKey = db.prepare(
    "UPDATE account SET syncKey = ? WHERE syncKey IS NULL",
  );
  const heads = db.prepare(`SELECT id, MAX(version) AS version FROM changes
    WHERE project = ? GROUP BY id ORDER BY id`);
  const event = db.prepare(
    "SELECT version, data FROM changes WHERE project = ? AND id = ? AND version = ?",
  );
  const latest = db.prepare(
    "SELECT MAX(version) AS version FROM changes WHERE project = ? AND id = ?",
  );
  const insert = db.prepare(
    "INSERT INTO changes (project, id, version, data) VALUES (?, ?, ?, ?)",
  );

  function authenticate(req) {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(
      req.headers.authorization,
    );
    const device = match && lookup.get(digest(match[1]));
    if (!device) throw new HttpError(401);
    return device;
  }

  function checkKey(req, device) {
    const key = req.headers["x-sync-key"];
    if (!HEX.test(key) || (device.syncKey !== null && device.syncKey !== key))
      throw new HttpError(403);
    return key;
  }

  function append(req, project, id, { baseVersion, data }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      // 收包期间可能已撤销设备，或另一台设备已完成账号首次绑定。
      const device = authenticate(req);
      const key = checkKey(req, device);
      const version = baseVersion + 1;
      const current = latest.get(project, id).version ?? 0;
      if (current === baseVersion) {
        if (device.syncKey === null) bindKey.run(key);
        insert.run(project, id, version, data);
      } else if (event.get(project, id, version)?.data !== data) {
        throw new HttpError(409);
      }
      db.exec("COMMIT");
      return { version };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  async function handle(req) {
    const device = authenticate(req);
    if (req.method === "GET" && req.url === "/v1/me") {
      const { accountId, deviceId, deviceName } = device;
      return { accountId, deviceId, deviceName };
    }
    const route = PROJECT.exec(req.url);
    if (!route) throw new HttpError(404);
    const [, project, resource, id, query] = route;
    checkKey(req, device);
    if (!HEX.test(project) || (id && !UUID.test(id))) throw new HttpError(400);
    if (resource === "heads") {
      if (req.method !== "GET") throw new HttpError(404);
      if (query) throw new HttpError(400);
      return { heads: device.syncKey === null ? [] : heads.all(project) };
    }
    if (req.method === "GET") {
      const after = Number(/^\?after=(\d+)$/.exec(query)?.[1]);
      if (!Number.isSafeInteger(after)) throw new HttpError(400);
      const next = device.syncKey !== null && event.get(project, id, after + 1);
      if (!next) throw new HttpError(404);
      return next;
    }
    if (req.method === "POST") {
      if (query) throw new HttpError(400);
      return append(req, project, id, await readChange(req));
    }
    throw new HttpError(404);
  }

  const server = new LoopbackServer(
    { joinDuplicateHeaders: true },
    async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      try {
        res.end(JSON.stringify(await handle(req)));
      } catch (error) {
        if (!req.complete) req.resume();
        res.statusCode = error instanceof HttpError ? error.status : 500;
        res.end(JSON.stringify({ error: STATUS_CODES[res.statusCode] }));
      }
    },
  );
  return {
    server,
    addDevice: (name) => addDevice(db, name),
    revokeDevice: (deviceId) => revokeDevice(db, deviceId),
    close: () => db.close(),
  };
}

function main() {
  const [command, arg, ...extra] = process.argv.slice(2);
  const dbPath = process.env.PRIVATE_SYNC_DB;
  if (!dbPath || dbPath === ":memory:") {
    console.error("请设置 PRIVATE_SYNC_DB 为专用 SQLite 文件路径");
    process.exitCode = 1;
    return;
  }
  if (
    extra.length ||
    !(arg ? ["add", "revoke"] : ["devices", "serve"]).includes(command)
  ) {
    console.error(
      "用法: node server.mjs add <name> | devices | revoke <deviceId> | serve",
    );
    process.exitCode = 1;
    return;
  }
  if (command === "serve") {
    const port = Number(process.env.PORT ?? 8787);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw new RangeError("端口无效");
    const { server, close } = createSyncServer(dbPath);
    server.once("error", () => {
      console.error("同步服务监听失败");
      close();
      process.exitCode = 1;
    });
    server.listen(port, () => console.log(`同步服务监听 127.0.0.1:${port}`));
    return;
  }
  const db = openDatabase(dbPath);
  try {
    if (command === "add") {
      console.log(JSON.stringify(addDevice(db, arg)));
    } else if (command === "devices") {
      console.log(
        JSON.stringify(
          db
            .prepare(
              "SELECT deviceId, deviceName, revoked FROM devices ORDER BY rowid",
            )
            .all(),
        ),
      );
    } else if (!revokeDevice(db, arg)) {
      console.error("设备不存在或已撤销");
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    main();
  } catch {
    console.error("操作失败，请检查数据库、端口和参数");
    process.exitCode = 1;
  }
}

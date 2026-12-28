import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSyncServer } from "./server.mjs";

const KEY = "a".repeat(64);
const OTHER_KEY = "b".repeat(64);
const PROJECT = `/v1/projects/${"c".repeat(64)}`;
const OTHER = `/v1/projects/${"d".repeat(64)}`;
const HEADS = `${PROJECT}/heads`;
const ID = randomUUID();
const CHANGE = `${PROJECT}/changes/${ID}`;
const FIRST = { baseVersion: 0, data: "+/8=" };

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "私有同步-"));
  const dbPath = join(dir, "测试 账号.sqlite");
  const ctx = { dbPath, restart, send };
  async function stop() {
    if (!ctx.app) return;
    await ctx.app.server[Symbol.asyncDispose]();
    ctx.app.close();
    ctx.app = null;
  }
  async function restart() {
    await stop();
    ctx.app = createSyncServer(dbPath);
    const { server } = ctx.app;
    assert.equal(server.listening, false);
    server.listen(0);
    await once(server, "listening");
    assert.equal(server.address().address, "127.0.0.1");
    ctx.url = `http://127.0.0.1:${server.address().port}`;
  }
  async function send(device, path, { key = KEY, body, headers } = {}) {
    const response = await fetch(ctx.url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(device && { authorization: `Bearer ${device.token}` }),
        ...(key && { "x-sync-key": key }),
        "content-type": "application/json",
        ...headers,
      },
      body:
        typeof body === "string" || Buffer.isBuffer(body)
          ? body
          : JSON.stringify(body),
    });
    const text = await response.text();
    assert.ok(!device || !text.includes(device.token));
    assert.equal(response.headers.get("cache-control"), "no-store");
    return { status: response.status, body: JSON.parse(text) };
  }
  t.after(async () => {
    await stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  await restart();
  return ctx;
}

async function expect(pending, status = 200) {
  const result = await pending;
  assert.equal(result.status, status);
  return result.body;
}

test("本机 CLI 和模块双设备授权，摘要入库、即时撤销、账号与撤销跨重启持久化", async (t) => {
  const ctx = await fixture(t);
  const { send, dbPath } = ctx;
  function cli(...args) {
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "server.mjs"), ...args],
      {
        encoding: "utf8",
        env: { ...process.env, PRIVATE_SYNC_DB: dbPath },
      },
    );
    assert.equal(result.status, 0);
    return result.stdout;
  }
  const a = ctx.app.addDevice("工作机");
  const b = JSON.parse(cli("add", "笔记本"));
  assert.ok(a.token !== b.token && a.deviceId !== b.deviceId);
  const database = readFileSync(dbPath);
  for (const { token } of [a, b]) {
    assert.ok(/^[A-Za-z0-9_-]{43}$/.test(token));
    assert.ok(!database.includes(token));
    assert.ok(database.includes(createHash("sha256").update(token).digest()));
  }
  await expect(send(null, "/v1/me"), 401);
  await expect(
    send(null, HEADS, { headers: { authorization: `Basic ${a.token}` } }),
    401,
  );
  await expect(send({ token: "x".repeat(43) }, CHANGE, { body: FIRST }), 401);
  const me = await expect(send(a, "/v1/me", { key: null }));
  const { accountId } = me;
  assert.ok(typeof accountId === "string" && accountId.length > 0);
  assert.deepEqual(me, {
    accountId,
    deviceId: a.deviceId,
    deviceName: "工作机",
  });
  assert.deepEqual(await expect(send(b, "/v1/me")), {
    accountId,
    deviceId: b.deviceId,
    deviceName: "笔记本",
  });
  cli("revoke", a.deviceId);
  await expect(send(a, "/v1/me"), 401);
  await expect(send(a, CHANGE, { body: FIRST }), 401);
  const list = cli("devices");
  assert.ok(!list.includes(a.token) && !list.includes(b.token));
  assert.deepEqual(JSON.parse(list), [
    { deviceId: a.deviceId, deviceName: "工作机", revoked: 1 },
    { deviceId: b.deviceId, deviceName: "笔记本", revoked: 0 },
  ]);
  await ctx.restart();
  await expect(send(a, HEADS), 401);
  assert.equal((await expect(send(b, "/v1/me"))).accountId, accountId);
  ctx.app.revokeDevice(b.deviceId);
  await expect(send(b, HEADS), 401);
});

test("仅首次成功写入绑定账号标识，跨项目校验，重启保留事件，独立数据库互不授权", async (t) => {
  const ctx = await fixture(t);
  const { send } = ctx;
  const a = ctx.app.addDevice("甲");
  const b = ctx.app.addDevice("乙");
  assert.deepEqual(await expect(send(b, HEADS, { key: OTHER_KEY })), {
    heads: [],
  });
  await expect(send(b, `${CHANGE}?after=0`, { key: OTHER_KEY }), 404);
  await expect(send(b, CHANGE, { key: OTHER_KEY, body: {} }), 400);
  await expect(
    send(b, CHANGE, { key: OTHER_KEY, body: { ...FIRST, baseVersion: 1 } }),
    409,
  );
  assert.deepEqual(await expect(send(a, CHANGE, { body: FIRST })), {
    version: 1,
  });
  await ctx.restart();
  for (const path of [HEADS, `${OTHER}/heads`, `${CHANGE}?after=0`]) {
    await expect(send(b, path, { key: OTHER_KEY }), 403);
  }
  await expect(
    send(b, `${OTHER}/changes/${ID}`, { key: OTHER_KEY, body: FIRST }),
    403,
  );
  assert.deepEqual(await expect(send(b, `${OTHER}/heads`)), { heads: [] });
  await expect(send(b, `${OTHER}/changes/${ID}?after=0`), 404);
  await expect(
    send(b, `${OTHER}/changes/${ID}`, { body: { ...FIRST, data: "Yg==" } }),
  );
  assert.deepEqual(await expect(send(b, `${CHANGE}?after=0`)), {
    version: 1,
    data: FIRST.data,
  });
  assert.deepEqual(await expect(send(a, `${OTHER}/changes/${ID}?after=0`)), {
    version: 1,
    data: "Yg==",
  });
  const other = await fixture(t);
  const c = other.app.addDevice("丙");
  await expect(other.send(a, HEADS), 401);
  assert.notEqual(
    (await expect(other.send(c, "/v1/me"))).accountId,
    (await expect(send(a, "/v1/me"))).accountId,
  );
});

test("双设备并发 CAS 冲突，相同重试幂等；heads 只报最新，after 逐条读取", async (t) => {
  const { app, send } = await fixture(t);
  const a = app.addDevice("甲");
  const b = app.addDevice("乙");
  const changes = [FIRST, { ...FIRST, data: "YQ==" }];
  const race = await Promise.all(
    [a, b].map((device, i) => send(device, CHANGE, { body: changes[i] })),
  );
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  const winner = race.findIndex((r) => r.status === 200);
  assert.deepEqual(race[winner].body, { version: 1 });
  const second = { baseVersion: 1, data: "YWJj" };
  const retries = await Promise.all(
    [a, b].map((device) => expect(send(device, CHANGE, { body: second }))),
  );
  assert.deepEqual(retries, [{ version: 2 }, { version: 2 }]);
  assert.deepEqual(await expect(send(b, CHANGE, { body: changes[winner] })), {
    version: 1,
  });
  await expect(send(a, CHANGE, { body: changes[1 - winner] }), 409);
  await expect(send(a, CHANGE, { body: { ...FIRST, baseVersion: 3 } }), 409);
  const another = randomUUID();
  await expect(send(a, `${PROJECT}/changes/${another}`, { body: FIRST }));
  assert.deepEqual(
    (await expect(send(b, HEADS))).heads,
    [
      { id: ID, version: 2 },
      { id: another, version: 1 },
    ].sort((x, y) => x.id.localeCompare(y.id)),
  );
  assert.deepEqual(await expect(send(b, `${CHANGE}?after=0`)), {
    version: 1,
    data: changes[winner].data,
  });
  assert.deepEqual(await expect(send(b, `${CHANGE}?after=1`)), {
    version: 2,
    data: second.data,
  });
  await expect(send(b, `${CHANGE}?after=2`), 404);
});

test("尚在上传的写请求提交前必须复核首次绑定和撤销状态", async (t) => {
  const { app, url, send } = await fixture(t);
  const a = app.addDevice("甲");
  const b = app.addDevice("乙");
  async function upload(key, during) {
    const incoming = once(app.server, "request");
    const req = request(url + CHANGE, {
      method: "POST",
      headers: {
        authorization: `Bearer ${a.token}`,
        "x-sync-key": key,
        "content-type": "application/json",
      },
    });
    const response = once(req, "response");
    req.write("{");
    await incoming;
    await during();
    req.end(JSON.stringify(FIRST).slice(1));
    const [res] = await response;
    res.resume();
    return res.statusCode;
  }
  assert.equal(
    await upload(OTHER_KEY, () => expect(send(b, CHANGE, { body: FIRST }))),
    403,
  );
  assert.equal(await upload(KEY, () => app.revokeDevice(a.deviceId)), 401);
  assert.deepEqual(await expect(send(b, HEADS)), {
    heads: [{ id: ID, version: 1 }],
  });
});

test("拒绝畸形项目、UUID、标识、查询、JSON、版本、额外字段及非标准 Base64；无注册入口", async (t) => {
  const { app, send } = await fixture(t);
  assert.throws(() => app.addDevice("  "));
  const a = app.addDevice("甲");
  for (const key of [null, KEY.slice(1), KEY.toUpperCase()])
    await expect(send(a, HEADS, { key }), 403);
  for (const project of ["C".repeat(64), "c".repeat(63), "g".repeat(64)]) {
    await expect(send(a, `/v1/projects/${project}/heads`), 400);
  }
  for (const id of [
    "bad",
    "CCCCCCCC-CCCC-4CCC-8CCC-CCCCCCCCCCCC",
    ID.slice(0, 14) + "1" + ID.slice(15),
    ID.slice(0, 19) + "0" + ID.slice(20),
  ]) {
    await expect(send(a, `${PROJECT}/changes/${id}`, { body: FIRST }), 400);
  }
  for (const query of [
    "",
    "?after=",
    "?after=-1",
    "?after=1.2",
    "?after=1e2",
    "?after=0&after=1",
    "?after=9007199254740992",
  ]) {
    await expect(send(a, CHANGE + query), 400);
  }
  await expect(send(a, `${CHANGE}?after=0`, { body: FIRST }), 400);
  await expect(send(a, "/v1/devices", { body: {} }), 404);
  for (const body of [
    "{",
    "null",
    "[]",
    Buffer.from([255]),
    {},
    { data: "YQ==" },
    { ...FIRST, extra: true },
    ...[
      -1,
      0.5,
      "0",
      null,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
    ].map((baseVersion) => ({ ...FIRST, baseVersion })),
    ...[0, null, "", "YQ", "AB==", "-_8=", "YQ==\n", "@@@@"].map((data) => ({
      ...FIRST,
      data,
    })),
  ])
    await expect(send(a, CHANGE, { body }), 400);
  assert.deepEqual(await expect(send(a, HEADS)), { heads: [] });
});

test("请求体恰好 16 MiB 可写，声明长度和分块超限均为 413", async (t) => {
  const { app, url, send } = await fixture(t);
  const a = app.addDevice("甲");
  const limit = 16 * 1024 * 1024;
  const body = JSON.stringify(FIRST).padEnd(limit, " ");
  await expect(send(a, CHANGE, { body: body + " " }), 413);
  const req = request(url + CHANGE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${a.token}`,
      "x-sync-key": KEY,
      "content-type": "application/json",
    },
  });
  const response = once(req, "response");
  req.write(body);
  req.end(" ");
  const [res] = await response;
  res.resume();
  assert.equal(res.statusCode, 413);
  assert.deepEqual(await expect(send(a, HEADS)), { heads: [] });
  assert.deepEqual(await expect(send(a, CHANGE, { body })), { version: 1 });
});

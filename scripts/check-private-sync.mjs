// Node 24. Build the isolated test addon first: node scripts/comfy-qa-native.mjs
// Every step uses a fresh process so even the native OnceLock cannot retain
// another device's state. Only synthetic history, on a loopback server.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createSyncServer } from "../deploy/private-sync/server.mjs";
import { authorize, synchronize } from "../src/main/privateSync/client.ts";

const qa = realpathSync(
  fileURLToPath(new URL("../native/target/comfy-qa/", import.meta.url)),
);
const addon = join(qa, "comfy-isolated.node");
const folders = {
  HOME: "home",
  USERPROFILE: "home",
  APPDATA: "roaming",
  LOCALAPPDATA: "local",
  TEMP: "tmp",
  TMP: "tmp",
};
const alias = "工作站甲";
const marker = "只用于隔离测试的会话内容";

function appendFixture(db, conversationId, text, tool = false, floor = 0n) {
  // Only the isolated fixture uses SQL to emulate a model completing a turn.
  // The client itself uses the production N-API for every read/write.
  const row = db.prepare("SELECT max(id) AS id FROM chat_messages").get();
  let next = BigInt(row.id ?? "0");
  if (next < floor) next = floor;
  const insert = db.prepare(`INSERT INTO chat_messages
    (id, message_id, conversation_id, role, origin, content, status, raw_json, tool_calls_json, checkpoint_id, response_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  function add(role, content, raw = "{}", calls = "[]") {
    const id = (++next).toString().padStart(19, "0");
    insert.run(
      id,
      randomUUID(),
      conversationId,
      role,
      role === "user" ? "user" : "internal",
      content,
      role === "assistant" ? "completed" : "sent",
      raw,
      calls,
      role === "user" ? "local-only-checkpoint" : "",
      role === "assistant" ? randomUUID() : "",
    );
  }
  db.exec("BEGIN IMMEDIATE");
  add("user", text);
  if (tool) {
    add(
      "assistant",
      "查看样例",
      "{}",
      JSON.stringify([{ id: "call-1", name: "sample", arguments: "{}" }]),
    );
    add(
      "tool",
      "样例结果",
      JSON.stringify([
        { name: "sample", callId: "call-1", result: "样例结果" },
      ]),
    );
  }
  add(
    "assistant",
    `回复：${text}`,
    JSON.stringify({ private: "local-only-raw" }),
  );
  db.prepare(
    `UPDATE chat_conversations SET message_count=(SELECT COUNT(*) FROM chat_messages WHERE conversation_id=?),
    api_profile_name='local-only-profile', last_response_id='local-only-response', last_message_preview=? WHERE conversation_id=?`,
  ).run(conversationId, text, conversationId);
  db.exec("COMMIT");
}

async function device({ settings, step }) {
  const cwd = realpathSync(process.cwd());
  assert(cwd.startsWith(join(qa, "private-sync-test-")));
  for (const [key, name] of Object.entries(folders))
    assert.equal(realpathSync(process.env[key]), join(cwd, name));
  assert.equal(realpathSync(addon), addon);
  const native = createRequire(import.meta.url)(addon);
  const root = join(cwd, "home", ".snowapp");
  assert.equal(
    native.comfyTestStorageRoot(),
    root,
    "not an isolated QA binding",
  );
  assert.equal(
    typeof native.privateSyncStore,
    "function",
    "rebuild the QA binding",
  );
  const info = await native.initializeAppStorage();
  assert.equal(info.databasePath, join(root, "snowapp.db"));
  const db = new DatabaseSync(info.databasePath, { timeout: 5000 });
  const path = join(cwd, "测试项目");
  const directoryId = `local:${path}`;
  await native.upsertWorkspaceDirectory({
    directoryId,
    name: "测试项目",
    path,
    kind: "local",
    isActive: true,
    sortOrder: 10,
    source: "manual",
  });
  const signal = new AbortController().signal;
  const config = {
    ...settings,
    automatic: false,
    mappings: [{ directoryId, alias: settings.alias ?? alias }],
  };
  const account = await authorize(config, null, native, signal);
  const events = [];
  const host = {
    native,
    busy: () => false,
    applying: new Set(),
    changed: (event) => events.push(event),
  };
  const sync = async (overrides = {}) => {
    const result = await synchronize(
      account,
      { ...host, ...overrides },
      signal,
    );
    assert.equal(result.error, "");
    assert.equal(host.applying.size, 0);
    return result;
  };
  const list = () => native.listChatConversations(directoryId);
  const read = (id) => native.listChatMessages(id);
  let [chat] = await list();
  if (step === "initial") {
    const id = await native.createChatConversation(directoryId, "交接", marker);
    appendFixture(db, id, "第一轮", true);
    assert.equal((await sync({ busy: (key) => key === id })).pending, 1);
    assert.equal((await sync()).sent, 1);
    assert.equal((await sync()).sent, 0);
    assert.equal(events.length, 0);
  } else if (step === "resume") {
    assert(!chat);
    assert.equal((await sync()).received, 1);
    [chat] = await list();
    const id = chat.conversationId;
    assert.equal(chat.directoryId, directoryId);
    assert.equal(chat.apiProfileName, "");
    assert.deepEqual(events, [{ directoryId, conversationIds: [id] }]);
    const messages = await read(id);
    assert.deepEqual(
      messages.map((m) => m.role),
      ["user", "user", "assistant", "tool", "assistant"],
    );
    assert.equal(messages[0].content, marker);
    assert(messages.every((m) => !m.checkpointId));
    assert.equal(JSON.parse(messages[2].toolCallsJson)[0].id, "call-1");
    const stored = db
      .prepare(
        "SELECT role,raw_json FROM chat_messages WHERE conversation_id=? ORDER BY id",
      )
      .all(id);
    assert.equal(JSON.parse(stored[3].raw_json)[0].callId, "call-1");
    assert(!JSON.stringify(stored).includes("local-only-raw"));
    appendFixture(db, id, "在家继续");
    let offset;
    const inspect = {
      listWorkspaceDirectories: native.listWorkspaceDirectories,
      privateSyncStore: async (raw) => {
        const response = await native.privateSyncStore(raw);
        if (JSON.parse(raw).op === "export") {
          offset = JSON.parse(response).delta.offset;
          assert(!response.includes(marker));
          assert(!response.includes("local-only-"));
          assert(!response.includes(directoryId));
        }
        return response;
      },
    };
    assert.equal((await sync({ native: inspect })).sent, 1);
    assert.equal(offset, 5);
    assert.equal((await sync()).received, 0);
    await assert.rejects(
      authorize(
        { ...config, passphrase: "a-different-secret" },
        account,
        native,
        signal,
      ),
      /口令/,
    );
    await assert.rejects(
      authorize(
        { ...config, endpoint: "http://insecure.invalid" },
        account,
        native,
        signal,
      ),
      /HTTPS/,
    );
    await assert.rejects(
      authorize(
        { ...config, mappings: [...config.mappings, ...config.mappings] },
        account,
        native,
        signal,
      ),
      /一一对应/,
    );
  } else if (step === "recover") {
    const id = chat.conversationId;
    assert.equal((await sync({ busy: () => true })).pending, 1);
    assert.equal((await read(id)).length, 5);
    assert.equal((await sync()).received, 1);
    assert.equal((await read(id)).at(-1).content, "回复：在家继续");
    assert.equal((await list()).length, 1);
    assert.equal((await list())[0].apiProfileName, "local-only-profile");
    appendFixture(db, id, "确认丢失");
    const result = await synchronize(
      account,
      {
        ...host,
        native: {
          listWorkspaceDirectories: native.listWorkspaceDirectories,
          privateSyncStore: async (raw) => {
            if (JSON.parse(raw).op === "ack")
              throw new Error("fixture / private data");
            return native.privateSyncStore(raw);
          },
        },
      },
      signal,
    );
    assert(result.error && !result.error.includes("private data"));
    assert.equal(result.sent, 0);
  } else if (step === "retry") {
    const result = await sync();
    assert.equal(
      result.sent + result.received + result.conflicts + result.pending,
      0,
    );
    assert.equal((await list()).length, 1);
    appendFixture(db, chat.conversationId, "本地离线修改");
  } else if (step === "diverge") {
    assert.equal((await sync()).received, 1);
    appendFixture(db, chat.conversationId, "另一台离线修改");
    assert.equal((await sync()).sent, 1);
  } else if (step === "resolve" || step === "mirror") {
    const result = await sync();
    assert.equal(result.conflicts, step === "resolve" ? 1 : 0);
    const all = await list();
    assert.equal(all.length, 2);
    const histories = await Promise.all(
      all.map((item) => read(item.conversationId)),
    );
    assert.deepEqual(
      new Set(histories.map((m) => m.at(-1).content)),
      new Set(["回复：本地离线修改", "回复：另一台离线修改"]),
    );
    assert.equal((await sync()).sent, 0);
    if (step === "mirror")
      await native.deleteConversation(chat.conversationId, false);
    else
      await native.renameConversation(
        all.find((item) => item.conversationId !== chat.conversationId)
          .conversationId,
        "新标题",
      );
  } else if (step === "publish") {
    assert.equal((await sync()).sent, 1);
  } else if (step === "removed") {
    assert.equal((await sync()).received, 0);
    assert.equal((await list()).length, 1);
  } else if (step === "pull") {
    assert.equal((await sync()).received, 1);
  } else if (step === "ack-edit") {
    const id = chat.conversationId;
    await native.renameConversation(id, "本轮已发送");
    let edited = false;
    const during = await sync({
      native: {
        listWorkspaceDirectories: native.listWorkspaceDirectories,
        async privateSyncStore(raw) {
          if (JSON.parse(raw).op === "ack" && !edited) {
            edited = true;
            appendFixture(db, id, "上传确认前追加");
          }
          return native.privateSyncStore(raw);
        },
      },
    });
    assert(edited);
    assert.deepEqual([during.sent, during.pending], [1, 1]);
    const retry = await sync();
    assert.deepEqual([retry.sent, retry.pending], [1, 0]);
    // A checkpoint-only edit dirties the trigger, but is not a pending upload.
    db.prepare(
      "UPDATE chat_messages SET checkpoint_id='before-rollback' WHERE conversation_id=? AND content=?",
    ).run(id, "上传确认前追加");
    const clean = await sync();
    assert.deepEqual([clean.sent, clean.pending], [0, 0]);
  } else if (step === "cross-project") {
    const otherPath = join(cwd, "另一个项目");
    mkdirSync(otherPath);
    const other = `local:${otherPath}`;
    await native.upsertWorkspaceDirectory({
      directoryId: other,
      name: "另一个项目",
      path: otherPath,
      kind: "local",
      isActive: false,
      sortOrder: 20,
      source: "manual",
    });
    const both = await authorize(
      {
        ...config,
        mappings: [
          ...config.mappings,
          { directoryId: other, alias: "第二个项目" },
        ],
      },
      account,
      native,
      signal,
    );
    await native.createChatConversation(other, "乙", "第二个项目");
    const during = await synchronize(
      both,
      {
        ...host,
        native: {
          listWorkspaceDirectories: native.listWorkspaceDirectories,
          async privateSyncStore(raw) {
            const request = JSON.parse(raw);
            if (request.op === "ack" && request.directoryId === other) {
              await native.renameConversation(
                chat.conversationId,
                "先前项目再次更新",
              );
              await native.createChatConversation(
                directoryId,
                "新建",
                "稍后补传",
              );
            }
            return native.privateSyncStore(raw);
          },
        },
      },
      signal,
    );
    assert.deepEqual([during.error, during.sent, during.pending], ["", 1, 2]);
    const next = await synchronize(both, host, signal);
    assert.deepEqual([next.error, next.sent, next.pending], ["", 2, 0]);
  } else if (step === "rollback") {
    await sync();
    const id = chat.conversationId;
    const messages = await read(id);
    assert.equal(messages.at(-2).content, "上传确认前追加");
    const tail = BigInt(messages.at(-1).id);
    await native.truncateConversationFromMessage(id, messages.at(-2).id);
    assert.equal((await read(id)).length, messages.length - 2);
    appendFixture(db, id, "上传确认前追加", false, tail);
    db.prepare(
      "UPDATE chat_messages SET content='重发后的回复' WHERE conversation_id=? AND id=(SELECT max(id) FROM chat_messages WHERE conversation_id=?)",
    ).run(id, id);
    assert.equal((await sync()).sent, 1);
  } else if (step === "verify-replay") {
    const id = chat.conversationId;
    const old = await read(id);
    assert.equal(old.at(-2).checkpointId, "before-rollback");
    const result = await sync();
    assert.deepEqual(
      [result.received, result.pending, result.conflicts],
      [1, 0, 0],
    );
    const now = await read(id);
    assert.deepEqual(
      now.slice(0, -2).map((m) => m.id),
      old.slice(0, -2).map((m) => m.id),
    );
    assert.equal(now.at(-2).content, old.at(-2).content);
    assert.notEqual(now.at(-2).id, old.at(-2).id);
    assert(!now.at(-2).checkpointId);
    assert.equal(now.at(-1).content, "重发后的回复");
    assert.equal((await sync()).sent, 0);
  } else if (step === "path-reuse") {
    const alias = config.mappings[0].alias;
    const trySave = (mappings) =>
      authorize({ ...config, mappings }, account, native, signal);
    const id = chat.conversationId;
    const original = JSON.stringify(account);
    const resync = (saved) => synchronize(saved, host, signal);
    const blocked = async (saved) => {
      const result = await resync(saved);
      assert.match(result.error, /项目身份已变化|同步映射冲突/);
      assert.equal(result.sent + result.received, 0);
      assert(result.pending > 0);
    };
    await assert.rejects(
      trySave([{ directoryId, alias: "错误别名" }]),
      /同步映射冲突/,
    );
    assert.equal(JSON.stringify(account), original);
    assert.equal((await sync()).pending, 0);
    const legacy = { ...account };
    delete legacy.bindings;
    await blocked(legacy);
    const movedPath = join(cwd, "移动后 目录甲");
    const movedId = `local:${movedPath}`;
    renameSync(path, movedPath);
    mkdirSync(path);
    // Even before a workspace relink, the path now refers to a different folder.
    await blocked(account);
    rmSync(path, { recursive: true });
    const moved = await native.relinkWorkspaceDirectory(
      directoryId,
      movedPath,
      false,
    );
    assert.equal((await native.getChatConversation(id)).directoryId, movedId);
    const confirmed = await trySave([{ directoryId: movedId, alias }]);
    assert.equal((await resync(confirmed)).error, "");
    renameSync(movedPath, path);
    await native.undoWorkspaceDirectoryRelink(moved.relinkId);
    await blocked(account); // even the original path needs confirmation after undo
    const current = await trySave(config.mappings);
    assert.equal((await resync(current)).error, "");
    renameSync(path, movedPath);
    await native.relinkWorkspaceDirectory(directoryId, movedPath, false);
    mkdirSync(path);
    await native.upsertWorkspaceDirectory({
      directoryId,
      name: "未选择的乙",
      path,
      kind: "local",
      sortOrder: 20,
      source: "manual",
      isActive: false,
    });
    const other = await native.createChatConversation(
      directoryId,
      "乙",
      "不允许发送",
    );
    await blocked(JSON.parse(JSON.stringify(current)));
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM private_sync_links WHERE conversation_id=?",
        )
        .get(other).n,
      0,
    );
    await assert.rejects(
      trySave(config.mappings),
      /同步映射冲突|项目身份已变化/,
    );
    await assert.rejects(
      trySave([
        { directoryId, alias: "乙" },
        { directoryId: movedId, alias: "错误别名" },
      ]),
      /同步映射冲突/,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM private_sync_projects").get().n,
      1,
    );
    const restored = await trySave([{ directoryId: movedId, alias }]);
    await native.renameConversation(id, "迁移后续聊");
    const success = await resync(restored);
    assert.deepEqual(
      [success.error, success.sent, success.pending],
      ["", 1, 0],
    );
    assert.equal((await native.listChatConversations(movedId)).length, 1);
    // The grant must also be checked between a successful export and the POST.
    await native.renameConversation(id, "合并时中止上传");
    let merged = false;
    const interrupted = await synchronize(
      restored,
      {
        ...host,
        native: {
          listWorkspaceDirectories: native.listWorkspaceDirectories,
          async privateSyncStore(raw) {
            const response = await native.privateSyncStore(raw);
            if (JSON.parse(raw).op === "export" && !merged) {
              await native.relinkWorkspaceDirectory(
                directoryId,
                movedPath,
                false,
              );
              merged = true;
            }
            return response;
          },
        },
      },
      signal,
    );
    assert(merged && interrupted.error && interrupted.pending > 0);
    assert.equal(interrupted.sent, 0);
    assert.equal(
      db
        .prepare(
          "SELECT version FROM private_sync_links WHERE conversation_id=?",
        )
        .get(id).version,
      2,
    );
    await blocked(restored); // merging B into A invalidates authorization for A too
    assert.equal(
      db
        .prepare(
          "SELECT count(*) n FROM private_sync_links WHERE conversation_id=?",
        )
        .get(other).n,
      0,
    );
  } else assert.fail("unknown test step");
  db.close();
}

async function run() {
  assert.doesNotMatch(qa, /(?:^|[\\/])\.snow(?:app)?(?:[\\/]|$)/i);
  const temp = mkdtempSync(join(qa, "private-sync-test-"));
  const service = createSyncServer(join(temp, "私有服务.db"));
  try {
    service.server.listen(0);
    await once(service.server, "listening");
    const endpoint = `http://127.0.0.1:${service.server.address().port}`;
    const passphrase = randomBytes(32).toString("base64url");
    const makeDevice = (name, projectAlias = alias) => {
      const { token } = service.addDevice(name);
      const cwd = join(temp, name);
      const env = {
        SystemRoot: process.env.SystemRoot,
        NO_PROXY: "127.0.0.1",
        HTTP_PROXY: "http://127.0.0.1:1",
        HTTPS_PROXY: "http://127.0.0.1:1",
      };
      for (const [key, value] of Object.entries(folders)) {
        env[key] = join(cwd, value);
        mkdirSync(env[key], { recursive: true });
      }
      mkdirSync(join(cwd, "测试项目"));
      return async (step) => {
        const child = fork(fileURLToPath(import.meta.url), ["--isolated"], {
          cwd,
          env,
          timeout: 60000,
          execArgv: [],
        });
        child.send({
          step,
          settings: { endpoint, token, passphrase, alias: projectAlias },
        });
        const [code] = await once(child, "exit");
        assert.equal(code, 0, step);
        console.log(`PASS ${name}: ${step}`);
      };
    };
    const office = makeDevice("公司电脑"),
      home = makeDevice("家中电脑");
    await office("initial"); // fully stopped before the next process starts
    await home("resume");
    await office("recover");
    await office("retry");
    await home("diverge");
    await office("resolve");
    await home("mirror");
    await office("publish");
    await home("removed");
    const sender = makeDevice("确认甲", "确认与回滚"),
      receiver = makeDevice("确认乙", "确认与回滚");
    await sender("initial");
    await receiver("pull");
    await sender("ack-edit");
    await receiver("rollback");
    await sender("verify-replay");
    await sender("cross-project");
    const relocation = makeDevice("路径复用", "迁移");
    await relocation("initial");
    await relocation("path-reuse");
  } finally {
    service.server.close();
    service.close();
    rmSync(temp, { recursive: true, force: true, maxRetries: 5 });
  }
}
if (process.argv[2] === "--isolated") {
  const [input] = await once(process, "message");
  process.disconnect();
  await device(input);
} else await run();

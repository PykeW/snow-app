/** node --test scripts/check-private-sync-refresh.mjs：真 React + 内存 IPC，无 Electron、文件库或网络。 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";
import * as React from "react";
import { createRoot } from "react-dom/client";

// 直接执行窗口订阅、会话管理、同步调度、会话状态和消息转换；隔离其他业务 hook。
const { build } = createRequire(import.meta.resolve("electron-vite"))(
  "esbuild",
);
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(
      new URL(
        "../src/renderer/components/mainContent/chatMessages/hooks/useChatConversation.ts",
        import.meta.url,
      ),
    ),
  ],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  plugins: [
    {
      name: "isolated-chat",
      setup(builder) {
        builder.onResolve({ filter: /.*/ }, ({ kind, path }) => {
          if (
            kind === "entry-point" ||
            /\/(useConversationManagement|useConversationSession|privateSyncRefresh|conversationHelpers|conversationTypes|adaptivePaging|messageWindow|responseDisposition)$/.test(
              path,
            )
          )
            return;
          return { path, external: true };
        });
      },
    },
  ],
});
const load = compileFunction(outputFiles[0].text, [
  "module",
  "exports",
  "require",
]);
const noop = () => {};
const page = (id) => ({
  items: [{ id, role: "user", content: id, createdAt: "2026-01-01" }],
  checkpointIds: [`checkpoint-${id}`],
  hasMore: true,
});
const turn = (fn) =>
  React.act(async () => {
    await fn();
    await tick();
  });

async function setup(t, detached = false) {
  let ctx, api;
  const effects = [];
  const modules = {
    useI18n: () => ({ t: noop }),
    useToolAuthorization: () => ({
      rejectToolAuthorizations: () => effects.push("reject"),
    }),
    useUserQuestion: () => ({}),
    useRollback: () => ({}),
    useCompaction: () => ({}),
    useAgentLoop: (input) => {
      ctx = input.ctx;
      ctx.handleSendMessageRef.current = () => effects.push("send");
      return { handleSendMessage: ctx.handleSendMessageRef.current };
    },
    runHook: async () => effects.push("hook"),
    useImageGenerationRuntime: noop,
    useSubAgentParentInbox: noop,
    useConversationMessageBridge: noop,
    useConversationAbortBridge: noop,
    useConversationRemovalBridge: noop,
    subscribePanelConversationChange: () => noop,
    getToolCardStyle: () => "default",
    normalizeConversationCacheTtlMinutes: () => 0,
    CONVERSATION_CACHE_TTL_CHANGED_EVENT: "ttl",
    PLUGIN_CONVERSATION_LIST_CHANGED_EVENT: "plugin",
  };
  const entry = { exports: {} };
  load(entry, entry.exports, (path) => (path === "react" ? React : modules));
  const listeners = new Set();
  const reports = [];
  const reads = [];
  const env = {
    get api() {
      return api;
    },
    get ctx() {
      return ctx;
    },
    reads,
    reports,
    read: (id) => page(`latest-${id}`),
    notify(ids = ["a"], directoryId = "D") {
      for (const listener of listeners)
        listener({ directoryId, conversationIds: ids });
    },
  };
  const snow = {
    getSystemSettingValue: async () => "0",
    onDetachedConversationOwnersChanged: () => noop,
    takeDetachedConversationOwners: async () => [],
    onDetachedConversationListChanged: () => noop,
    onPrivateSyncChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reportPrivateSyncBusy: (ids) => reports.push(ids),
    getConversationModes: async () => ({ goalMode: true }),
    getChatConversation: async (id) => ({
      conversationId: id,
      directoryId: "D",
      summary: `summary-${id}`,
    }),
    listChatMessagesPaginated(id, before, limit) {
      reads.push([id, before, limit]);
      return env.read(id, before);
    },
  };
  // Probe 不创建任何 DOM 节点。让 React 自己执行批处理、状态更新器、提交和清理。
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = Object.assign(new EventTarget(), {
    snow,
    document: { nodeType: 9, addEventListener: noop },
    HTMLIFrameElement: class {},
    setTimeout: () => 0,
    clearTimeout: noop, // 禁用无关的 TTL 清扫
  });
  window.document.defaultView = window;
  window.addEventListener("app:conversation-selected", () =>
    effects.push("select"),
  );
  const root = createRoot({
    nodeType: 1,
    tagName: "DIV",
    ownerDocument: window.document,
    addEventListener: noop,
  });
  function Probe() {
    api = entry.exports.useChatConversation(
      "D",
      undefined,
      detached,
    ).conversation;
    return null;
  }
  let mounted = true;
  env.unmount = async () => {
    if (mounted) await turn(() => root.unmount());
    mounted = false;
    assert.equal(listeners.size, 0);
    assert.deepEqual(reports.at(-1), []);
  };
  t.after(async () => {
    await env.unmount();
    delete globalThis.window;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    assert.deepEqual(effects, []);
  });
  await turn(() => root.render(React.createElement(Probe)));
  assert.equal(listeners.size, 1);
  await turn(() => {
    ctx.ensureSession("a", "D");
    ctx.updateSessionField("a", "messages", page("local").items);
    ctx.updateSessionField("a", "messageRecords", [
      { id: "100", role: "user" },
    ]);
    ctx.setActiveId("a");
    ctx.saveInputDraft("a", "draft");
    ctx.fileChangeStatsHydratedRef.current.add("a");
  });
  return env;
}

for (const detached of [false, true]) {
  test(`${detached ? "独立" : "主"}窗口：合并重复通知，发送、暂停、审批、压缩结束后仅重读一次`, async (t) => {
    const h = await setup(t, detached);
    const { ctx } = h;
    const ref = ctx.sessionsRefData.current.get("a");
    const approval = { id: "approval" };
    await turn(() => {
      ref.isSending = true;
      ctx.addStreamingId("a");
      ctx.updateSessionField("a", "isStreaming", true);
      h.api.handlePause();
      ctx.setPendingToolAuthorizationsBySession({ a: [approval] });
      ctx.setBackgroundCompactingIds(["a"]);
    });
    await turn(() => {
      h.notify(["a", "a"]);
      h.notify();
      h.notify(["a"], "wrong-directory");
    });
    assert.equal(h.api.conversationListVersion, 3);
    assert.equal(h.api.conversationTreeVersion, 3);
    assert.deepEqual(h.reports.at(-1), ["a"]);
    await turn(() => {
      ref.isSending = false;
      ctx.removeStreamingId("a");
      ctx.updateSessionField("a", "isStreaming", false);
    });
    await turn(() => h.api.handleResume());
    await turn(() => ctx.setBackgroundCompactingIds([]));
    assert.equal(h.api.pendingToolAuthorizationsBySession.a[0], approval);
    assert.equal(h.api.messages[0].id, "local");
    assert.equal(h.reads.length, 0);
    await turn(() => ctx.setPendingToolAuthorizationsBySession({}));
    assert.deepEqual(h.reads, [["a", "", 10]]);
    assert.equal(h.api.messages[0].id, "latest-a");
    assert.deepEqual(h.api.checkpointIds, ["checkpoint-latest-a"]);
    assert.equal(h.api.activeConversationId, "a");
    assert.equal(h.api.getInputDraft("a"), "draft");
    assert.equal(ctx.fileChangeStatsHydratedRef.current.has("a"), false);
    assert.equal(ref.goalMode, false);
    assert.equal(h.api.conversationVersion, 1);
  });
}

test("回滚重发后新历史没有检查点时清空旧的基线和回滚列表", async (t) => {
  const h = await setup(t);
  await turn(() => h.notify());
  assert.equal(h.api.baselineCheckpointId, "checkpoint-latest-a");
  h.read = () => ({ ...page("resent"), checkpointIds: [] });
  await turn(() => h.notify());
  assert.equal(h.api.messages[0].id, "resent");
  assert.equal(h.api.baselineCheckpointId, undefined);
  assert.deepEqual(h.api.checkpointIds, []);
});

test("仅 ref 变化：首读、失败的流、摘要依次结束，无需新的渲染或通知", async (t) => {
  const h = await setup(t);
  const initial = Promise.withResolvers();
  const stream = Promise.withResolvers();
  const summary = Promise.withResolvers();
  const ref = h.ctx.sessionsRefData.current.get("a");
  ref.streamPromise = stream.promise;
  ref.summaryPromise = summary.promise;
  h.ctx.historyLoadPromisesRef.current.set("a", initial.promise);
  await turn(() => h.notify());
  await turn(() => {
    h.ctx.historyLoadPromisesRef.current.delete("a");
    initial.resolve();
  });
  await turn(() => stream.reject(new Error("synthetic abort")));
  assert.equal(h.reads.length, 0);
  await turn(() => {
    ref.summaryPromise = null;
    summary.resolve();
  });
  assert.equal(h.reads.length, 1);
  assert.equal(h.api.messages[0].id, "latest-a");
});

test("面板冷加载去重并保留缓存命中语义；同步等在途加载完毕再读最新页", async (t) => {
  const h = await setup(t);
  const first = Promise.withResolvers();
  h.read = () => (h.reads.length === 1 ? first.promise : page("new-panel"));
  await turn(() => {
    h.api.pinSessionScope("panel", true);
    void h.api.loadConversationScope("panel");
    void h.api.loadConversationScope("panel");
    h.notify(["panel"]);
  });
  assert.equal(h.reads.length, 1);
  await turn(() => first.resolve(page("old-panel")));
  await turn(() => h.api.loadConversationScope("panel"));
  assert.equal(h.reads.length, 2);
  assert.equal(h.ctx.sessionsRef.current.panel.messages[0].id, "new-panel");
  assert.equal(h.api.readSessionRuntime("panel").goalMode, true);
  assert.equal(h.api.activeConversationId, "a");
  assert.equal(h.api.messages[0].id, "local");
});

test("翻旧页期间等待，翻页失败解锁后补读首页", async (t) => {
  const h = await setup(t);
  const older = Promise.withResolvers();
  h.read = (_, cursor) => (cursor ? older.promise : page("new-page"));
  await turn(() => h.ctx.updateSessionField("a", "hasMoreMessages", true));
  await turn(() => {
    void h.api.loadOlderMessages(8);
    h.notify();
  });
  assert.deepEqual(h.reads, [["a", "100", 8]]);
  await turn(() => older.reject(new Error("older read failed")));
  assert.equal(h.api.messages[0].id, "new-page");
  assert.equal(h.reads.length, 2);
});

test("读取中新通知与聚焦重入不并发，旧结果不提交也不吞掉更新", async (t) => {
  const h = await setup(t);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  h.read = () => (h.reads.length === 1 ? first.promise : second.promise);
  await turn(() => h.notify());
  await turn(() => {
    h.notify();
    h.notify();
    window.dispatchEvent(new Event("focus"));
  });
  assert.equal(h.reads.length, 1);
  await turn(() => first.resolve(page("obsolete")));
  assert.equal(h.reads.length, 2);
  assert.equal(h.api.messages[0].id, "local");
  assert.deepEqual(h.api.checkpointIds, []);
  await turn(() => second.resolve(page("new")));
  await turn(() => window.dispatchEvent(new Event("focus")));
  assert.equal(h.api.messages[0].id, "new");
  assert.equal(h.reads.length, 2);
});

test("读取时本地再次运行，提交时再次暂停均不能误确认或改写检查点", async (t) => {
  const h = await setup(t);
  const slow = Promise.withResolvers();
  h.read = () => (h.reads.length === 1 ? slow.promise : page("fresh"));
  await turn(() => h.notify());
  const ref = h.ctx.sessionsRefData.current.get("a");
  await turn(() => {
    ref.runId++;
    ref.isSending = true;
    slow.resolve(page("obsolete"));
  });
  assert.equal(h.api.messages[0].id, "local");
  ref.isSending = false;
  await turn(() => {
    h.ctx.updateSessionField("a", "isPaused", true);
    window.dispatchEvent(new Event("focus"));
  });
  assert.deepEqual(ref.checkpointIds, []);
  assert.equal(h.api.conversationVersion, 0);
  assert.equal(h.api.messages[0].id, "local");
  await turn(() => h.api.handleResume());
  assert.equal(h.api.messages[0].id, "fresh");
  assert.deepEqual(ref.checkpointIds, ["checkpoint-fresh"]);
});

test("两次提交间仅 ref 忙过一次，下一次空闲提交仍能唤醒", async (t) => {
  const h = await setup(t);
  const slow = Promise.withResolvers();
  h.read = () => (h.reads.length === 1 ? slow.promise : page("current"));
  await turn(() => h.notify());
  const ref = h.ctx.sessionsRefData.current.get("a");
  ref.isSending = true;
  await turn(() => slow.resolve(page("obsolete")));
  assert.equal(h.api.messages[0].id, "local");
  ref.isSending = false;
  await turn(() => h.ctx.updateSessionField("a", "isStreaming", false));
  assert.equal(h.api.messages[0].id, "current");
  assert.equal(h.reads.length, 2);
});

test("冷面板尚无目录镜像时，其他目录的慢读取不阻塞正确目录的新通知", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await setup(t);
  const first = Promise.withResolvers();
  h.read = () =>
    h.reads.length === 1 ? first.promise : page("right-directory");
  await turn(() => {
    h.api.pinSessionScope("cold", true);
    h.notify(["cold"], "other");
  });
  await turn(() => h.notify(["cold"], "D"));
  assert.equal(h.reads.length, 1);
  await turn(() => first.resolve(page("obsolete")));
  assert.equal(h.reads.length, 2);
  assert.equal(
    h.ctx.sessionsRef.current.cold.messages[0].id,
    "right-directory",
  );
  await turn(() => t.mock.timers.tick(60_000));
  assert.equal(h.reads.length, 2);
});

test("读取异常保留标记，有限退避而非永久轮询；聚焦仍可补刷", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await setup(t);
  h.read = async () => {
    throw new Error("temporary");
  };
  await turn(() => h.notify());
  for (let i = 0; i < 6; i++) await turn(() => t.mock.timers.tick(60_000));
  assert.equal(h.reads.length, 4);
  assert.equal(h.api.messages[0].id, "local");
  assert.ok(h.ctx.fileChangeStatsHydratedRef.current.has("a"));
  h.read = () => page("recovered");
  await turn(() => window.dispatchEvent(new Event("focus")));
  assert.equal(h.api.messages[0].id, "recovered");
  assert.equal(h.reads.length, 5);
});

test("切走与后台缓存：忙时保留，闲后淘汰，不跨目录、不抢回视图或清草稿", async (t) => {
  const h = await setup(t);
  const { ctx } = h;
  const slow = Promise.withResolvers();
  h.read = () => slow.promise;
  await turn(() => {
    ctx.ensureSession("b", "D");
    ctx.ensureSession("foreign", "E");
    ctx.ensureSession("bg", "D");
    ctx.updateSessionField("bg", "isAborting", true);
    ctx.saveInputDraft("bg", "unsent");
  });
  await turn(() => h.notify(["a", "bg", "foreign"]));
  await turn(() => ctx.setActiveId("b"));
  await turn(() => slow.resolve(page("too-late")));
  assert.equal(ctx.sessionsRef.current.a, undefined);
  assert.equal(ctx.sessionsRefData.current.has("a"), false);
  assert.ok(ctx.sessionsRef.current.bg);
  await turn(() => ctx.updateSessionField("bg", "isAborting", false));
  assert.equal(ctx.sessionsRef.current.bg, undefined);
  assert.equal(ctx.getInputDraft("bg"), "unsent");
  assert.ok(ctx.sessionsRef.current.foreign);
  assert.equal(h.api.activeConversationId, "b");
  assert.equal(h.reads.length, 1);
});

test("卸载注销通知和重试，迟到读取与摘要不能写回或再次发起读取", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = await setup(t, true);
  const gate = Promise.withResolvers();
  const summary = Promise.withResolvers();
  const { ctx } = h;
  await turn(() => {
    for (const id of ["failed", "blocked"]) {
      ctx.ensureSession(id, "D");
      h.api.pinSessionScope(id, true);
    }
    ctx.sessionsRefData.current.get("blocked").summaryPromise = summary.promise;
  });
  const ref = ctx.sessionsRefData.current.get("a");
  h.read = (id) => {
    if (id === "failed") throw new Error("sync throw");
    return gate.promise;
  };
  await turn(() => h.notify(["a", "failed", "blocked"]));
  assert.equal(h.reads.length, 2);
  await h.unmount();
  await turn(() => {
    gate.resolve(page("late"));
    summary.resolve();
    t.mock.timers.tick(60_000);
    window.dispatchEvent(new Event("focus"));
    h.notify();
  });
  assert.equal(h.reads.length, 2);
  assert.deepEqual(ref.checkpointIds, []);
  assert.ok(ctx.fileChangeStatsHydratedRef.current.has("a"));
});

import type { SyncChange } from "../../../../../shared/privateSync";
import type { ConversationContextValue } from "../utils/conversationTypes";

// 单次通知只做有限次退避；耗尽后保留脏标记，等下一次忙闲变化、聚焦或同步。
const RETRY_DELAYS = [300, 1500, 5000];

type Pending = {
  id: string;
  directoryId: string;
  retries: number;
  timer?: ReturnType<typeof setTimeout>;
};

/** 每个窗口独立持有。ctx 跨渲染稳定，异步边界两侧都查实时状态。 */
export function createPrivateSyncRefresh(
  ctx: ConversationContextValue,
  scopeLoads: Map<string, Promise<void>>,
  reload: (
    id: string,
    directoryId: string,
    canApply: () => boolean,
  ) => Promise<boolean | "foreign">,
  evict: (ids: string[]) => void,
) {
  // 同一目录 + 会话的新通知替换对象本身，旧读取只能确认自己那一版。
  const pending = new Map<string, Pending>();
  const reading = new Set<string>();
  const settled = new WeakMap<Promise<unknown>, boolean>();
  let scheduled = false;
  let disposed = false;

  function wake() {
    if (disposed || scheduled || !pending.size) return;
    scheduled = true;
    queueMicrotask(drain);
  }

  // 摘要等仅改 ref，不一定触发 React 渲染；即使拒绝也要唤醒。失败的流有时
  // 仍留在 ref 里，同一 Promise 只订阅一次，避免反复等待已结束的任务。
  function waiting(
    promise: Promise<unknown> | null | undefined,
    watch: boolean,
  ) {
    if (!promise) return false;
    if (watch && !settled.has(promise)) {
      settled.set(promise, false);
      const done = () => {
        settled.set(promise, true);
        wake();
      };
      void promise.then(done, done);
    }
    return !settled.get(promise);
  }

  function busy(id: string, watch = false) {
    const ref = ctx.sessionsRefData.current.get(id);
    return (
      waiting(ctx.historyLoadPromisesRef.current.get(id), watch) ||
      waiting(scopeLoads.get(id), watch) ||
      waiting(ref?.streamPromise, watch) ||
      waiting(ref?.summaryPromise, watch) ||
      stateBusy(id)
    );
  }

  function stateBusy(id: string) {
    const session = ctx.sessionsRef.current[id];
    return (
      ctx.loadingOlderConversationIdsRef.current.has(id) ||
      session?.isLoadingOlderMessages ||
      session?.isStreaming ||
      session?.isAborting ||
      session?.isPaused ||
      ctx.sessionsRefData.current.get(id)?.isSending ||
      ctx.pauseControllerRef.current.get(id)?.paused ||
      ctx.streamingConversationIds.has(id) ||
      ctx.attentionRequiredConversationIds.has(id) ||
      ctx.pendingToolAuthorizationsBySession[id]?.length ||
      ctx.backgroundCompactingIds.includes(id) ||
      (ctx.isCompacting && ctx.compactingConversationId === id)
    );
  }

  function matches({ id, directoryId }: Pending) {
    const runtimeDir = ctx.sessionsRefData.current.get(id)?.directoryId;
    const cachedDir = ctx.sessionsRef.current[id]?.directoryId;
    return (
      (!runtimeDir || runtimeDir === directoryId) &&
      (!cachedDir || cachedDir === directoryId)
    );
  }

  function visible(id: string) {
    return (
      ctx.activeConversationIdRef.current === id ||
      ctx.pinnedSessionKeysRef.current.has(id)
    );
  }

  async function refresh(key: string, job: Pending) {
    const { id, directoryId } = job;
    const ref = ctx.sessionsRefData.current.get(id);
    const runId = ref?.runId ?? 0;
    const canApply = () => {
      const current = ctx.sessionsRefData.current.get(id);
      return (
        !disposed &&
        pending.get(key) === job &&
        visible(id) &&
        matches(job) &&
        (!ref || current === ref) &&
        (current?.runId ?? 0) === runId &&
        !busy(id)
      );
    };
    reading.add(id);
    let result: boolean | "foreign" = false;
    try {
      result = await reload(id, directoryId, canApply);
    } catch {
      // 读失败不是已刷新。与普通面板的静默失败路径区分开。
    } finally {
      reading.delete(id);
    }
    if (disposed) return;
    if (!canApply()) {
      // 忙态可能只在两次 React 提交之间出现。重新排队用新对象，确保下一次
      // 空闲投影能唤醒；不能替换读取期间已到达的新版本。
      if (pending.get(key) === job) pending.set(key, { ...job });
    } else if (result !== false) {
      pending.delete(key);
      if (result === true) ctx.fileChangeStatsHydratedRef.current.delete(id);
    } else {
      const delay = RETRY_DELAYS[job.retries++];
      if (delay === undefined) return;
      job.timer = setTimeout(() => {
        job.timer = undefined;
        wake();
      }, delay);
    }
    // 释放会话的在途锁后再检查其他通知，不让本次读取吞掉重入。
    wake();
  }

  function drain() {
    scheduled = false;
    if (disposed) return;
    const stale: string[] = [];
    for (const [key, job] of pending) {
      const { id } = job;
      if (reading.has(id)) continue;
      if (!matches(job)) {
        clearTimeout(job.timer);
        pending.delete(key);
      } else if (!busy(id, true)) {
        if (!visible(id)) {
          clearTimeout(job.timer);
          pending.delete(key);
          ctx.fileChangeStatsHydratedRef.current.delete(id);
          stale.push(id);
        } else if (job.timer === undefined) {
          void refresh(key, job);
        }
      }
    }
    if (stale.length) evict(stale);
  }

  return {
    wake,
    // 仅投影 React 状态变化；Promise 的完成由 waiting 单独负责唤醒。
    readyJobs: () => [...pending.values()].filter(({ id }) => !stateBusy(id)),
    notify({ directoryId, conversationIds }: SyncChange) {
      if (disposed) return;
      for (const id of conversationIds) {
        const key = JSON.stringify([directoryId, id]);
        clearTimeout(pending.get(key)?.timer);
        pending.set(key, { id, directoryId, retries: 0 });
      }
      wake();
    },
    dispose() {
      disposed = true;
      for (const job of pending.values()) clearTimeout(job.timer);
      pending.clear();
      reading.clear();
    },
  };
}

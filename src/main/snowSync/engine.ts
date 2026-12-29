import { randomUUID } from "node:crypto";
import { connect, validate, type SyncConfig } from "./transport.ts";
import {
  advance,
  baseline,
  hash,
  localStore,
  type History,
  type Link,
} from "./storage.ts";

export async function synchronize(
  config: SyncConfig,
  path: string,
  busy: (cid: string) => boolean = () => false,
) {
  const settings = validate(config);
  const remote = await connect(settings);
  const db = localStore(path);
  const stats = {
    pushed: 0,
    pulled: 0,
    branches: 0,
    skipped: 0,
    changed: [] as string[],
  };
  async function push(l: Link, h: History) {
    if (!h.messages.length || hash(h) === l.digest) return;
    if (busy(l.cid)) {
      stats.skipped++;
      return;
    }
    const next = advance(l, h);
    const event = {
      base: l.digest,
      title: h.title,
      summary: h.summary,
      created_at: h.created_at,
      messages: h.messages.slice(l.count),
      digest: next.digest,
    };
    await remote.push(
      l.project + "/" + l.thread + "/" + next.rev,
      JSON.stringify(event),
    );
    db.save(next);
    stats.pushed++;
  }
  async function download(link: Link, head: number, base?: History) {
    let h = base;
    while (link.rev < head) {
      const event = await remote.pull(
        link.project + "/" + link.thread + "/" + (link.rev + 1),
      );
      if (event.base !== link.digest || !Array.isArray(event.messages))
        throw Error("History chain mismatch");
      h = {
        title: event.title,
        summary: event.summary,
        created_at: event.created_at,
        messages: (h?.messages ?? []).concat(event.messages),
      };
      link = advance(link, h);
      if (link.digest !== event.digest)
        throw Error("History checksum mismatch");
    }
    if (!h) throw Error("Missing history");
    return { link, h };
  }
  try {
    for (const { directoryId: dir, alias } of settings.projects) {
      const project = remote.project(alias);
      const heads = await remote.heads(project);
      const links = db.links(project, dir);
      const known = new Set(links.map((l) => l.thread));
      for (const thread of heads.keys()) {
        if (!known.has(thread))
          links.push(baseline(project, "conv-" + randomUUID(), thread));
      }
      for (const l of links) {
        if (busy(l.cid)) {
          stats.skipped++;
          continue;
        }
        const fresh = !known.has(l.thread);
        const local = fresh ? undefined : db.read(dir, l.cid);
        if (!fresh && !local) {
          stats.skipped++;
          continue;
        }
        let head = heads.get(l.thread) ?? 0;
        if (head < l.rev) throw Error("Server history regressed");
        if (!fresh && head === l.rev && local) {
          if (hash(local.messages.slice(0, l.count)) !== l.prefix) {
            // Edits/rollback are not appends. Retire the mapping and never replay the old tail.
            const branch = baseline(project, l.cid);
            db.tx(() => {
              db.save({ ...l, cid: "retired-" + randomUUID() });
              db.save(branch);
            });
            stats.branches++;
            await push(branch, local);
            continue;
          }
          try {
            await push(l, local);
            continue;
          } catch (error) {
            // Another machine won the same append. Reconcile in this pass.
            if (
              !(error instanceof Error) ||
              error.message !== "Snow Sync HTTP 409"
            )
              throw error;
            head = (await remote.heads(project)).get(l.thread) ?? 0;
            if (head <= l.rev) throw error;
          }
        }
        const dirty = !!local && hash(local) !== l.digest;
        const received = dirty
          ? await download(
              baseline(project, "conv-" + randomUUID(), l.thread),
              head,
            )
          : await download(l, head, local);
        const { link, h } = received;
        const branch = db.tx(() => {
          // Never hold a database lock during a request. Recheck after the network round trip.
          if (
            busy(l.cid) ||
            (!fresh && hash(db.read(dir, l.cid) ?? null) !== hash(local))
          ) {
            stats.skipped++;
            return;
          }
          if (
            local &&
            link.digest ===
              hash({ ...local, messages: local.messages.slice(0, link.count) })
          ) {
            // An acknowledged prefix may have been followed by more offline turns.
            const resumed = { ...link, cid: l.cid };
            db.save(resumed);
            return resumed;
          }
          db.append(dir, link, h, dirty ? 0 : l.count, fresh || dirty);
          if (busy(l.cid)) throw Error("Conversation became busy");
          stats.pulled++;
          stats.changed.push(link.cid);
          if (dirty && local) {
            const branch = baseline(project, l.cid);
            db.save(branch);
            db.markBranch(l.cid);
            stats.branches++;
            stats.changed.push(l.cid);
            return branch;
          }
        });
        if (branch) {
          const current = db.read(dir, branch.cid);
          if (
            current &&
            hash(current.messages.slice(0, branch.count)) === branch.prefix
          )
            await push(branch, current);
        }
      }
    }
    return stats;
  } finally {
    db.close();
  }
}

//! Opt-in, local history projection. No run, tool, checkpoint or profile services are invoked.
//! The main process owns transport/encryption. A stream is bound to one registered local project;
//! its link deliberately outlives the conversation (including moves to the cold archive).

use std::{collections::HashSet, path::Path};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{database, services::chat_conversations::ContextFoldMeta};

#[cfg(test)]
mod tests;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    project: String,
    directory_id: String,
    binding: Option<String>,
    #[serde(flatten)]
    action: Action,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Action {
    Check {},
    List {},
    Export {
        id: String,
    },
    Ack {
        id: String,
        version: i64,
        stamp: Stamp,
    },
    Apply {
        id: String,
        version: i64,
        delta: Delta,
    },
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Meta {
    title: String,
    summary: String,
    pinned: bool,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fold {
    seq: i64,
    tier: i64,
    start_index: usize,
    end_index: usize,
}

// Keep provider block and tool JSON as strings: JS must not reorder signed blocks or round numbers.
#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Message {
    role: String,
    origin: String,
    status: String,
    content: String,
    response_id: String,
    thinking: String,
    thinking_blocks_json: String,
    content_blocks_json: String,
    tool_calls_json: String,
    tool_corrections_json: String,
    tool_results_json: Option<String>,
    context_fold: Option<Fold>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Delta {
    base: String,
    offset: usize,
    // In a full revision, only these leading rows still have the original local identities.
    retain: usize,
    meta: Meta,
    rows: Vec<Message>,
    checksum: String,
}

#[derive(Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stamp {
    generation: i64,
    count: usize,
    rows_hash: String,
    digest: String,
    checksum: String,
}

struct Link {
    cid: String,
    version: i64,
    generation: i64,
    dirty: bool,
    count: usize,
    rows_hash: String,
    digest: String,
    tail: String,
    invalidated: bool,
    shifted: Option<String>,
    pending: String,
    pending_tail: String,
    checksum: String,
}

fn check(condition: bool, reason: &'static str) -> Result<()> {
    if condition {
        Ok(())
    } else {
        Err(reason.into())
    }
}

fn is_hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn hash(value: impl Serialize) -> Result<String> {
    let mut hasher = blake3::Hasher::new();
    serde_json::to_writer(&mut hasher, &value)?;
    Ok(hasher.finalize().to_hex().to_string())
}

impl Delta {
    // Bind even the first event to the requested stream. This is a consistency check, not a MAC.
    fn checksum(&self, project: &str, id: &str, version: i64) -> Result<String> {
        hash((
            project,
            id,
            version,
            &self.base,
            self.offset,
            self.retain,
            &self.meta,
            &self.rows,
        ))
    }

    fn hash_rows(rows: &[Message], mut state: String) -> Result<String> {
        for row in rows {
            state = hash((&state, row))?;
        }
        Ok(state)
    }

    fn stamp(&self, link: &Link) -> Result<Stamp> {
        let initial = if self.offset == 0 {
            String::new()
        } else {
            link.rows_hash.clone()
        };
        let rows_hash = Self::hash_rows(&self.rows, initial)?;
        let count = self
            .offset
            .checked_add(self.rows.len())
            .ok_or("Invalid row count")?;
        Ok(Stamp {
            generation: link.generation,
            count,
            digest: hash((&self.meta, count, &rows_hash))?,
            rows_hash,
            checksum: self.checksum.clone(),
        })
    }
}

pub fn private_sync_store(request_json: String) -> napi::Result<String> {
    store_at(&crate::ensure_database_file()?, &request_json)
        .map_err(|error| napi::Error::from_reason(format!("Private sync: {error}")))
}

// The workspace row survives a move, unlike its path. Merging into this directory
// or undoing a move must invalidate the old grant even if the row id did not change.
fn project_binding(db: &Connection, project: &str, directory: &str) -> Result<String> {
    let (id, path, moves, undos): (String, String, i64, i64) = db.query_row(
        "SELECT id, path,
            (SELECT count(*) FROM workspace_directory_relinks WHERE old_directory_id=?1 OR new_directory_id=?1),
            (SELECT count(undone_at) FROM workspace_directory_relinks WHERE old_directory_id=?1 OR new_directory_id=?1)
         FROM workspace_directories WHERE directory_id=?1 AND kind='local' AND path_state IN ('','ok','unknown')",
        [directory], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).optional()?.ok_or("Unregistered local directory")?;
    check(!id.is_empty() && !path.is_empty(), "Invalid workspace")?;
    hash((project, directory, id, path, moves, undos))
}

// Saving settings must not register a stream, create tables or replace an existing mapping.
fn check_mapping(db: &Connection, project: &str, directory: &str) -> Result<String> {
    let binding = project_binding(db, project, directory)?;
    let initialized: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='private_sync_projects')",
        [], |r| r.get(0),
    )?;
    let conflict = initialized && db.query_row(
        "SELECT EXISTS(SELECT 1 FROM private_sync_projects
           WHERE (project=?1 AND directory_id<>?2) OR (directory_id=?2 AND project<>?1))
         OR EXISTS(SELECT 1 FROM private_sync_links l JOIN chat_conversations c USING(conversation_id)
           WHERE (l.project=?1 AND c.directory_id<>?2) OR (c.directory_id=?2 AND l.project<>?1))",
        params![project, directory], |r| r.get::<_,bool>(0),
    )?;
    Ok(json!({"binding":binding,"conflict":conflict}).to_string())
}

fn store_at(path: &Path, request_json: &str) -> Result<String> {
    let Request {
        project,
        directory_id,
        binding,
        action,
    } = serde_json::from_str(request_json).map_err(|_| "Invalid private sync request")?;
    check(is_hash(&project), "Invalid project")?;
    check(
        directory_id
            .strip_prefix("local:")
            .is_some_and(|p| !p.trim().is_empty() && p.trim() == p && !p.contains('\0')),
        "Expected a local directory",
    )?;
    if let Action::Export { id } | Action::Ack { id, .. } | Action::Apply { id, .. } = &action {
        check(
            Uuid::parse_str(id).is_ok_and(|uuid| {
                uuid.to_string() == *id
                    && uuid.get_version_num() == 4
                    && uuid.as_bytes()[8] & 0xc0 == 0x80
            }),
            "Invalid stream id",
        )?;
    }
    if let Action::Ack { version, .. } | Action::Apply { version, .. } = &action {
        check((1..=MAX_SAFE_INTEGER).contains(version), "Invalid version")?;
    }
    if matches!(action, Action::Check {}) {
        let mut db = database::open_connection(path)?;
        let tx = db.transaction()?;
        // Revalidate an existing grant just before POST without scanning the
        // project's links again for every outgoing conversation.
        if let Some(expected) = binding {
            let current = project_binding(&tx, &project, &directory_id)?;
            return Ok(json!({"valid":current == expected}).to_string());
        }
        return check_mapping(&tx, &project, &directory_id);
    }
    database::with_write_lock(|| {
        let mut db = database::open_connection(path)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let expected = project_binding(&tx, &project, &directory_id)?;
        check(
            binding.as_ref() == Some(&expected),
            "Workspace identity changed",
        )?;
        ensure_links(&tx)?;
        tx.execute(
            "INSERT OR IGNORE INTO private_sync_projects(project,directory_id) VALUES (?1,?2)",
            params![project, directory_id],
        )?;
        check(tx.query_row("SELECT EXISTS(SELECT 1 FROM private_sync_projects WHERE project=?1 AND directory_id=?2)",params![project,directory_id], |r| r.get(0))?, "Project mapping mismatch")?;
        let result = match action {
            Action::Check {} => unreachable!(),
            Action::List {} => list(&tx, &project, &directory_id)?,
            Action::Export { id } => export(&tx, &project, &directory_id, &id)?,
            Action::Ack { id, version, stamp } => {
                let link = get_link(&tx, &project, &id)?.ok_or("Unknown stream")?;
                check(
                    link.version + 1 == version && link.pending == serde_json::to_string(&stamp)?,
                    "Invalid or stale acknowledgement",
                )?;
                finish(&tx, &id, version, &stamp, &link.pending_tail, true)?;
                json!({"ok":true}).to_string()
            }
            Action::Apply { id, version, delta } => {
                apply(&tx, &project, &directory_id, &id, version, delta)?
            }
        };
        tx.commit()?;
        Ok(result)
    })
}

// A monotonically increasing generation distinguishes post-export edits from the snapshot being
// acknowledged. Watch BOTH tails: a correction may target a newly exported row before its ACK.
fn ensure_links(db: &Connection) -> Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS private_sync_projects(
             project TEXT PRIMARY KEY NOT NULL, directory_id TEXT NOT NULL UNIQUE
         );
         CREATE TABLE IF NOT EXISTS private_sync_links(
             id TEXT PRIMARY KEY NOT NULL, project TEXT NOT NULL REFERENCES private_sync_projects(project),
             conversation_id TEXT NOT NULL UNIQUE, version INTEGER NOT NULL DEFAULT 0,
             generation INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 1,
             count INTEGER NOT NULL DEFAULT 0, rows_hash TEXT NOT NULL DEFAULT '', digest TEXT NOT NULL DEFAULT '',
             tail TEXT NOT NULL DEFAULT '', invalidated INTEGER NOT NULL DEFAULT 0, shifted TEXT,
             pending TEXT NOT NULL DEFAULT '', pending_tail TEXT NOT NULL DEFAULT '', checksum TEXT NOT NULL DEFAULT ''
         );
         CREATE INDEX IF NOT EXISTS private_sync_by_project ON private_sync_links(project);
         CREATE TRIGGER IF NOT EXISTS private_sync_meta AFTER UPDATE OF title,summary,status,directory_id ON chat_conversations
         WHEN OLD.title IS NOT NEW.title OR OLD.summary IS NOT NEW.summary OR OLD.status IS NOT NEW.status OR OLD.directory_id IS NOT NEW.directory_id
         BEGIN
             UPDATE private_sync_links SET generation=generation+1, dirty=1 WHERE conversation_id=OLD.conversation_id;
         END;"
    )?;
    // Track the earliest structural change separately from field corrections. SQLite also fires
    // UPDATE when an asynchronous compaction boundary is moved to its reserved row id.
    for (event, key, structural, owner) in [
        (
            "INSERT",
            "NEW.id",
            "1",
            "conversation_id=NEW.conversation_id",
        ),
        (
            "DELETE",
            "OLD.id",
            "1",
            "conversation_id=OLD.conversation_id",
        ),
        (
            "UPDATE",
            "min(OLD.id,NEW.id)",
            "OLD.id<>NEW.id OR OLD.conversation_id<>NEW.conversation_id",
            "conversation_id IN (OLD.conversation_id,NEW.conversation_id)",
        ),
    ] {
        // A checkpoint, token counter or ordinary model raw_json update still advances
        // generation, but cannot invalidate the projected prefix or force a full upload.
        let changed = if event == "UPDATE" {
            "OLD.id<>NEW.id OR OLD.conversation_id<>NEW.conversation_id
             OR OLD.role<>NEW.role OR OLD.origin<>NEW.origin OR OLD.status<>NEW.status
             OR OLD.content<>NEW.content OR OLD.response_id<>NEW.response_id OR OLD.thinking<>NEW.thinking
             OR OLD.thinking_blocks_json<>NEW.thinking_blocks_json OR OLD.content_blocks_json<>NEW.content_blocks_json
             OR OLD.tool_calls_json<>NEW.tool_calls_json OR OLD.tool_corrections_json<>NEW.tool_corrections_json
             OR ((NEW.role='tool' OR NEW.status='context_compaction') AND OLD.raw_json<>NEW.raw_json)"
        } else {
            "1"
        };
        db.execute_batch(&format!(
            "CREATE TRIGGER IF NOT EXISTS private_sync_{event} AFTER {event} ON chat_messages
             BEGIN
                 UPDATE private_sync_links SET generation=generation+1, dirty=1,
                   invalidated=CASE WHEN {key}<=max(tail,pending_tail) AND ({changed}) THEN generation+1 ELSE invalidated END,
                   shifted=CASE WHEN ({structural}) AND {key}<=max(tail,pending_tail)
                           THEN min(coalesce(shifted,{key}),{key}) ELSE shifted END
                 WHERE {owner};
             END;"
        ))?;
    }
    Ok(())
}

const MAIN: &str = "c.status IN ('active','pin')
    AND NOT EXISTS(SELECT 1 FROM deleted_conversations d WHERE d.conversation_id=c.conversation_id)
    AND NOT EXISTS(SELECT 1 FROM sub_agent_sessions s WHERE s.conversation_id=c.conversation_id)
    AND NOT EXISTS(SELECT 1 FROM workflow_node_sessions w WHERE w.conversation_id=c.conversation_id)";

fn list(db: &Connection, project: &str, directory: &str) -> Result<String> {
    let new = db.prepare(&format!(
        "SELECT c.conversation_id FROM chat_conversations c WHERE c.directory_id=?1 AND {MAIN}
          AND NOT EXISTS(SELECT 1 FROM private_sync_links l WHERE l.conversation_id=c.conversation_id)
          AND EXISTS(SELECT 1 FROM chat_messages m WHERE m.conversation_id=c.conversation_id)"))?
        .query_map([directory], |row| row.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for cid in new {
        add_link(db, project, &Uuid::new_v4().to_string(), &cid)?;
    }
    let items = db.prepare(&format!(
        "SELECT l.id,l.conversation_id,l.version,l.dirty,c.conversation_id IS NULL
           FROM private_sync_links l LEFT JOIN chat_conversations c
             ON c.conversation_id=l.conversation_id AND c.directory_id=?2 AND {MAIN}
          WHERE l.project=?1 ORDER BY l.rowid"))?
        .query_map(params![project,directory], |r| {
            let missing = r.get::<_,bool>(4)?;
            Ok(json!({"id":r.get::<_,String>(0)?, "conversationId":r.get::<_,String>(1)?,
                "version":r.get::<_,i64>(2)?, "dirty":!missing && r.get::<_,bool>(3)?, "missing":missing}))
        })?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!({"items":items}).to_string())
}

fn add_link(db: &Connection, project: &str, id: &str, cid: &str) -> Result<()> {
    db.execute(
        "INSERT INTO private_sync_links(id,project,conversation_id) VALUES (?1,?2,?3)",
        params![id, project, cid],
    )?;
    Ok(())
}

fn get_link(db: &Connection, project: &str, id: &str) -> Result<Option<Link>> {
    let found = db.query_row(
        "SELECT project,conversation_id,version,generation,dirty,count,rows_hash,digest,tail,invalidated,shifted,pending,pending_tail,checksum
           FROM private_sync_links WHERE id=?1", [id], |r| {
            Ok((r.get::<_,String>(0)?, Link {
                cid:r.get(1)?, version:r.get(2)?, generation:r.get(3)?, dirty:r.get(4)?, count:r.get(5)?,
                rows_hash:r.get(6)?, digest:r.get(7)?, tail:r.get(8)?, invalidated:r.get::<_,i64>(9)? != 0,
                shifted:r.get(10)?, pending:r.get(11)?, pending_tail:r.get(12)?, checksum:r.get(13)?,
            }))
        }).optional()?;
    match found {
        Some((owner, link)) => {
            check(owner == project, "Stream belongs to another project")?;
            Ok(Some(link))
        }
        None => Ok(None),
    }
}

fn metadata(db: &Connection, directory: &str, cid: &str) -> Result<Option<Meta>> {
    Ok(db.query_row(&format!(
        "SELECT title,summary,status='pin' FROM chat_conversations c WHERE c.directory_id=?1 AND c.conversation_id=?2 AND {MAIN}"),
        params![directory,cid], |r| Ok(Meta{title:r.get(0)?,summary:r.get(1)?,pinned:r.get(2)?})).optional()?)
}

fn finish(
    db: &Connection,
    id: &str,
    version: i64,
    stamp: &Stamp,
    tail: &str,
    ack: bool,
) -> Result<()> {
    // For an incoming transaction its own triggers are accounted for. For ACK keep any later edits.
    db.execute("UPDATE private_sync_links SET version=?2,count=?3,rows_hash=?4,digest=?5,tail=?6,checksum=?7,
                dirty=(?8 AND generation<>?9), invalidated=CASE WHEN ?8 AND invalidated>?9 THEN invalidated ELSE 0 END,
                shifted=CASE WHEN ?8 AND invalidated>?9 THEN shifted END, pending='',pending_tail='' WHERE id=?1",
        params![id,version,stamp.count,stamp.rows_hash,stamp.digest,tail,stamp.checksum,ack,stamp.generation])?;
    Ok(())
}

fn fork(db: &Connection, link: &Link) -> Result<()> {
    // Keep the actual local row, all messages, checkpoints and bindings. Never clone runtime state.
    db.execute("UPDATE chat_conversations SET title=title || '（本地分支）',updated_at=datetime('now','localtime') WHERE conversation_id=?1",[&link.cid])?;
    db.execute("UPDATE private_sync_links SET id=?2,version=0,dirty=1,count=0,rows_hash='',digest='',tail='',
                invalidated=0,shifted=NULL,pending='',pending_tail='',checksum='' WHERE conversation_id=?1",
        params![link.cid,Uuid::new_v4().to_string()])?;
    Ok(())
}

// Fold coordinates are inclusive, zero-based positions in the *whole* stream. The covering
// (conversation_id,id) index lets a new fold reference old rows without loading their contents.
fn project_fold(db: &Connection, cid: &str, meta: ContextFoldMeta) -> Result<Fold> {
    let (start, end): (usize, usize) = db.query_row(
        "SELECT (SELECT count(*) FROM chat_messages WHERE conversation_id=?1 AND id<?2),
                (SELECT count(*) FROM chat_messages WHERE conversation_id=?1 AND id<=?3)",
        params![cid, meta.start_id, meta.end_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    check(start < end, "Empty context fold")?;
    Ok(Fold {
        seq: meta.seq,
        tier: meta.tier,
        start_index: start,
        end_index: end - 1,
    })
}

struct Snapshot {
    delta: Delta,
    ids: Vec<String>,
}

impl Snapshot {
    fn tail<'a>(&'a self, link: &'a Link) -> &'a str {
        self.ids
            .last()
            .map(String::as_str)
            .unwrap_or(if self.delta.offset == 0 {
                ""
            } else {
                &link.tail
            })
    }
}

fn snapshot(db: &Connection, link: &Link, meta: Meta, full: bool) -> Result<Snapshot> {
    let (offset, after) = if full {
        (0, "")
    } else {
        (link.count, link.tail.as_str())
    };
    let mut statement = db.prepare(
        "SELECT id,role,origin,status,content,response_id,thinking,thinking_blocks_json,content_blocks_json,
                tool_calls_json,tool_corrections_json,
                CASE WHEN role='tool' OR status='context_compaction' THEN raw_json ELSE '{}' END
           FROM chat_messages WHERE conversation_id=?1 AND id>?2 ORDER BY id")?;
    let mut query = statement.query(params![link.cid, after])?;
    let mut ids = Vec::new();
    let mut rows = Vec::new();
    while let Some(r) = query.next()? {
        ids.push(r.get::<_, String>(0)?);
        let role: String = r.get(1)?;
        let status: String = r.get(3)?;
        let raw: String = r.get(11)?;
        let context_fold = if status == "context_compaction" {
            ContextFoldMeta::parse(&raw)
                .map(|m| project_fold(db, &link.cid, m))
                .transpose()?
        } else {
            None
        };
        let tool_results_json = (role == "tool" && !raw.is_empty() && raw != "{}").then_some(raw);
        let field = |i: usize, default: &str| -> rusqlite::Result<String> {
            let text = r.get::<_, String>(i)?;
            Ok(if text.is_empty() {
                default.to_string()
            } else {
                text
            })
        };
        rows.push(Message {
            role,
            origin: r.get(2)?,
            status,
            content: r.get(4)?,
            response_id: r.get(5)?,
            thinking: r.get(6)?,
            thinking_blocks_json: field(7, "[]")?,
            content_blocks_json: field(8, "[]")?,
            tool_calls_json: field(9, "[]")?,
            tool_corrections_json: field(10, "{}")?,
            tool_results_json,
            context_fold,
        });
    }
    let retain = if full {
        ids.partition_point(|key| key <= &link.tail)
    } else {
        offset
    };
    Ok(Snapshot {
        ids,
        delta: Delta {
            base: link.digest.clone(),
            offset,
            retain,
            meta,
            rows,
            checksum: link.checksum.clone(),
        },
    })
}

fn call_id(value: &Value) -> Option<&str> {
    ["call_id", "callId", "id"]
        .iter()
        .find_map(|key| value.get(*key)?.as_str().filter(|id| !id.is_empty()))
}

fn objects(raw: &str) -> Result<Vec<Value>> {
    let values: Vec<Value> = serde_json::from_str(raw).map_err(|_| "Invalid history array")?;
    check(
        values.iter().all(Value::is_object),
        "Expected history objects",
    )?;
    Ok(values)
}

// A delta never ends with an executable tool request. An ID-less Gemini call must be paired by
// name, and a partial parallel tool result is not enough. No results are synthesized on import.
fn ready(delta: &Delta) -> Result<bool> {
    let mut pending = HashSet::new();
    let mut unnamed = Vec::new();
    let total = delta
        .offset
        .checked_add(delta.rows.len())
        .ok_or("Invalid row count")?;
    check(
        total > 0
            && total <= i32::MAX as usize
            && delta.retain <= total
            && (delta.offset == 0 || delta.retain == delta.offset),
        "Invalid history bounds",
    )?;
    for (i, m) in delta.rows.iter().enumerate() {
        let assistant = m.role == "assistant";
        check(
            matches!(m.role.as_str(), "assistant" | "user" | "tool")
                && matches!(m.origin.as_str(), "user" | "internal" | "unknown"),
            "Invalid history role or origin",
        )?;
        check(
            matches!(
                m.status.as_str(),
                "sent"
                    | "completed"
                    | "error"
                    | "failed"
                    | "cancelled"
                    | "canceled"
                    | "interrupted"
                    | "incomplete"
                    | "context_compaction"
                    | "tool_calls"
                    | "tool_use"
                    | "function_call"
                    | "length"
                    | "content_filter"
                    | "max_tokens"
                    | "stop_sequence"
                    | "refusal"
                    | "safety"
                    | "recitation"
                    | "other"
            ),
            "Invalid history status",
        )?;
        if m.status == "context_compaction" {
            check(
                m.role == "user" && !m.content.trim().is_empty(),
                "Invalid compaction boundary",
            )?;
        }
        if let Some(f) = &m.context_fold {
            check(
                m.status == "context_compaction"
                    && (1..=MAX_SAFE_INTEGER).contains(&f.seq)
                    && (1..=3).contains(&f.tier)
                    && f.start_index <= f.end_index
                    && f.end_index < delta.offset + i,
                "Invalid context fold",
            )?;
        }
        if !assistant {
            check(
                m.thinking.is_empty()
                    && m.thinking_blocks_json == "[]"
                    && m.content_blocks_json == "[]"
                    && m.tool_calls_json == "[]"
                    && m.tool_corrections_json == "{}",
                "Unexpected assistant fields",
            )?;
        } else {
            let corrections: Value = serde_json::from_str(&m.tool_corrections_json)
                .map_err(|_| "Invalid tool corrections")?;
            check(
                corrections
                    .as_object()
                    .is_some_and(|map| map.values().all(Value::is_object)),
                "Invalid tool corrections",
            )?;
            let calls = objects(&m.tool_calls_json)?;
            if calls.is_empty()
                && matches!(
                    m.status.as_str(),
                    "tool_calls" | "tool_use" | "function_call"
                )
            {
                return Ok(false);
            }
            // Never let another batch's abort/result settle a previous incomplete batch.
            if !calls.is_empty() && (!pending.is_empty() || !unnamed.is_empty()) {
                return Ok(false);
            }
            for call in &calls {
                let function = ["function", "functionCall", "function_call"]
                    .iter()
                    .find_map(|k| call.get(*k))
                    .unwrap_or(call);
                if let Some(id) = call_id(call).or_else(|| call_id(function)) {
                    if !pending.insert(id.to_string()) {
                        return Ok(false);
                    }
                } else if let Some(name) = function["name"].as_str().filter(|s| !s.is_empty()) {
                    unnamed.push(name.to_string());
                } else {
                    return Ok(false);
                }
            }
            for block in objects(&m.content_blocks_json)?
                .iter()
                .chain(objects(&m.thinking_blocks_json)?.iter())
            {
                if block["type"] == "tool_use"
                    && !call_id(block).is_some_and(|id| pending.contains(id))
                {
                    return Ok(false);
                }
                if (block.get("functionCall").is_some() || block["type"] == "function_call")
                    && calls.is_empty()
                {
                    return Ok(false);
                }
            }
        }
        if let Some(raw) = &m.tool_results_json {
            // Context loading filters out empty tool rows. Such a row must not close a call.
            check(
                m.role == "tool" && !m.content.is_empty(),
                "Unexpected tool result",
            )?;
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct ToolResult {
                name: String,
                #[serde(alias = "call_id")]
                call_id: String,
                result: Value,
                #[serde(rename = "corrected")]
                _corrected: Option<bool>,
            }
            let results: Vec<ToolResult> =
                serde_json::from_str(raw).map_err(|_| "Invalid tool results")?;
            for result in results {
                check(
                    !result.name.trim().is_empty() && !result.result.is_null(),
                    "Invalid tool result",
                )?;
                if !pending.remove(&result.call_id) {
                    if let Some(i) = unnamed.iter().position(|n| n == &result.name) {
                        unnamed.swap_remove(i);
                    }
                }
            }
        } else if m.role == "tool" {
            // The host persists a terminal hook abort immediately after its assistant
            // batch, without raw_json. A user message or text embedded in a result is not one.
            if m.origin == "internal"
                && m.status == "sent"
                && (m.content == "[Hook Abort]" || m.content.starts_with("[Hook Abort] "))
                && i > 0
                && delta.rows[i - 1].role == "assistant"
                && delta.rows[i - 1].tool_calls_json != "[]"
            {
                pending.clear();
                unnamed.clear();
                continue;
            }
            // append_tool_message may persist a final denial as framed text without raw_json.
            for part in m
                .content
                .strip_prefix("[Tool: ")
                .into_iter()
                .flat_map(|s| s.split("\n\n[Tool: "))
            {
                let Some((header, result)) = part.split_once("]\n") else {
                    continue;
                };
                if result.trim().is_empty() {
                    continue;
                }
                if let Some((_, id)) = header.split_once('#') {
                    pending.remove(id);
                } else if let Some(pos) = unnamed.iter().position(|name| name == header) {
                    unnamed.swap_remove(pos);
                }
            }
        }
    }
    Ok(pending.is_empty() && unnamed.is_empty())
}

fn export(db: &Connection, project: &str, directory: &str, id: &str) -> Result<String> {
    let link = get_link(db, project, id)?.ok_or("Unknown stream")?;
    let version = link.version;
    let skip = || Ok(json!({"version":version,"delta":null}).to_string());
    if !link.dirty {
        return skip();
    }
    let Some(meta) = metadata(db, directory, &link.cid)? else {
        return skip();
    };
    let mut local = snapshot(db, &link, meta, link.invalidated)?;
    // Cold archive removes and restores the same rows. Only reuse an acknowledged
    // prefix if its length, tail AND complete projection match; otherwise keep
    // the conservative split for genuine middle edits.
    let shifted = link
        .shifted
        .as_ref()
        .is_some_and(|first| local.ids.iter().any(|k| k >= first && k <= &link.tail));
    if shifted
        && link.count > 0
        && local.delta.retain == link.count
        && local.ids.get(link.count - 1) == Some(&link.tail)
        && Delta::hash_rows(&local.delta.rows[..link.count], String::new())? == link.rows_hash
    {
        local.delta.offset = link.count;
        local.delta.rows.drain(..link.count);
        local.ids.drain(..link.count);
    }
    if !matches!(ready(&local.delta), Ok(true)) {
        return skip();
    }
    if shifted && local.delta.offset == 0 {
        fork(db, &link)?;
        return Ok(json!({"version":version,"delta":null,"forked":true}).to_string());
    }
    let mut stamp = local.delta.stamp(&link)?;
    if stamp.digest == link.digest && local.delta.retain == link.count {
        finish(db, id, version, &stamp, local.tail(&link), false)?;
        return skip();
    }
    check(version < MAX_SAFE_INTEGER, "Version limit reached")?;
    local.delta.checksum = local.delta.checksum(project, id, version + 1)?;
    stamp.checksum.clone_from(&local.delta.checksum);
    db.execute(
        "UPDATE private_sync_links SET pending=?2,pending_tail=?3 WHERE id=?1",
        params![id, serde_json::to_string(&stamp)?, local.tail(&link)],
    )?;
    #[derive(Serialize)]
    struct Export {
        version: i64,
        delta: Delta,
        stamp: Stamp,
    }
    Ok(serde_json::to_string(&Export {
        version,
        delta: local.delta,
        stamp,
    })?)
}

fn apply(
    db: &Connection,
    project: &str,
    directory: &str,
    id: &str,
    version: i64,
    delta: Delta,
) -> Result<String> {
    check(ready(&delta)?, "Incomplete tool exchange")?;
    check(
        delta.checksum == delta.checksum(project, id, version)?,
        "Invalid stream event",
    )?;
    check(
        if version == 1 {
            delta.base.is_empty() && delta.offset == 0 && delta.retain == 0
        } else {
            is_hash(&delta.base)
        },
        "Invalid history base",
    )?;
    let (link, fresh) = match get_link(db, project, id)? {
        Some(link) => (link, false),
        None => {
            check(version == 1, "Replay stream from version 1")?;
            let cid = format!("conv-{}", database::create_snowflake_id());
            db.execute("INSERT INTO chat_conversations(id,conversation_id,directory_id,api_profile_name,last_response_id) VALUES (?1,?2,?3,'','')",
                params![database::create_snowflake_id(),cid,directory])?;
            add_link(db, project, id, &cid)?;
            (get_link(db, project, id)?.ok_or("Missing new link")?, true)
        }
    };
    let response =
        |status: &str| Ok(json!({"status":status,"conversationId":link.cid}).to_string());
    let Some(meta) = metadata(db, directory, &link.cid)? else {
        return response("missing");
    };
    if version <= link.version {
        check(
            version < link.version || delta.checksum == link.checksum,
            "Conflicting duplicate event",
        )?;
        return response("identical");
    }
    check(
        version == link.version + 1
            && delta.base == link.digest
            && delta.retain <= link.count
            && (delta.offset == 0 || delta.offset == link.count),
        "Stream version or prefix mismatch",
    )?;
    let stamp = delta.stamp(&link)?;
    if !link.pending.is_empty() {
        let sent: Stamp = serde_json::from_str(&link.pending)?;
        if sent.checksum == delta.checksum {
            // Upload succeeded but its ACK was lost. Later local writes must still be exported.
            finish(db, id, version, &sent, &link.pending_tail, true)?;
            return response("identical");
        }
    }
    let mut prior = None;
    if !fresh && (link.dirty || delta.offset == 0) {
        // Destructive revisions always verify the complete old digest, even on a clean link.
        let local = snapshot(db, &link, meta, link.invalidated || delta.offset == 0)?;
        let digest = local.delta.stamp(&link)?.digest;
        if digest == stamp.digest && delta.retain == link.count {
            finish(db, id, version, &stamp, local.tail(&link), false)?;
            return response("identical");
        }
        if digest != link.digest {
            fork(db, &link)?;
            return response("forked");
        }
        prior = Some(local);
    }
    let tail = write_history(db, &link, &delta, prior)?;
    finish(db, id, version, &stamp, &tail, false)?;
    response("applied")
}

fn write_history(
    db: &Connection,
    link: &Link,
    delta: &Delta,
    prior: Option<Snapshot>,
) -> Result<String> {
    let cid = &link.cid;
    let mut ids = Vec::new();
    let mut old = Vec::new();
    let mut tail = link.tail.clone();
    if delta.offset == 0 {
        if let Some(local) = prior {
            old = local.delta.rows;
            ids = local.ids;
        }
        check(ids.len() == link.count, "Local history length changed")?;
        // Text equality does not imply identity after rollback and resend.
        let keep = delta.retain;
        ids.truncate(keep);
        tail = ids.last().cloned().unwrap_or_default();
        if keep < old.len() {
            db.execute(
                "DELETE FROM chat_messages WHERE conversation_id=?1 AND id>?2",
                params![cid, tail],
            )?;
            old.truncate(keep);
        }
    } else {
        if let Some(local) = &prior {
            tail = local.tail(link).to_owned();
        }
        if delta.rows.iter().any(|m| m.context_fold.is_some()) {
            ids = db
                .prepare("SELECT id FROM chat_messages WHERE conversation_id=?1 ORDER BY id")?
                .query_map([cid], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            check(ids.len() == delta.offset, "Invalid fold prefix")?;
        }
    }
    let mut insert = db.prepare("INSERT INTO chat_messages(id,conversation_id,role,origin,status,content,response_id,thinking,
        thinking_blocks_json,content_blocks_json,tool_calls_json,tool_corrections_json,raw_json,message_id,checkpoint_id)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'msg-'||?1,'')")?;
    let mut update = db.prepare("UPDATE chat_messages SET role=?3,origin=?4,status=?5,content=?6,response_id=?7,thinking=?8,
        thinking_blocks_json=?9,content_blocks_json=?10,tool_calls_json=?11,tool_corrections_json=?12,raw_json=?13
        WHERE id=?1 AND conversation_id=?2")?;
    for (i, m) in delta.rows.iter().enumerate() {
        if old.get(i) == Some(m) {
            continue;
        }
        let raw = if let Some(f) = &m.context_fold {
            ContextFoldMeta {
                seq: f.seq,
                tier: f.tier,
                start_id: ids.get(f.start_index).ok_or("Invalid fold start")?.clone(),
                end_id: ids.get(f.end_index).ok_or("Invalid fold end")?.clone(),
            }
            .to_raw_json()
        } else {
            m.tool_results_json
                .clone()
                .unwrap_or_else(|| "{}".to_string())
        };
        let (stmt, key) = if i < old.len() {
            (&mut update, &ids[i])
        } else {
            let key = database::create_snowflake_id();
            check(key > tail, "Local clock is behind the last message")?;
            tail = key;
            ids.push(tail.clone());
            (&mut insert, &tail)
        };
        stmt.execute(params![
            key,
            cid,
            m.role,
            m.origin,
            m.status,
            m.content,
            m.response_id,
            m.thinking,
            m.thinking_blocks_json,
            m.content_blocks_json,
            m.tool_calls_json,
            m.tool_corrections_json,
            raw
        ])?;
    }
    let preview = delta
        .rows
        .last()
        .map(|m| m.content.chars().take(180).collect::<String>());
    db.execute("UPDATE chat_conversations SET title=?2,summary=?3,status=?4,message_count=?5,
        last_message_preview=coalesce(?6,last_message_preview),last_response_id='',updated_at=datetime('now','localtime') WHERE conversation_id=?1",
        params![cid,delta.meta.title,delta.meta.summary,if delta.meta.pinned {"pin"} else {"active"},delta.offset+delta.rows.len(),preview])?;
    Ok(tail)
}

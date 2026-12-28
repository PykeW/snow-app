//! Two real, independent SQLite stores. Never call ensure_database_file or the public N-API path.
use super::*;
use crate::services::chat_conversations as chat;
use std::{fs, path::PathBuf};

struct Device {
    root: PathBuf,
    path: PathBuf,
    directory: String,
}

fn project() -> String {
    "a3".repeat(32)
}

impl Device {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("私有同步-{name}-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join("会话.db");
        let directory = format!("local:{}", root.display());
        let device = Self {
            root,
            path,
            directory,
        };
        database::ensure_database(&device.path).unwrap();
        device.db().execute("INSERT INTO workspace_directories(id,directory_id,kind,path) VALUES ('d',?1,'local',?2)",params![device.directory,device.root.to_str()]).unwrap();
        device
    }

    fn db(&self) -> database::PooledConnection {
        database::open_connection(&self.path).unwrap()
    }

    fn request(&self, mut input: Value) -> Result<Value> {
        if input.get("project").is_none() {
            input["project"] = json!(project());
        }
        if input.get("directoryId").is_none() {
            input["directoryId"] = json!(self.directory);
        }
        if input["op"] != "check" && input.get("binding").is_none() {
            input["binding"] = json!(project_binding(&self.db(), &project(), &self.directory)?);
        }
        Ok(serde_json::from_str(&store_at(
            &self.path,
            &input.to_string(),
        )?)?)
    }

    fn list(&self) -> Vec<Value> {
        self.request(json!({"op":"list"})).unwrap()["items"]
            .as_array()
            .unwrap()
            .clone()
    }

    fn export(&self, id: &str) -> Value {
        self.request(json!({"op":"export","id":id})).unwrap()
    }

    fn ack(&self, id: &str, x: &Value) {
        assert_eq!(self.request(json!({"op":"ack","id":id,"version":x["version"].as_i64().unwrap()+1,"stamp":x["stamp"]})).unwrap(),json!({"ok":true}));
    }

    fn apply(&self, id: &str, x: &Value) -> Result<Value> {
        self.request(json!({"op":"apply","id":id,"version":x["version"].as_i64().unwrap()+1,"delta":x["delta"]}))
    }

    fn create(&self, text: &str) -> String {
        chat::create_chat_conversation(&self.path, &self.directory, "标题", Some(text)).unwrap()
    }

    fn push(&self, cid: &str, role: &str, content: &str) -> String {
        let id = database::create_snowflake_id();
        self.db().execute("INSERT INTO chat_messages(id,message_id,conversation_id,role,content,origin,status)
            VALUES (?1,'m-'||?1,?2,?3,?4,CASE WHEN ?3='user' THEN 'user' ELSE 'internal' END,
             CASE WHEN ?3='assistant' THEN 'completed' ELSE 'sent' END)", params![id,cid,role,content]).unwrap();
        id
    }

    fn rows(&self, cid: &str) -> Vec<(String, String, String)> {
        self.db().prepare("SELECT id,content,checkpoint_id FROM chat_messages WHERE conversation_id=?1 ORDER BY id").unwrap()
            .query_map([cid],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?))).unwrap().collect::<rusqlite::Result<_>>().unwrap()
    }

    fn first(&self, other: &Self) -> (String, String, String, Value) {
        let a = self.create("共同历史");
        let id = self.list()[0]["id"].as_str().unwrap().to_owned();
        let x = self.export(&id);
        let result = other.apply(&id, &x).unwrap();
        assert_eq!(result["status"], "applied");
        self.ack(&id, &x);
        (
            id,
            a,
            result["conversationId"].as_str().unwrap().to_owned(),
            x,
        )
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        database::close_pooled_connections();
        fs::remove_dir_all(&self.root).unwrap();
    }
}

#[test]
fn append_both_ways_ack_races_and_identical_content() {
    let (a, b) = (Device::new("甲"), Device::new("乙"));
    let cid = a.create("原文");
    a.db().execute_batch("UPDATE chat_conversations SET status='pin',api_profile_name='源档案',last_response_id='旧响应',goal_mode=1,worktree_mode=1;
        UPDATE chat_messages SET checkpoint_id='源检查点',raw_json='{\"original\":\"原始响应\"}';").unwrap();
    let first = a.list();
    assert_eq!(first.len(), 1);
    let id = first[0]["id"].as_str().unwrap();
    assert_eq!(Uuid::parse_str(id).unwrap().get_version_num(), 4);
    assert_eq!(
        first[0],
        json!({"id":id,"conversationId":cid,"version":0,"dirty":true,"missing":false})
    );
    database::close_pooled_connections();
    assert_eq!(first, a.list());
    let x = a.export(id);
    assert_eq!(x, a.export(id));
    assert_eq!(x["delta"]["offset"], 0);
    for secret in [
        &cid,
        &a.directory,
        "源档案",
        "源检查点",
        "旧响应",
        "原始响应",
        "goalMode",
        "worktreeMode",
    ] {
        assert!(!x["delta"].to_string().contains(secret));
    }
    let result = b.apply(id, &x).unwrap();
    let remote = result["conversationId"].as_str().unwrap();
    assert_ne!(remote, cid);
    assert_ne!(b.rows(remote)[0].0, a.rows(&cid)[0].0);
    assert_eq!(b.rows(remote)[0].2, "");
    assert!(b.db().query_row("SELECT directory_id=?1 AND status='pin' AND last_response_id='' AND api_profile_name='' AND goal_mode IS NULL AND worktree_mode IS NULL FROM chat_conversations",[&b.directory],|r|r.get::<_,bool>(0)).unwrap());
    assert_eq!(b.apply(id, &x).unwrap()["status"], "identical");
    assert_eq!(b.rows(remote).len(), 1);
    a.push(&cid, "assistant", "上传中又追加");
    let mut wrong = x["stamp"].clone();
    wrong["count"] = json!(50);
    assert!(a
        .request(json!({"op":"ack","id":id,"version":1,"stamp":wrong}))
        .is_err());
    assert!(a
        .request(json!({"op":"ack","id":id,"version":2,"stamp":x["stamp"]}))
        .is_err());
    a.ack(id, &x);
    assert!(a
        .request(json!({"op":"ack","id":id,"version":1,"stamp":x["stamp"]}))
        .is_err());
    assert_eq!(a.list()[0]["dirty"], true);
    let y = a.export(id);
    assert_eq!(y["delta"]["offset"], 1);
    assert_eq!(y["delta"]["rows"].as_array().unwrap().len(), 1);
    assert!(!y["delta"].to_string().contains("原文"));
    assert_eq!(b.apply(id, &y).unwrap()["conversationId"], remote);
    a.db()
        .execute(
            "UPDATE chat_conversations SET title='新标题',summary='短摘要',status='active'",
            [],
        )
        .unwrap();
    // Simulate a restart after cloud commit and before the local ACK.
    database::close_pooled_connections();
    assert_eq!(a.apply(id, &y).unwrap()["status"], "identical");
    let z = a.export(id);
    assert_eq!(z["version"], 2);
    assert_eq!(z["delta"]["offset"], 2);
    assert_eq!(z["delta"]["rows"], json!([]));
    assert_eq!(
        z["delta"]["meta"],
        json!({"title":"新标题","summary":"短摘要","pinned":false})
    );
    b.apply(id, &z).unwrap();
    a.ack(id, &z);
    b.push(remote, "user", "乙端问题");
    let back = b.export(id);
    assert_eq!(back["delta"]["offset"], 2);
    assert_eq!(
        a.apply(id, &back).unwrap(),
        json!({"status":"applied","conversationId":cid})
    );
    assert!(a.db().query_row("SELECT api_profile_name='源档案' AND last_response_id='' AND message_count=3 FROM chat_conversations",[],|r|r.get::<_,bool>(0)).unwrap());
    assert_eq!(a.rows(&cid)[0].2, "源检查点");
    b.ack(id, &back);
    a.push(&cid, "assistant", "相同的本地内容");
    b.push(remote, "assistant", "相同的本地内容");
    let same = b.export(id);
    assert_eq!(a.apply(id, &same).unwrap()["status"], "identical");
    assert_eq!(a.apply(id, &x).unwrap()["status"], "identical");
    assert_eq!(a.rows(&cid).len(), 4);
    assert_eq!(a.export(id), json!({"version":5,"delta":null}));
}

#[test]
fn restore_context_tools_folds_and_revise_without_losing_local_ids() {
    let (a, b) = (Device::new("中文甲"), Device::new("中文乙"));
    let (id, src, dst, _) = a.first(&b);
    let start = a.rows(&src)[0].0.clone();
    let end = a.push(&src, "assistant", "旧答复");
    let tool = a.push(&src, "assistant", "读取资料");
    let calls = r#"[{"id":"c1","type":"function","function":{"name":"read","arguments":"{}"}},{"call_id":"c2","name":"list","arguments":"{}"}]"#;
    let blocks = r#"[{"type":"text","text":"读取资料"},{"type":"tool_use","id":"c1","name":"read","input":{}}]"#;
    let thinking = r#"[{"type":"reasoning","summary":[]}]"#;
    a.db().execute("UPDATE chat_messages SET response_id='response-one',status='tool_calls',thinking='推理',tool_calls_json=?2,
        content_blocks_json=?3,thinking_blocks_json=?4,raw_json='{\"payload\":\"非历史正文\"}' WHERE id=?1",params![tool,calls,blocks,thinking]).unwrap();
    assert!(a.export(&id)["delta"].is_null());
    let result = a.push(&src, "tool", "结果");
    let raw = r#"[{"name":"read","callId":"c1","result":"完整内容","corrected":true},{"name":"list","callId":"c2","result":"[]"}]"#;
    a.db().execute("UPDATE chat_messages SET raw_json='[{\"name\":\"read\",\"callId\":\"c1\",\"result\":\"部分\"}]' WHERE id=?1",[&result]).unwrap();
    assert!(a.export(&id)["delta"].is_null());
    a.db()
        .execute(
            "UPDATE chat_messages SET raw_json=?2 WHERE id=?1",
            params![result, raw],
        )
        .unwrap();
    let fold = a.push(&src, "user", "一段摘要");
    let raw_fold = json!({"contextFold":{"seq":1,"tier":1,"startId":start,"endId":end},"provider":"非历史正文"});
    a.db().execute("UPDATE chat_messages SET status='context_compaction',origin='internal',raw_json=?2 WHERE id=?1",params![fold,raw_fold.to_string()]).unwrap();
    let x = a.export(&id);
    assert_eq!(x["delta"]["offset"], 1);
    assert_eq!(
        x["delta"]["rows"][3]["contextFold"],
        json!({"seq":1,"tier":1,"startIndex":0,"endIndex":1})
    );
    for value in [&start, &end, "非历史正文"] {
        assert!(!x["delta"].to_string().contains(value));
    }
    assert_eq!(b.apply(&id, &x).unwrap()["status"], "applied");
    let view = chat::load_context_messages(&b.path, &dst).unwrap();
    assert_eq!(view.len(), 3);
    assert!(view[0].content.contains("一段摘要"));
    assert_eq!(view[0].origin, "internal");
    assert_eq!(view[1].thinking.as_deref(), Some("推理"));
    assert_eq!(view[1].content_blocks_json.as_deref(), Some(blocks));
    assert_eq!(view[1].thinking_blocks_json.as_deref(), Some(thinking));
    assert_eq!(view[1].tool_calls_json.as_deref(), Some(calls));
    assert_eq!(view[2].tool_results_json.as_deref(), Some(raw));
    b.db()
        .execute(
            "UPDATE chat_messages SET checkpoint_id='本地检查点' WHERE id=?1",
            [&b.rows(&dst)[0].0],
        )
        .unwrap();
    let local = b.rows(&dst);
    let folds = chat::list_fold_metas(&b.path, &dst).unwrap();
    assert_eq!(folds[0].1.start_id, local[0].0);
    assert_eq!(folds[0].1.end_id, local[1].0);
    assert!(b.export(&id)["delta"].is_null());
    // A change inside the in-flight suffix must invalidate the prefix when that ACK arrives.
    assert!(chat::update_tool_call_correction(
        &a.path,
        &src,
        "response-one",
        "c1",
        r#"{"done":true}"#
    )
    .unwrap());
    a.ack(&id, &x);
    let revision = a.export(&id);
    assert_eq!(revision["delta"]["offset"], 0);
    assert_eq!(revision["delta"]["retain"], 5);
    assert_eq!(b.apply(&id, &revision).unwrap()["status"], "applied");
    a.ack(&id, &revision);
    assert_eq!(b.rows(&dst), local);
    assert_eq!(
        b.db()
            .query_row(
                "SELECT tool_corrections_json FROM chat_messages WHERE response_id='response-one'",
                [],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        r#"{"c1":{"done":true}}"#
    );
    a.db()
        .execute("DELETE FROM chat_messages WHERE id=?1", [fold])
        .unwrap();
    let trim = a.export(&id);
    assert_eq!(trim["delta"]["retain"], 4);
    b.apply(&id, &trim).unwrap();
    a.ack(&id, &trim);
    assert_eq!(b.rows(&dst), local[..4]);
    assert!(b.export(&id)["delta"].is_null());
    let boundary = a.push(&src, "user", "仅交接");
    a.db().execute("UPDATE chat_messages SET status='context_compaction',origin='internal',raw_json='{\"response\":\"勿传\"}' WHERE id=?1",[boundary]).unwrap();
    let handoff = a.export(&id);
    assert_eq!(handoff["delta"]["offset"], 4);
    assert!(!handoff.to_string().contains("勿传"));
    b.apply(&id, &handoff).unwrap();
    let view = chat::load_context_messages(&b.path, &dst).unwrap();
    assert_eq!(view.len(), 1);
    assert_eq!(view[0].content, "仅交接");
}

#[test]
fn conflict_forks_in_place_and_original_can_replay_from_one() {
    let (a, b) = (Device::new("云"), Device::new("本地"));
    let (id, src, dst, first) = a.first(&b);
    a.push(&src, "assistant", "来自云端");
    b.push(&dst, "user", "尚未上传");
    b.db().execute_batch("UPDATE chat_messages SET checkpoint_id='不要覆盖'; UPDATE chat_conversations SET api_profile_name='本地模型';").unwrap();
    let local = b.rows(&dst);
    let old = b.export(&id);
    let next = a.export(&id);
    assert_eq!(
        b.apply(&id, &next).unwrap(),
        json!({"status":"forked","conversationId":dst})
    );
    assert_eq!(b.rows(&dst), local);
    let links = b.list();
    assert_eq!(links.len(), 1);
    let branch = links[0]["id"].as_str().unwrap();
    assert_ne!(id, branch);
    assert_eq!(links[0]["version"], 0);
    assert_eq!(links[0]["dirty"], true);
    assert!(b.export(branch)["delta"]["meta"]["title"]
        .as_str()
        .unwrap()
        .contains("分支"));
    assert!(b
        .request(json!({"op":"ack","id":id,"version":2,"stamp":old["stamp"]}))
        .is_err());
    assert!(b.apply(&id, &next).is_err());
    let remote = b.apply(&id, &first).unwrap()["conversationId"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(remote, dst);
    b.apply(&id, &next).unwrap();
    assert_eq!(b.rows(&remote)[1].1, "来自云端");
    assert_eq!(b.rows(&dst), local);
    assert_eq!(b.list().len(), 2);
    assert_eq!(b.apply(&id, &next).unwrap()["status"], "identical");
}

#[test]
fn mapping_check_is_read_only_and_stale_grants_cannot_discover_or_import() {
    let (a, b) = (Device::new("源"), Device::new("原路径"));
    let grant = b.request(json!({"op":"check"})).unwrap();
    assert_eq!(grant["conflict"], false);
    let no_sync_tables = || {
        !b.db()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name LIKE 'private_sync_%')",
                [],
                |r| r.get::<_, bool>(0),
            )
            .unwrap()
    };
    assert!(no_sync_tables());
    a.create("远端消息");
    let id = a.list()[0]["id"].as_str().unwrap().to_owned();
    let event = a.export(&id);
    // The path still resolves to the same folder, but the original workspace was removed.
    b.db()
        .execute("DELETE FROM workspace_directories WHERE id='d'", [])
        .unwrap();
    b.db().execute("INSERT INTO workspace_directories(id,directory_id,kind,path) VALUES ('another',?1,'local',?2)",params![b.directory,b.root.to_str()]).unwrap();
    b.create("新项目会话");
    let current = b.request(json!({"op":"check"})).unwrap();
    assert_ne!(grant["binding"], current["binding"]);
    for (key, valid) in [(&grant["binding"], false), (&current["binding"], true)] {
        let proof = b.request(json!({"op":"check","binding":key})).unwrap();
        assert_eq!(proof["valid"], valid);
    }
    assert!(b.request(json!({"op":"list","binding":null})).is_err());
    assert!(b
        .request(json!({"op":"list","binding":grant["binding"]}))
        .is_err());
    assert!(b.request(json!({"op":"apply","id":id,"version":1,"delta":event["delta"],"binding":grant["binding"]})).is_err());
    assert!(no_sync_tables());
    assert_eq!(b.list().len(), 1);
    assert_eq!(
        b.request(json!({"op":"check","project":"b".repeat(64)}))
            .unwrap()["conflict"],
        true
    );
}

#[test]
fn discovery_scope_archive_and_delete_never_resurrect() {
    let (a, b) = (Device::new("注册"), Device::new("目标"));
    assert!(b
        .request(json!({"op":"list","directoryId":"local:未注册"}))
        .is_err());
    assert!(b
        .request(json!({"op":"list","project":"A".repeat(64)}))
        .is_err());
    assert!(b.request(json!({"op":"list","extra":true})).is_err());
    assert_eq!(
        b.db()
            .query_row(
                "SELECT count(*) FROM sqlite_master WHERE name LIKE 'private_sync_%'",
                [],
                |r| r.get::<_, usize>(0)
            )
            .unwrap(),
        0
    );
    let primary = a.create("主会话");
    let sub = a.create("子代理");
    let workflow = a.create("工作流");
    a.create("");
    a.db().execute("INSERT INTO sub_agent_sessions(id,conversation_id,parent_conversation_id,agent_id) VALUES ('s',?1,?2,'agent')",params![sub,primary]).unwrap();
    a.db().execute("INSERT INTO workflow_node_sessions(id,conversation_id,parent_conversation_id,node_id) VALUES ('w',?1,?2,'node')",params![workflow,primary]).unwrap();
    let items = a.list();
    assert_eq!(items.len(), 1);
    let id = items[0]["id"].as_str().unwrap();
    let x = a.export(id);
    let dst = b.apply(id, &x).unwrap()["conversationId"]
        .as_str()
        .unwrap()
        .to_owned();
    b.db().execute_batch("INSERT INTO workspace_directories(id,directory_id,kind) VALUES ('other','local:另一个','local'),('r','local:远程','ssh');").unwrap();
    assert!(b
        .request(json!({"op":"list","directoryId":"local:远程","project":"e".repeat(64)}))
        .is_err());
    assert!(b
        .request(json!({"op":"list","directoryId":"local:另一个"}))
        .is_err());
    assert!(b
        .request(json!({"op":"list","project":"b".repeat(64)}))
        .is_err());
    assert!(b
        .request(
            json!({"op":"export","id":id,"directoryId":"local:另一个","project":"b".repeat(64)})
        )
        .is_err());
    assert!(b
        .request(json!({"op":"export","id":"00000000-0000-1000-0000-000000000000"}))
        .is_err());
    b.db()
        .execute("UPDATE chat_conversations SET status='archived'", [])
        .unwrap();
    assert_eq!(b.list()[0]["missing"], true);
    assert_eq!(b.apply(id, &x).unwrap()["status"], "missing");
    b.db()
        .execute("DELETE FROM chat_conversations", [])
        .unwrap();
    database::close_pooled_connections();
    assert_eq!(
        b.list(),
        vec![json!({"id":id,"conversationId":dst,"version":1,"dirty":false,"missing":true})]
    );
    a.ack(id, &x);
    a.push(&primary, "assistant", "更新");
    assert_eq!(b.apply(id, &a.export(id)).unwrap()["status"], "missing");
    assert_eq!(b.apply(id, &x).unwrap()["status"], "missing");
    assert!(b.export(id)["delta"].is_null());
    assert!(b.rows(&dst).is_empty());
}

#[test]
fn local_only_updates_keep_the_append_fast_path_and_middle_edits_split() {
    let (a, b) = (Device::new("甲端"), Device::new("乙端"));
    let (id, src, dst, _) = a.first(&b);
    a.db()
        .execute(
            "UPDATE chat_messages SET checkpoint_id='仅本机', raw_json='{\"private\":1}'",
            [],
        )
        .unwrap();
    let middle = a.push(&src, "assistant", "中间");
    a.push(&src, "user", "尾部");
    let append = a.export(&id);
    assert_eq!(append["delta"]["offset"], 1);
    assert_eq!(append["delta"]["rows"].as_array().unwrap().len(), 2);
    b.apply(&id, &append).unwrap();
    a.ack(&id, &append);
    a.db()
        .execute("DELETE FROM chat_messages WHERE id=?1", [middle])
        .unwrap();
    assert!(a.export(&id)["delta"].is_null());
    let branch = a.list();
    assert_eq!(branch.len(), 1);
    assert_ne!(branch[0]["id"], id);
    assert_eq!(branch[0]["conversationId"], src);
    let split = a.export(branch[0]["id"].as_str().unwrap());
    assert_eq!(split["version"], 0);
    assert_eq!(split["delta"]["rows"].as_array().unwrap().len(), 2);
    assert_eq!(a.rows(&src)[0].2, "仅本机");
    assert_eq!(b.rows(&dst).len(), 3);
}

#[test]
fn resend_after_rollback_never_inherits_checkpoint_even_for_identical_text() {
    for answer in ["不同的答复", "相同的答复"] {
        let (a, b) = (Device::new("公司"), Device::new("家里"));
        let (id, src, dst, _) = a.first(&b);
        a.push(&src, "assistant", "第一轮");
        a.push(&src, "user", "相同的问题");
        a.push(&src, "assistant", "相同的答复");
        a.db()
            .execute(
                "UPDATE chat_messages SET checkpoint_id='本机原检查点' WHERE role='user'",
                [],
            )
            .unwrap();
        let old = a.rows(&src);
        let initial = a.export(&id);
        b.apply(&id, &initial).unwrap();
        a.ack(&id, &initial);
        chat::truncate_conversation_from_message(&b.path, &dst, &b.rows(&dst)[2].0).unwrap();
        assert_eq!(b.rows(&dst).len(), 2);
        b.push(&dst, "user", "相同的问题");
        b.push(&dst, "assistant", answer);
        let revision = b.export(&id);
        assert_eq!(revision["delta"]["retain"], 2);
        assert_eq!(a.apply(&id, &revision).unwrap()["status"], "applied");
        b.ack(&id, &revision);
        let rows = a.rows(&src);
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[..2], old[..2]);
        assert_ne!(rows[2].0, old[2].0);
        assert!(rows[2].2.is_empty());
        assert_eq!(rows[3].1, answer);
        assert_eq!(a.apply(&id, &revision).unwrap()["status"], "identical");
        assert_eq!(rows, a.rows(&src));
        assert!(b.export(&id)["delta"].is_null());
    }
}

#[test]
fn real_archive_restore_and_edit_keeps_the_stream_and_prefix() {
    use crate::services::archive::{archive_conversations, restore_archived_conversations};
    let (a, b) = (Device::new("归档"), Device::new("接收"));
    let (id, src, dst, _) = a.first(&b);
    let archive = a.root.join("归档.db");
    let original = b.rows(&dst);
    archive_conversations(&a.path, &archive, std::slice::from_ref(&src)).unwrap();
    assert_eq!(a.list()[0]["missing"], true);
    restore_archived_conversations(&a.path, &archive, std::slice::from_ref(&src)).unwrap();
    a.db()
        .execute("UPDATE chat_conversations SET title='还原后改名'", [])
        .unwrap();
    a.push(&src, "assistant", "还原后续聊");
    let x = a.export(&id);
    assert_eq!(x["version"], 1);
    assert_eq!(x["delta"]["offset"], 1);
    assert_eq!(b.apply(&id, &x).unwrap()["status"], "applied");
    a.ack(&id, &x);
    assert_eq!(b.rows(&dst)[0], original[0]);
    assert_eq!(b.rows(&dst)[1].1, "还原后续聊");
    for device in [&a, &b] {
        assert_eq!(device.list().len(), 1);
        assert_eq!(device.list()[0]["id"], id);
        assert!(device.export(&id)["delta"].is_null());
    }
}

#[test]
fn terminated_tools_unblock_history_but_partial_or_unrelated_results_do_not() {
    let (a, b) = (Device::new("中止"), Device::new("恢复"));
    let (id, src, dst, _) = a.first(&b);
    let call = |calls: &str| {
        let msg = a.push(&src, "assistant", "调用");
        a.db()
            .execute(
                "UPDATE chat_messages SET tool_calls_json=?1 WHERE id=?2",
                params![calls, msg],
            )
            .unwrap();
    };
    let tool = |text: &str| chat::append_tool_message(&a.path, &src, text).unwrap();
    call(r#"[{"id":"x","name":"one"},{"id":"y","name":"two"}]"#);
    assert!(a.export(&id)["delta"].is_null());
    tool("[Hook Abort] blocked");
    a.push(&src, "user", "下一轮");
    a.push(&src, "assistant", "正常回答");
    let x = a.export(&id);
    assert_eq!(b.apply(&id, &x).unwrap()["status"], "applied");
    a.ack(&id, &x);
    assert_eq!(b.rows(&dst).last().unwrap().1, "正常回答");
    call(r#"[{"functionCall":{"name":"read"}},{"name":"read"},{"name":"list","id":"z"}]"#);
    tool("[Tool: read]\n拒绝\n\n[Tool: list#z]\n拒绝");
    tool("[Tool: other]\n拒绝");
    assert!(a.export(&id)["delta"].is_null());
    tool("[Tool: read]\n已取消");
    let y = a.export(&id);
    assert_eq!(b.apply(&id, &y).unwrap()["status"], "applied");
    a.ack(&id, &y);
    call(r#"[{"id":"missing","name":"one"}]"#);
    a.push(&src, "user", "[Hook Abort] 非工具消息");
    call(r#"[{"id":"new","name":"two"}]"#);
    tool("[Hook Abort] 仅本轮");
    assert!(a.export(&id)["delta"].is_null());
}

#[test]
fn invalid_payloads_and_sql_failure_are_atomic() {
    let (a, b) = (Device::new("校验"), Device::new("回滚"));
    let src = a.create("第一条");
    a.push(&src, "assistant", "第二条");
    let id = a.list()[0]["id"].as_str().unwrap().to_owned();
    let x = a.export(&id);
    assert!(b.apply(&Uuid::new_v4().to_string(), &x).is_err());
    let mut foreign = x.clone();
    foreign["delta"]["rows"][0]["checkpointId"] = json!("不接受");
    assert!(b.apply(&id, &foreign).is_err());
    let mut unknown = x.clone();
    unknown["delta"]["rows"][0]["content"] = json!("损坏");
    assert!(b.apply(&id, &unknown).is_err());
    for patch in [
        json!({"role":"system"}),
        json!({"status":"running"}),
        json!({"role":"user","status":"context_compaction","contextFold":{"seq":1,"tier":1,"startIndex":0,"endIndex":1}}),
        json!({"toolCallsJson":"[{\"id\":\"pending\"}]"}),
        json!({"toolResultsJson":"[]"}),
        json!({"role":"tool","content":"","toolResultsJson":"[{\"name\":\"t\",\"callId\":\"a\",\"result\":\"ok\"}]"}),
        json!({"role":"tool","toolResultsJson":"[{\"name\":\"t\",\"callId\":\"a\",\"result\":null}]"}),
        json!({"role":"tool","toolResultsJson":"[{\"name\":\"t\",\"callId\":\"a\",\"result\":\"ok\",\"runStatus\":\"pending\"}]"}),
    ] {
        let mut malformed = x.clone();
        malformed["delta"]["rows"][1]
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        let delta: Delta = serde_json::from_value(malformed["delta"].clone()).unwrap();
        malformed["delta"]["checksum"] = json!(delta.checksum(&project(), &id, 1).unwrap());
        assert!(b.apply(&id, &malformed).is_err());
    }
    b.db().execute_batch("CREATE TRIGGER reject_second BEFORE INSERT ON chat_messages WHEN NEW.content='第二条' BEGIN SELECT RAISE(ABORT,'stop'); END;").unwrap();
    assert!(b.apply(&id, &x).is_err());
    assert!(b.list().is_empty());
    assert_eq!(
        b.db()
            .query_row("SELECT count(*) FROM chat_conversations", [], |r| r
                .get::<_, usize>(0))
            .unwrap(),
        0
    );
    b.db().execute_batch("DROP TRIGGER reject_second").unwrap();
    assert_eq!(b.apply(&id, &x).unwrap()["status"], "applied");
}

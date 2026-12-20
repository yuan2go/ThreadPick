//! Validation and Markdown export for one explicitly selected conversation.
use chrono::{DateTime, FixedOffset};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt::Write;

type Issues = BTreeSet<&'static str>;

#[derive(Debug)]
struct Message {
    node: String,
    message_id: String,
    role: &'static str,
    body: String,
    stamp: i64,
}

#[derive(Debug)]
pub struct Conversation {
    id: String,
    title: String,
    main: Vec<Message>,
    other: Vec<Message>,
    parents: HashMap<String, String>,
    issues: Issues,
    skipped: usize,
}

pub fn valid_id(id: &str) -> bool {
    (1..=150).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn excerpt(s: &str, end: bool) -> String {
    let s = one_line(s);
    let count = s.chars().count();
    if count <= 110 {
        return s;
    }
    if end {
        format!("…{}", s.chars().skip(count - 110).collect::<String>())
    } else {
        format!("{}…", s.chars().take(110).collect::<String>())
    }
}

fn visible(key: &str, m: &Value, issues: &mut Issues) -> Option<Message> {
    let meta = &m["metadata"];
    let content = &m["content"];
    if meta["is_visually_hidden_from_conversation"] == true
        || meta["is_hidden"] == true
        || matches!(
            text(&content["content_type"]),
            "thoughts" | "reasoning_recap" | "model_editable_context" | "user_editable_context"
        )
    {
        return None;
    }
    let role = match text(&m["author"]["role"]) {
        "user" => "用户",
        "assistant" if matches!(text(&m["recipient"]), "" | "all" | "user") => "助手",
        _ => return None,
    };
    let mut parts = Vec::new();
    if let Some(arr) = content["parts"].as_array() {
        for part in arr {
            if let Some(s) = part
                .as_str()
                .or_else(|| part["text"].as_str())
                .or_else(|| part["transcript"].as_str())
            {
                parts.push(s.to_owned());
            } else if part["asset_pointer"].is_string() {
                let kind = one_line(text(&part["content_type"]));
                parts.push(format!("〔媒体引用 · {kind}〕"));
            } else {
                issues.insert("存在无法转换的非文本片段，请同时保存原始 JSON。");
                parts.push("〔无法识别的内容片段〕".to_string());
            }
        }
    }
    if parts.is_empty() {
        if let Some(s) = content["text"].as_str().or_else(|| content.as_str()) {
            parts.push(s.to_owned());
        }
    }
    if let Some(files) = meta["attachments"].as_array() {
        for f in files {
            let name = one_line(f["name"].as_str().unwrap_or("未命名文件"));
            parts.push(format!("〔附件〕 {name}"));
        }
    }
    let mut body = parts.join("\n");
    if body.trim().is_empty() {
        body = "〔本条消息没有可提取的正文〕".to_string();
        issues.insert("存在空正文，已保留消息位置。");
    }
    let t = m["create_time"].as_f64().unwrap_or(0.);
    let stamp = if t > 1e11 {
        t as i64
    } else {
        (t * 1000.) as i64
    };
    Some(Message {
        node: key.to_owned(),
        message_id: m["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .unwrap_or(key)
            .to_owned(),
        role,
        body,
        stamp,
    })
}

impl Conversation {
    pub fn parse(requested: &str, source: &[u8], incomplete: bool) -> Result<Self, &'static str> {
        let doc: Value =
            serde_json::from_slice(source).map_err(|_| "不是有效的单会话 UTF-8 JSON。")?;
        let id = doc["conversation_id"]
            .as_str()
            .or_else(|| doc["id"].as_str())
            .unwrap_or_default();
        if !valid_id(requested)
            || id != requested
            || doc["id"].as_str().is_some_and(|s| !s.is_empty() && s != id)
        {
            return Err("会话 ID 不匹配，已停止处理。");
        }
        let mut title = one_line(text(&doc["title"]));
        if title.is_empty() {
            title = "未命名会话".into();
        }
        let nodes = doc["mapping"]
            .as_object()
            .filter(|m| !m.is_empty())
            .ok_or("未找到 mapping 消息树。")?;
        if nodes.len() > 100_000 {
            return Err("单会话消息树超过 100,000 个节点。");
        }
        let mut issues = Issues::new();
        if incomplete {
            issues.insert("分卷编号可能不连续，请核对所选文件。");
        }
        let mut parents = HashMap::new();
        let mut roots = 0;
        let mut listed = HashSet::new();
        for (key, node) in nodes {
            let p = text(&node["parent"]);
            if key.is_empty() || !node.is_object() || node["id"].as_str().is_some_and(|x| x != key)
            {
                issues.insert("存在节点标识异常或无效节点。");
            }
            if p.is_empty() {
                roots += 1;
            } else if !nodes.contains_key(p) {
                issues.insert("有消息找不到父节点。");
            }
            if let Some(children) = node["children"].as_array() {
                for child in children {
                    if !listed.insert((key.as_str(), text(child))) {
                        issues.insert("子节点列表中存在重复记录。");
                    }
                }
                if children.iter().any(|c| {
                    nodes
                        .get(text(c))
                        .is_none_or(|ch| text(&ch["parent"]) != key)
                }) {
                    issues.insert("存在父子引用不一致。");
                }
            }
            parents.insert(key.clone(), p.to_owned());
        }
        for (key, parent) in &parents {
            if !parent.is_empty()
                && nodes.get(parent).is_some_and(|n| n["children"].is_array())
                && !listed.contains(&(parent.as_str(), key.as_str()))
            {
                issues.insert("父节点的子列表缺少对应消息，请核对消息树。");
            }
        }
        if roots != 1 {
            issues.insert("消息树根节点数量异常，可能有分离的分支。");
        }
        // Iterative traversal avoids recursion on long histories.
        let mut visited = HashSet::new();
        for key in parents.keys() {
            if visited.contains(key.as_str()) {
                continue;
            }
            let mut path = HashSet::new();
            let mut k = key.as_str();
            while !k.is_empty() && !visited.contains(k) {
                if !path.insert(k) {
                    issues.insert("其他分支存在循环引用。");
                    break;
                }
                let Some(p) = parents.get(k) else { break };
                k = p;
            }
            visited.extend(path);
        }
        let mut cursor = text(&doc["current_node"]);
        if cursor.is_empty() || !nodes.contains_key(cursor) {
            return Err("无法确认当前分支，请核对 current_node 或单独保存 JSON。");
        }
        let mut active = HashSet::new();
        let mut main = Vec::new();
        let mut other = Vec::new();
        let mut skipped = 0;
        while !cursor.is_empty() {
            if !active.insert(cursor) {
                return Err("当前分支含循环引用，无法确定顺序。");
            }
            let Some(node) = nodes.get(cursor) else {
                issues.insert("当前分支的上游节点缺失，可能缺少更早消息。");
                break;
            };
            if let Some(l) = visible(cursor, &node["message"], &mut issues) {
                main.push(l);
            } else if !node["message"].is_null() {
                skipped += 1;
            }
            cursor = &parents[cursor];
        }
        main.reverse();
        let mut ids = HashSet::new();
        if main.iter().any(|m| !ids.insert(m.message_id.as_str())) {
            issues.insert("当前路径存在重复的消息 ID，无法唯一核对。");
        }
        for (key, node) in nodes {
            if active.contains(key.as_str()) {
                continue;
            }
            if let Some(l) = visible(key, &node["message"], &mut issues) {
                other.push(l);
            } else if !node["message"].is_null() {
                skipped += 1;
            }
        }
        other.sort_by_key(|l| l.stamp);
        if main.is_empty() {
            return Err("当前分支没有可读取的提问或回复。");
        }
        if main[0].role != "用户" {
            issues.insert("首条内容来自助手，请核对首问。");
        }
        if main.last().unwrap().role == "用户" {
            issues.insert("末条是提问，请核对备份时回复是否已生成。");
        }
        Ok(Self {
            id: id.to_owned(),
            title,
            main,
            other,
            parents,
            issues,
            skipped,
        })
    }

    pub fn preview(&self) -> Value {
        let users = self.main.iter().filter(|m| m.role == "用户").count();
        json!({"id":self.id,"title":self.title,"users":users,"assistants":self.main.len()-users,
            "other":self.other.len(),"skipped":self.skipped,"nodes":self.parents.len(),
            "warnings":self.issues,"first":excerpt(&self.main[0].body,false),
            "last":excerpt(&self.main.last().unwrap().body,true)})
    }

    /// Compare only the selected branch. Neither hidden nodes nor alternatives are references.
    pub fn reference(&self) -> Value {
        let rows:Vec<_>=self.main.iter().map(|m|json!({
            "mid":m.message_id, "role":if m.role=="用户" {"user"} else {"assistant"}, "text":m.body
        })).collect();
        json!({"id":self.id,"rows":rows,"issues":self.issues.len()})
    }

    pub fn markdown(&self, branches: bool) -> String {
        let title = self.title.replace('<', "&lt;").replace('>', "&gt;");
        let mut out = format!(
            "# {title}\n\n[原会话](https://chatgpt.com/c/{})\n\n",
            self.id
        );
        let scope = if branches {
            "另列为附录"
        } else {
            "未写入本文件"
        };
        writeln!(
            out,
            "> 当前分支 {} 条，其他分支 {} 条，{}。时间按 UTC+8 显示。",
            self.main.len(),
            self.other.len(),
            scope
        )
        .unwrap();
        writeln!(
            out,
            "> 已跳过 {} 条隐藏、工具或非对话消息。附件只保留说明。结果仅覆盖所选备份。",
            self.skipped
        )
        .unwrap();
        for issue in &self.issues {
            writeln!(out, "> **请核对**　{issue}").unwrap();
        }
        let mut labels = HashMap::new();
        for (group, rows) in [("M", &self.main), ("B", &self.other)] {
            for (i, m) in rows.iter().enumerate() {
                labels.insert(m.node.as_str(), format!("{group}{}", i + 1));
            }
        }
        let offset = FixedOffset::east_opt(8 * 3600).unwrap();
        for (is_alt, rows) in [(false, &self.main), (true, &self.other)] {
            if is_alt && (!branches || rows.is_empty()) {
                continue;
            }
            if is_alt {
                out.push_str("\n## 附录 · 其他分支和未归入主线的消息\n\n按时间排列，上接编号指向最近的可读前文。\n");
            } else {
                out.push_str("\n## 当前分支\n");
            }
            for m in rows {
                write!(out, "\n---\n\n### {} · {}", labels[m.node.as_str()], m.role).unwrap();
                if let Some(t) = DateTime::from_timestamp_millis(m.stamp).filter(|_| m.stamp > 0) {
                    write!(
                        out,
                        "　{}",
                        t.with_timezone(&offset).format("%Y-%m-%d %H:%M:%S")
                    )
                    .unwrap();
                }
                if is_alt {
                    let mut parent = self.parents.get(&m.node);
                    for _ in 0..self.parents.len().min(2048) {
                        let Some(p) = parent else { break };
                        if let Some(label) = labels.get(p.as_str()) {
                            write!(out, "　上接 {label}").unwrap();
                            break;
                        }
                        parent = self.parents.get(p);
                    }
                }
                write!(out, "\n\n{}\n", m.body).unwrap();
            }
        }
        out
    }
}

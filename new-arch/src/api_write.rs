//! 写接口（节点编辑 / 批量操作 / XML 上传）。
//!
//! 所有行为都按旧 Java 服务的实测结果对齐：
//! - PUT /xml/node/:id            只更新 node_text 与 node_attrs，不改 node_name
//! - DELETE /xml/node/:id         递归删除整棵子树，返回删除节点数
//! - PUT /xml/node/batch/update   {recordId,nodeName?,setAttrs?,removeKeys?}，返回影响节点数
//! - DELETE /xml/node/batch       {recordId,nodeIds}，返回删除节点数
//! - POST /xml/node/:id/children  请求体是 ChildNodeDTO 数组，order 取 MAX+1 递增
//! - DELETE /xml/node/:id/children?nodeName=   删直接子节点（级联后代）
//! - PUT /xml/node/:id/children   {nodeName?,setText?,setAttrs?,removeKeys?}
//! - POST /xml/node/:id/children/sort          子节点重排为 0..n-1，返回子节点数
//! - POST/PUT/DELETE /xml/node/children/batch  按父标签名（可带属性过滤）批量操作
//! - GET /xml/node/search         返回匹配节点及其后代的森林（数组）
//! - POST /xml/upload             multipart 上传，解析 XML 入库，返回新记录 id

use axum::{
    extract::{Multipart, Path, Query, State},
    http::StatusCode,
    Json,
};
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;

use crate::{index_forest, load_nodes, node_json, ok, ApiResult, Db, N};

// ---------------------------------------------------------------- 通用工具

fn attrs_of(v: Option<&Value>) -> Value {
    match v {
        Some(Value::Object(_)) => v.unwrap().clone(),
        _ => json!({}),
    }
}

/// jsonb_set / `- 'key'` 的等价实现：先合并 setAttrs，再删除 removeKeys。
fn apply_set_attrs(attrs: &mut Value, set: Option<&Value>, remove: Option<&Vec<String>>) {
    if let Some(Value::Object(m)) = set {
        match attrs {
            Value::Object(a) => {
                for (k, v) in m {
                    a.insert(k.clone(), v.clone());
                }
            }
            _ => *attrs = Value::Object(m.clone()),
        }
    }
    if let Some(keys) = remove {
        if let Value::Object(a) = attrs {
            for k in keys {
                a.remove(k);
            }
        }
    }
}

fn text_value(v: Option<&Value>) -> Option<Option<String>> {
    // 返回 Some(None) 表示显式清空，None 表示"不修改"（与 MyBatis-Plus 的 null 跳过一致）
    match v {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(Some(s.clone())),
        Some(other) => Some(Some(other.to_string())),
    }
}

fn attr_match(attrs: &Value, key: &Option<String>, values: &Option<Vec<String>>) -> bool {
    let (k, vs) = match (key, values) {
        (Some(k), Some(vs)) if !k.is_empty() && !vs.is_empty() => (k, vs),
        _ => return true,
    };
    match attrs.get(k) {
        Some(Value::String(s)) => vs.iter().any(|x| x == s),
        Some(Value::Number(n)) => vs.iter().any(|x| *x == n.to_string()),
        Some(Value::Bool(b)) => vs.iter().any(|x| *x == b.to_string()),
        _ => false,
    }
}

/// 收集 roots 及其全部后代的数据库 id（对应 mapper 的递归 CTE 级联删除）。
fn subtree_ids(conn: &rusqlite::Connection, record_id: i64, roots: &[i64]) -> rusqlite::Result<Vec<i64>> {
    let nodes = load_nodes(conn, record_id)?;
    let (_, children) = index_forest(&nodes);
    fn walk(idx: usize, nodes: &[N], children: &HashMap<i64, Vec<usize>>, out: &mut Vec<i64>) {
        out.push(nodes[idx].id);
        if let Some(cs) = children.get(&nodes[idx].id) {
            for &c in cs {
                walk(c, nodes, children, out);
            }
        }
    }
    let mut out = Vec::new();
    for &r in roots {
        if let Some(i) = nodes.iter().position(|n| n.id == r) {
            walk(i, &nodes, &children, &mut out);
        }
    }
    out.dedup();
    Ok(out)
}

fn delete_ids(conn: &rusqlite::Connection, ids: &[i64]) -> rusqlite::Result<i64> {
    let mut n = 0i64;
    for id in ids {
        n += conn.execute("DELETE FROM xml_node WHERE node_id = ?1", params![id])? as i64;
    }
    Ok(n)
}

fn record_of(conn: &rusqlite::Connection, node_id: i64) -> rusqlite::Result<Option<i64>> {
    let mut stmt = conn.prepare("SELECT record_id FROM xml_node WHERE node_id = ?1")?;
    let mut rows = stmt.query([node_id])?;
    match rows.next()? {
        Some(r) => Ok(Some(r.get(0)?)),
        None => Ok(None),
    }
}

// ---------------------------------------------------------------- 单节点

pub(crate) async fn update_node(
    State(db): State<Db>,
    Path(id): Path<i64>,
    Json(body): Json<Value>,
) -> ApiResult {
    let conn = db.lock().unwrap();
    if let Some(t) = text_value(body.get("nodeText")) {
        conn.execute(
            "UPDATE xml_node SET node_text = ?1 WHERE node_id = ?2",
            params![t, id],
        )
        .map_err(crate::fail)?;
    }
    if let Some(a) = body.get("nodeAttrs") {
        if !a.is_null() {
            conn.execute(
                "UPDATE xml_node SET node_attrs = ?1 WHERE node_id = ?2",
                params![a.to_string(), id],
            )
            .map_err(crate::fail)?;
        }
    }
    Ok(ok(Value::Null))
}

pub(crate) async fn delete_node(State(db): State<Db>, Path(id): Path<i64>) -> ApiResult {
    let conn = db.lock().unwrap();
    let rec = match record_of(&conn, id).map_err(crate::fail)? {
        Some(r) => r,
        None => return Ok(ok(0)),
    };
    let ids = subtree_ids(&conn, rec, &[id]).map_err(crate::fail)?;
    let n = delete_ids(&conn, &ids).map_err(crate::fail)?;
    Ok(ok(n))
}

// ---------------------------------------------------------------- 批量

#[derive(Deserialize)]
pub(crate) struct BatchUpdate {
    #[serde(rename = "recordId")]
    record_id: i64,
    #[serde(rename = "nodeName")]
    node_name: Option<String>,
    #[serde(rename = "setAttrs")]
    set_attrs: Option<Value>,
    #[serde(rename = "removeKeys")]
    remove_keys: Option<Vec<String>>,
}

pub(crate) async fn batch_update(
    State(db): State<Db>,
    Json(body): Json<BatchUpdate>,
) -> ApiResult {
    let conn = db.lock().unwrap();
    let nodes = load_nodes(&conn, body.record_id).map_err(crate::fail)?;
    let name_filter = body.node_name.as_deref().filter(|s| !s.is_empty());
    let mut count = 0i64;
    for n in &nodes {
        if let Some(f) = name_filter {
            if n.name != f {
                continue;
            }
        }
        let mut attrs = n.attrs.clone();
        apply_set_attrs(&mut attrs, body.set_attrs.as_ref(), body.remove_keys.as_ref());
        conn.execute(
            "UPDATE xml_node SET node_attrs = ?1 WHERE node_id = ?2",
            params![attrs.to_string(), n.id],
        )
        .map_err(crate::fail)?;
        count += 1;
    }
    Ok(ok(count))
}

#[derive(Deserialize)]
pub(crate) struct BatchDelete {
    #[serde(rename = "recordId")]
    record_id: i64,
    #[serde(rename = "nodeIds")]
    node_ids: Vec<i64>,
}

pub(crate) async fn batch_delete(
    State(db): State<Db>,
    Json(body): Json<BatchDelete>,
) -> ApiResult {
    let conn = db.lock().unwrap();
    let ids = subtree_ids(&conn, body.record_id, &body.node_ids).map_err(crate::fail)?;
    let n = delete_ids(&conn, &ids).map_err(crate::fail)?;
    Ok(ok(n))
}

// ---------------------------------------------------------------- 子节点

#[derive(Deserialize, Default)]
pub(crate) struct Child {
    #[serde(rename = "nodeName")]
    node_name: Option<String>,
    #[serde(rename = "nodeText")]
    node_text: Option<String>,
    #[serde(rename = "nodeAttrs")]
    node_attrs: Option<Value>,
}

fn max_order(conn: &rusqlite::Connection, parent: i64) -> rusqlite::Result<i64> {
    let mut stmt =
        conn.prepare("SELECT COALESCE(MAX(node_order), 0) FROM xml_node WHERE parent_node_id = ?1")?;
    stmt.query_row([parent], |r| r.get(0))
}

pub(crate) async fn add_children(
    State(db): State<Db>,
    Path(id): Path<i64>,
    Json(kids): Json<Vec<Child>>,
) -> ApiResult {
    let conn = db.lock().unwrap();
    let rec = match record_of(&conn, id).map_err(crate::fail)? {
        Some(r) => r,
        None => return Ok(ok(0)),
    };
    let mut order = max_order(&conn, id).map_err(crate::fail)?;
    let mut count = 0i64;
    for k in &kids {
        let name = match &k.node_name {
            Some(n) if !n.is_empty() => n,
            _ => continue,
        };
        order += 1;
        conn.execute(
            "INSERT INTO xml_node (record_id, parent_node_id, node_name, node_text, node_order, node_attrs)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![rec, id, name, k.node_text, order, attrs_of(k.node_attrs.as_ref()).to_string()],
        )
        .map_err(crate::fail)?;
        count += 1;
    }
    Ok(ok(count))
}

#[derive(Deserialize)]
pub(crate) struct NodeNameQ {
    #[serde(rename = "nodeName")]
    node_name: Option<String>,
}

pub(crate) async fn delete_children(
    State(db): State<Db>,
    Path(id): Path<i64>,
    Query(q): Query<NodeNameQ>,
) -> ApiResult {
    let conn = db.lock().unwrap();
    let rec = match record_of(&conn, id).map_err(crate::fail)? {
        Some(r) => r,
        None => return Ok(ok(0)),
    };
    let nodes = load_nodes(&conn, rec).map_err(crate::fail)?;
    let kids: Vec<i64> = nodes
        .iter()
        .filter(|n| n.parent == Some(id))
        .filter(|n| match q.node_name.as_deref() {
            Some(name) if !name.is_empty() => n.name == name,
            _ => true,
        })
        .map(|n| n.id)
        .collect();
    let ids = subtree_ids(&conn, rec, &kids).map_err(crate::fail)?;
    let n = delete_ids(&conn, &ids).map_err(crate::fail)?;
    Ok(ok(n))
}

#[derive(Deserialize)]
pub(crate) struct ChildrenUpdate {
    #[serde(rename = "nodeName")]
    node_name: Option<String>,
    #[serde(rename = "setText")]
    set_text: Option<String>,
    #[serde(rename = "setAttrs")]
    set_attrs: Option<Value>,
    #[serde(rename = "removeKeys")]
    remove_keys: Option<Vec<String>>,
}

pub(crate) async fn update_children(
    State(db): State<Db>,
    Path(id): Path<i64>,
    Json(body): Json<ChildrenUpdate>,
) -> ApiResult {
    let conn = db.lock().unwrap();
    let rec = match record_of(&conn, id).map_err(crate::fail)? {
        Some(r) => r,
        None => return Ok(ok(0)),
    };
    let nodes = load_nodes(&conn, rec).map_err(crate::fail)?;
    let name_filter = body.node_name.as_deref().filter(|s| !s.is_empty());
    let mut count = 0i64;
    for n in nodes.iter().filter(|n| n.parent == Some(id)) {
        if let Some(f) = name_filter {
            if n.name != f {
                continue;
            }
        }
        let mut attrs = n.attrs.clone();
        apply_set_attrs(&mut attrs, body.set_attrs.as_ref(), body.remove_keys.as_ref());
        let new_text = body.set_text.clone().or_else(|| n.text.clone());
        conn.execute(
            "UPDATE xml_node SET node_text = ?1, node_attrs = ?2 WHERE node_id = ?3",
            params![new_text, attrs.to_string(), n.id],
        )
        .map_err(crate::fail)?;
        count += 1;
    }
    Ok(ok(count))
}

pub(crate) async fn sort_children(State(db): State<Db>, Path(id): Path<i64>) -> ApiResult {
    let conn = db.lock().unwrap();
    let rec = match record_of(&conn, id).map_err(crate::fail)? {
        Some(r) => r,
        None => return Ok(ok(0)),
    };
    let nodes = load_nodes(&conn, rec).map_err(crate::fail)?;
    let mut kids: Vec<&N> = nodes.iter().filter(|n| n.parent == Some(id)).collect();
    if kids.is_empty() {
        return Ok(ok(0));
    }

    // groupOrderJson 为空时降级：按该标签当前最小 node_order 推断组序，组内按 name 数字升序
    let mut group_min: HashMap<&str, i64> = HashMap::new();
    for k in &kids {
        let e = group_min.entry(k.name.as_str()).or_insert(k.order);
        if k.order < *e {
            *e = k.order;
        }
    }
    let gmin = group_min.clone();
    kids.sort_by(|a, b| {
        let ga = *gmin.get(a.name.as_str()).unwrap_or(&i64::MAX);
        let gb = *gmin.get(b.name.as_str()).unwrap_or(&i64::MAX);
        let na = a
            .attrs
            .get("name")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(i64::MAX);
        let nb = b
            .attrs
            .get("name")
            .and_then(|v| v.as_str())
            .and_then(|s| s.parse::<i64>().ok())
            .unwrap_or(i64::MAX);
        (ga, na, a.order, a.id).cmp(&(gb, nb, b.order, b.id))
    });

    for (i, k) in kids.iter().enumerate() {
        if k.order != i as i64 {
            conn.execute(
                "UPDATE xml_node SET node_order = ?1 WHERE node_id = ?2",
                params![i as i64, k.id],
            )
            .map_err(crate::fail)?;
        }
    }
    Ok(ok(kids.len() as i64))
}

// ---------------------------------------------------------------- 按父标签名批量

#[derive(Deserialize)]
pub(crate) struct ChildrenBatchAdd {
    #[serde(rename = "recordId")]
    record_id: i64,
    #[serde(rename = "parentName")]
    parent_name: String,
    #[serde(rename = "parentAttrKey")]
    parent_attr_key: Option<String>,
    #[serde(rename = "parentAttrValues")]
    parent_attr_values: Option<Vec<String>>,
    #[serde(rename = "nodes")]
    nodes: Vec<Child>,
}

pub(crate) async fn add_children_batch(
    State(db): State<Db>,
    Json(body): Json<ChildrenBatchAdd>,
) -> ApiResult {
    let conn = db.lock().unwrap();
    let nodes = load_nodes(&conn, body.record_id).map_err(crate::fail)?;
    let parents: Vec<&N> = nodes
        .iter()
        .filter(|n| n.name == body.parent_name)
        .filter(|n| attr_match(&n.attrs, &body.parent_attr_key, &body.parent_attr_values))
        .collect();

    let mut count = 0i64;
    for p in parents {
        let mut order = max_order(&conn, p.id).map_err(crate::fail)?;
        for k in &body.nodes {
            let name = match &k.node_name {
                Some(n) if !n.is_empty() => n,
                _ => continue,
            };
            order += 1;
            conn.execute(
                "INSERT INTO xml_node (record_id, parent_node_id, node_name, node_text, node_order, node_attrs)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    body.record_id,
                    p.id,
                    name,
                    k.node_text,
                    order,
                    attrs_of(k.node_attrs.as_ref()).to_string()
                ],
            )
            .map_err(crate::fail)?;
            count += 1;
        }
    }
    Ok(ok(count))
}

#[derive(Deserialize)]
pub(crate) struct ChildrenBatchUpdate {
    #[serde(rename = "recordId")]
    record_id: i64,
    #[serde(rename = "parentName")]
    parent_name: String,
    #[serde(rename = "parentAttrKey")]
    parent_attr_key: Option<String>,
    #[serde(rename = "parentAttrValues")]
    parent_attr_values: Option<Vec<String>>,
    #[serde(rename = "nodeName")]
    node_name: Option<String>,
    #[serde(rename = "setText")]
    set_text: Option<String>,
    #[serde(rename = "setAttrs")]
    set_attrs: Option<Value>,
    #[serde(rename = "removeKeys")]
    remove_keys: Option<Vec<String>>,
    #[serde(rename = "childAttrKey")]
    child_attr_key: Option<String>,
    #[serde(rename = "childAttrValues")]
    child_attr_values: Option<Vec<String>>,
}

pub(crate) async fn update_children_batch(
    State(db): State<Db>,
    Json(body): Json<ChildrenBatchUpdate>,
) -> ApiResult {
    let conn = db.lock().unwrap();
    let nodes = load_nodes(&conn, body.record_id).map_err(crate::fail)?;
    let parent_ids: Vec<i64> = nodes
        .iter()
        .filter(|n| n.name == body.parent_name)
        .filter(|n| attr_match(&n.attrs, &body.parent_attr_key, &body.parent_attr_values))
        .map(|n| n.id)
        .collect();
    let name_filter = body.node_name.as_deref().filter(|s| !s.is_empty());

    let mut count = 0i64;
    for n in &nodes {
        if !parent_ids.contains(&n.parent.unwrap_or(-1)) {
            continue;
        }
        if let Some(f) = name_filter {
            if n.name != f {
                continue;
            }
        }
        if !attr_match(&n.attrs, &body.child_attr_key, &body.child_attr_values) {
            continue;
        }
        let mut attrs = n.attrs.clone();
        apply_set_attrs(&mut attrs, body.set_attrs.as_ref(), body.remove_keys.as_ref());
        let new_text = body.set_text.clone().or_else(|| n.text.clone());
        conn.execute(
            "UPDATE xml_node SET node_text = ?1, node_attrs = ?2 WHERE node_id = ?3",
            params![new_text, attrs.to_string(), n.id],
        )
        .map_err(crate::fail)?;
        count += 1;
    }
    Ok(ok(count))
}

#[derive(Deserialize)]
pub(crate) struct ChildrenBatchDeleteQ {
    #[serde(rename = "recordId")]
    record_id: i64,
    #[serde(rename = "parentName")]
    parent_name: String,
    #[serde(rename = "parentAttrKey")]
    parent_attr_key: Option<String>,
    #[serde(rename = "parentAttrValues")]
    parent_attr_values: Option<Vec<String>>,
    #[serde(rename = "nodeName")]
    node_name: Option<String>,
    #[serde(rename = "childAttrKey")]
    child_attr_key: Option<String>,
    #[serde(rename = "childAttrValues")]
    child_attr_values: Option<Vec<String>>,
}

pub(crate) async fn delete_children_batch(
    State(db): State<Db>,
    Query(q): Query<ChildrenBatchDeleteQ>,
) -> ApiResult {
    let conn = db.lock().unwrap();
    let nodes = load_nodes(&conn, q.record_id).map_err(crate::fail)?;
    let parent_ids: Vec<i64> = nodes
        .iter()
        .filter(|n| n.name == q.parent_name)
        .filter(|n| attr_match(&n.attrs, &q.parent_attr_key, &q.parent_attr_values))
        .map(|n| n.id)
        .collect();
    let name_filter = q.node_name.as_deref().filter(|s| !s.is_empty());

    let targets: Vec<i64> = nodes
        .iter()
        .filter(|n| parent_ids.contains(&n.parent.unwrap_or(-1)))
        .filter(|n| match name_filter {
            Some(f) => n.name == f,
            None => true,
        })
        .filter(|n| attr_match(&n.attrs, &q.child_attr_key, &q.child_attr_values))
        .map(|n| n.id)
        .collect();

    let ids = subtree_ids(&conn, q.record_id, &targets).map_err(crate::fail)?;
    let n = delete_ids(&conn, &ids).map_err(crate::fail)?;
    Ok(ok(n))
}

// ---------------------------------------------------------------- 搜索

#[derive(Deserialize)]
pub(crate) struct SearchQ {
    #[serde(rename = "recordId")]
    record_id: i64,
    #[serde(rename = "nodeName")]
    node_name: String,
    #[serde(rename = "attrKey")]
    attr_key: Option<String>,
    #[serde(rename = "attrValue")]
    attr_value: Option<String>,
}

pub(crate) async fn search_nodes(State(db): State<Db>, Query(q): Query<SearchQ>) -> ApiResult {
    let conn = db.lock().unwrap();
    let nodes = load_nodes(&conn, q.record_id).map_err(crate::fail)?;
    let (_, children) = index_forest(&nodes);

    let key = q.attr_key.as_deref().filter(|s| !s.is_empty());
    let mut out: Vec<Value> = Vec::new();
    for (i, n) in nodes.iter().enumerate() {
        if n.name != q.node_name {
            continue;
        }
        if let Some(k) = key {
            let want = q.attr_value.clone().unwrap_or_default();
            let got = match n.attrs.get(k) {
                Some(Value::String(s)) => s.clone(),
                Some(v) => v.to_string(),
                None => String::new(),
            };
            if got != want {
                continue;
            }
        }
        out.push(node_json(&nodes, &children, i));
    }
    Ok(ok(out))
}

// ---------------------------------------------------------------- XML 上传

pub(crate) struct TmpNode {
    pub parent: Option<usize>,
    pub name: String,
    pub text: Option<String>,
    pub attrs: Map<String, Value>,
    pub order: i64,
}

pub(crate) fn parse_xml(bytes: &[u8]) -> Result<Vec<TmpNode>, String> {
    use quick_xml::events::Event;

    let mut reader = quick_xml::Reader::from_reader(bytes);
    reader.config_mut().trim_text(true);

    let mut buf = Vec::new();
    let mut tmps: Vec<TmpNode> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut order: i64 = -1;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                let mut attrs = Map::new();
                for a in e.attributes() {
                    let a = a.map_err(|err| err.to_string())?;
                    let k = String::from_utf8_lossy(a.key.as_ref()).to_string();
                    let v = a
                        .unescape_value()
                        .map_err(|err| err.to_string())?
                        .to_string();
                    attrs.insert(k, Value::String(v));
                }
                order += 1;
                let parent = stack.last().copied();
                tmps.push(TmpNode {
                    parent,
                    name,
                    text: None,
                    attrs,
                    order,
                });
                stack.push(tmps.len() - 1);
            }
            Ok(Event::Empty(e)) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
                let mut attrs = Map::new();
                for a in e.attributes() {
                    let a = a.map_err(|err| err.to_string())?;
                    let k = String::from_utf8_lossy(a.key.as_ref()).to_string();
                    let v = a
                        .unescape_value()
                        .map_err(|err| err.to_string())?
                        .to_string();
                    attrs.insert(k, Value::String(v));
                }
                order += 1;
                tmps.push(TmpNode {
                    parent: stack.last().copied(),
                    name,
                    text: None,
                    attrs,
                    order,
                });
            }
            Ok(Event::Text(t)) => {
                if let Some(ix) = stack.last().copied() {
                    let raw = t.unescape().map_err(|err| err.to_string())?.to_string();
                    let trimmed = raw.trim();
                    if !trimmed.is_empty() && tmps[ix].text.is_none() {
                        tmps[ix].text = Some(trimmed.to_string());
                    }
                }
            }
            Ok(Event::End(_)) => {
                stack.pop();
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(e) => return Err(format!("XML 解析失败: {}", e)),
        }
        buf.clear();
    }
    Ok(tmps)
}

pub(crate) async fn upload_xml(State(db): State<Db>, mut mp: Multipart) -> ApiResult {
    let mut filename = String::from("upload.xml");
    let mut bytes: Vec<u8> = Vec::new();

    while let Some(field) = mp
        .next_field()
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?
    {
        if field.name() == Some("file") {
            if let Some(f) = field.file_name() {
                filename = f.to_string();
            }
            bytes = field
                .bytes()
                .await
                .map_err(|e| (StatusCode::BAD_REQUEST, e.to_string()))?
                .to_vec();
        }
    }

    if bytes.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "未收到文件".to_string()));
    }

    let tmps = parse_xml(&bytes).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    if tmps.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "XML 中没有元素".to_string()));
    }

    let raw = String::from_utf8_lossy(&bytes).to_string();
    let size = bytes.len() as i64;

    let conn = db.lock().unwrap();
    conn.execute(
        "INSERT INTO xml_import_record (file_name, import_time, raw_xml, file_size)
         VALUES (?1, datetime('now','localtime'), ?2, ?3)",
        params![filename, raw, size],
    )
    .map_err(crate::fail)?;
    let record_id: i64 = conn.last_insert_rowid();

    // 按解析顺序插入；父节点一定先于子节点，用 map 定位已插入的父 id
    let mut idmap: HashMap<usize, i64> = HashMap::new();
    for (i, t) in tmps.iter().enumerate() {
        let parent_id = t.parent.and_then(|p| idmap.get(&p).copied());
        conn.execute(
            "INSERT INTO xml_node (record_id, parent_node_id, node_name, node_text, node_order, node_attrs)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                record_id,
                parent_id,
                t.name,
                t.text,
                t.order,
                Value::Object(t.attrs.clone()).to_string()
            ],
        )
        .map_err(crate::fail)?;
        idmap.insert(i, conn.last_insert_rowid());
    }

    Ok(ok(record_id))
}

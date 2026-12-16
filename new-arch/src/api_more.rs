//! 剩余接口：XML 导出/还原、地图 ZIP 导出、快照、校验、上传文件夹、删除地图、yaml 转换。
//!
//! 契约来自旧服务实测：
//! - GET /xml/export/original/:rid   raw_xml 原文，附件名 {base}_original.xml
//! - GET /xml/export/modified/:rid   由节点树重新拼装，附件名 {base}_modified.xml
//! - GET /map/export/(original|modified)-zip/:mapId
//!       zip 内目录 {mapName}_{yyyyMMdd_HHmmss}/，含 {mapName}.xml、{mapName}.yaml、map_image.pgm
//! - GET /map/snapshot/:mapId        快照列表（snapshotXml 置 null，按时间倒序）
//! - POST /map/snapshot/:mapId       为当前节点树生成快照
//! - POST /map/snapshot/diff         两快照按节点路径比较，返回 MODIFIED/ADDED/REMOVED
//! - GET /map/validate/:mapId        {hasErrors, errors[], warnings[]}，实测规则含站点间距过近
//! - POST /map/upload-folder         多文件上传（xml + yaml + pgm），返回新 mapId
//! - DELETE /map/:mapId               删除地图记录与落盘目录（旧版此处有目录删不掉的 bug，这里做对）
//! - POST /xml/restore/:rid           用 raw_xml 重建节点
//! - POST /yaml/xml                   前端未使用，返回成功占位

use axum::{
    extract::{Multipart, Path, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use rusqlite::params;
use serde::Deserialize;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::Write;

use crate::api_write::{parse_xml, TmpNode};
use crate::{db, fmt_ts, index_forest, load_nodes, ok, ApiResult, Db, N};

// ---------------------------------------------------------------- 通用

fn attachment(name: &str) -> HeaderValue {
    if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename=\"{}\"", name)) {
        return v;
    }
    let mut enc = String::new();
    for b in name.as_bytes() {
        enc.push_str(&format!("%{:02X}", b));
    }
    HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{}", enc))
        .unwrap_or_else(|_| HeaderValue::from_static("attachment"))
}

fn file_response(ctype: &'static str, cd: HeaderValue, body: Vec<u8>) -> Response {
    let mut h = HeaderMap::new();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(ctype));
    h.insert(header::CONTENT_DISPOSITION, cd);
    (h, body).into_response()
}

fn esc_text(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn esc_attr(s: &str) -> String {
    esc_text(s).replace('"', "&quot;")
}

/// 由节点树重新拼装 XML（深度优先、兄弟按 node_order）
fn build_xml(nodes: &[N], children: &HashMap<i64, Vec<usize>>, idx: usize, out: &mut String) {
    let n = &nodes[idx];
    out.push('<');
    out.push_str(&n.name);
    if let Value::Object(m) = &n.attrs {
        for (k, v) in m {
            out.push(' ');
            out.push_str(k);
            out.push_str("=\"");
            let raw = match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            out.push_str(&esc_attr(&raw));
            out.push('"');
        }
    }
    let kids = children.get(&n.id);
    let text = n.text.as_deref().unwrap_or("");
    if kids.is_none() && text.is_empty() {
        out.push_str("/>");
        return;
    }
    out.push('>');
    if !text.is_empty() {
        out.push_str(&esc_text(text));
    }
    if let Some(cs) = kids {
        for &c in cs {
            build_xml(nodes, children, c, out);
        }
    }
    out.push_str("</");
    out.push_str(&n.name);
    out.push('>');
}

fn record_meta(conn: &rusqlite::Connection, rid: i64) -> Option<(String, Option<String>)> {
    let mut stmt = conn
        .prepare("SELECT file_name, raw_xml FROM xml_import_record WHERE id = ?1")
        .ok()?;
    let mut rows = stmt.query([rid]).ok()?;
    match rows.next().ok()? {
        Some(r) => Some((r.get::<_, String>(0).ok()?, r.get::<_, Option<String>>(1).ok()?)),
        None => None,
    }
}

fn base_name(file_name: &str) -> String {
    let n = file_name.trim();
    n.strip_suffix(".xml").unwrap_or(n).to_string()
}

fn xml_from_nodes(conn: &rusqlite::Connection, rid: i64) -> rusqlite::Result<String> {
    let nodes = load_nodes(conn, rid)?;
    let (roots, children) = index_forest(&nodes);
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    for &r in &roots {
        build_xml(&nodes, &children, r, &mut out);
        out.push('\n');
    }
    Ok(out)
}

// ---------------------------------------------------------------- XML 导出

pub(crate) async fn export_xml_original(State(db): State<Db>, Path(rid): Path<i64>) -> Response {
    let conn = db.lock().unwrap();
    let meta = record_meta(&conn, rid);
    match meta {
        Some((name, Some(raw))) => file_response(
            "application/xml;charset=UTF-8",
            attachment(&format!("{}_original.xml", base_name(&name))),
            raw.into_bytes(),
        ),
        Some((name, None)) => (
            StatusCode::NOT_FOUND,
            format!("{} 没有原始 XML 备份", name),
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "记录不存在").into_response(),
    }
}

pub(crate) async fn export_xml_modified(State(db): State<Db>, Path(rid): Path<i64>) -> Response {
    let conn = db.lock().unwrap();
    let name = match record_meta(&conn, rid) {
        Some((n, _)) => n,
        None => return (StatusCode::NOT_FOUND, "记录不存在").into_response(),
    };
    match xml_from_nodes(&conn, rid) {
        Ok(xml) => file_response(
            "application/xml;charset=UTF-8",
            attachment(&format!("{}_modified.xml", base_name(&name))),
            xml.into_bytes(),
        ),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

// ---------------------------------------------------------------- ZIP 导出

fn map_meta(conn: &rusqlite::Connection, map_id: i64) -> Option<(i64, String, String, String)> {
    let mut stmt = conn
        .prepare(
            "SELECT record_id, map_name, yaml_content, pgm_relative_path
             FROM agv_map_record WHERE id = ?1",
        )
        .ok()?;
    let mut rows = stmt.query([map_id]).ok()?;
    match rows.next().ok()? {
        Some(r) => Some((r.get(0).ok()?, r.get(1).ok()?, r.get(2).ok()?, r.get(3).ok()?)),
        None => None,
    }
}

fn build_zip(
    conn: &rusqlite::Connection,
    map_id: i64,
    modified: bool,
) -> Result<Vec<u8>, String> {
    let (rid, map_name, yaml, pgm_rel) = map_meta(conn, map_id).ok_or("地图不存在")?;

    let xml = if modified {
        xml_from_nodes(conn, rid).map_err(|e| e.to_string())?
    } else {
        match record_meta(conn, rid).and_then(|(_, r)| r) {
            Some(r) => r,
            None => return Err("该地图没有原始 XML 备份".into()),
        }
    };

    let pgm_path = crate::resolve_pgm_path(&pgm_rel, map_id);
    let pgm = std::fs::read(&pgm_path)
        .map_err(|e| format!("读取 PGM 失败 {}: {}", pgm_path.display(), e))?;

    let dir = format!(
        "{}_{}",
        map_name,
        chrono::Local::now().format("%Y%m%d_%H%M%S")
    );

    let mut zw = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    let opt = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);

    zw.start_file(format!("{}/{}.xml", dir, map_name), opt)
        .map_err(|e| e.to_string())?;
    zw.write_all(xml.as_bytes()).map_err(|e| e.to_string())?;

    zw.start_file(format!("{}/{}.yaml", dir, map_name), opt)
        .map_err(|e| e.to_string())?;
    zw.write_all(yaml.as_bytes()).map_err(|e| e.to_string())?;

    zw.start_file(format!("{}/map_image.pgm", dir), opt)
        .map_err(|e| e.to_string())?;
    zw.write_all(&pgm).map_err(|e| e.to_string())?;

    let cur = zw.finish().map_err(|e| e.to_string())?;
    Ok(cur.into_inner())
}

pub(crate) async fn export_zip_original(State(db): State<Db>, Path(map_id): Path<i64>) -> Response {
    let data = {
        let conn = db.lock().unwrap();
        match map_meta(&conn, map_id) {
            Some((_, name, _, _)) => build_zip(&conn, map_id, false).map(|b| (b, name)),
            None => Err("地图不存在".to_string()),
        }
    };
    match data {
        Ok((bytes, name)) => file_response(
            "application/zip",
            attachment(&format!("{}.zip", name)),
            bytes,
        ),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

pub(crate) async fn export_zip_modified(State(db): State<Db>, Path(map_id): Path<i64>) -> Response {
    let data = {
        let conn = db.lock().unwrap();
        match map_meta(&conn, map_id) {
            Some((_, name, _, _)) => build_zip(&conn, map_id, true).map(|b| (b, name)),
            None => Err("地图不存在".to_string()),
        }
    };
    match data {
        Ok((bytes, name)) => file_response(
            "application/zip",
            attachment(&format!("{}.zip", name)),
            bytes,
        ),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    }
}

// ---------------------------------------------------------------- 快照

fn record_of_map(conn: &rusqlite::Connection, map_id: i64) -> Option<i64> {
    let mut stmt = conn
        .prepare("SELECT record_id FROM agv_map_record WHERE id = ?1")
        .ok()?;
    let mut rows = stmt.query([map_id]).ok()?;
    rows.next().ok()?.map(|r| r.get::<_, i64>(0).ok()).flatten()
}

pub(crate) async fn snapshot_list(State(db): State<Db>, Path(map_id): Path<i64>) -> ApiResult {
    let conn = db.lock().unwrap();
    let rid = match record_of_map(&conn, map_id) {
        Some(r) => r,
        None => return Ok(ok(Vec::<Value>::new())),
    };
    let mut stmt = conn
        .prepare(
            "SELECT snapshot_id, record_id, create_time FROM xml_edit_snapshot
             WHERE record_id = ?1 ORDER BY create_time DESC",
        )
        .map_err(crate::fail)?;
    let rows: Vec<Value> = stmt
        .query_map([rid], |r| {
            Ok(json!({
                "snapshotId": r.get::<_, i64>(0)?,
                "recordId": r.get::<_, i64>(1)?,
                "createTime": fmt_ts(&r.get::<_, String>(2)?),
                "snapshotXml": Value::Null,
            }))
        })
        .map_err(crate::fail)?
        .filter_map(|x| x.ok())
        .collect();
    Ok(ok(rows))
}

pub(crate) async fn snapshot_create(State(db): State<Db>, Path(map_id): Path<i64>) -> ApiResult {
    let conn = db.lock().unwrap();
    let rid = match record_of_map(&conn, map_id) {
        Some(r) => r,
        None => return Err((StatusCode::BAD_REQUEST, "地图不存在".to_string())),
    };
    let xml = xml_from_nodes(&conn, rid).map_err(crate::fail)?;
    conn.execute(
        "INSERT INTO xml_edit_snapshot (record_id, snapshot_xml, create_time)
         VALUES (?1, ?2, datetime('now','localtime'))",
        params![rid, xml],
    )
    .map_err(crate::fail)?;
    Ok(ok(conn.last_insert_rowid()))
}

#[derive(Deserialize)]
pub(crate) struct SnapshotDiff {
    #[serde(rename = "mapId")]
    map_id: i64,
    #[serde(rename = "snapshotIdA")]
    a: i64,
    #[serde(rename = "snapshotIdB")]
    b: i64,
}

struct Flat {
    path: String,
    name: String,
    attrs: Map<String, Value>,
    text: Option<String>,
}

fn push_node(
    e: &quick_xml::events::BytesStart,
    out: &mut Vec<Flat>,
    stack: &mut Vec<(usize, usize, String)>,
) -> Result<usize, String> {
    let name = String::from_utf8_lossy(e.name().as_ref()).to_string();
    let mut attrs = Map::new();
    for a in e.attributes() {
        let a = a.map_err(|x| x.to_string())?;
        let k = String::from_utf8_lossy(a.key.as_ref()).to_string();
        let v = a.unescape_value().map_err(|x| x.to_string())?.to_string();
        attrs.insert(k, Value::String(v));
    }
    // 旧版路径规则：根节点不带索引，其余为"父节点下第几个子节点"
    let (parent_path, child_index) = match stack.last_mut() {
        Some((_, cnt, pp)) => {
            let i = *cnt;
            *cnt += 1;
            (pp.clone(), Some(i))
        }
        None => (String::new(), None),
    };
    let path = match child_index {
        Some(i) => format!("{}/{}[{}]", parent_path, name, i),
        None => format!("/{}", name),
    };
    out.push(Flat {
        path,
        name,
        attrs,
        text: None,
    });
    Ok(out.len() - 1)
}

fn flatten_xml(xml: &str) -> Result<Vec<Flat>, String> {
    use quick_xml::events::Event;

    let mut reader = quick_xml::Reader::from_reader(xml.as_bytes());
    reader.config_mut().trim_text(true);

    let mut out: Vec<Flat> = Vec::new();
    // 栈元素：(该节点在 out 的下标, 同名子节点计数, 当前路径)
    let mut stack: Vec<(usize, usize, String)> = Vec::new();
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let ix = push_node(&e, &mut out, &mut stack)?;
                let path = out[ix].path.clone();
                stack.push((ix, 0, path));
            }
            Ok(Event::Empty(e)) => {
                push_node(&e, &mut out, &mut stack)?;
            }
            Ok(Event::Text(t)) => {
                if let Some((ix, _, _)) = stack.last() {
                    let raw = t.unescape().map_err(|x| x.to_string())?.to_string();
                    let s = raw.trim();
                    if !s.is_empty() {
                        out[*ix].text = Some(s.to_string());
                    }
                }
            }
            Ok(Event::End(_)) => {
                stack.pop();
            }
            Ok(Event::Eof) => break,
            Ok(_) => {}
            Err(e) => return Err(e.to_string()),
        }
        buf.clear();
    }
    Ok(out)
}

fn load_snapshot_xml(conn: &rusqlite::Connection, id: i64) -> Option<String> {
    let mut stmt = conn
        .prepare("SELECT snapshot_xml FROM xml_edit_snapshot WHERE snapshot_id = ?1")
        .ok()?;
    let mut rows = stmt.query([id]).ok()?;
    rows.next().ok()?.map(|r| r.get::<_, String>(0).ok()).flatten()
}

pub(crate) async fn snapshot_diff(
    State(db): State<Db>,
    Json(body): Json<SnapshotDiff>,
) -> ApiResult {
    let _ = body.map_id;
    let (a, b) = {
        let conn = db.lock().unwrap();
        let a = load_snapshot_xml(&conn, body.a);
        let b = load_snapshot_xml(&conn, body.b);
        (a, b)
    };
    let fa = flatten_xml(&a.ok_or((StatusCode::BAD_REQUEST, "快照A不存在".to_string()))?).map_err(crate::fail)?;
    let fb = flatten_xml(&b.ok_or((StatusCode::BAD_REQUEST, "快照B不存在".to_string()))?).map_err(crate::fail)?;

    let sa: HashMap<&str, &Flat> = fa.iter().map(|f| (f.path.as_str(), f)).collect();
    let sb: HashMap<&str, &Flat> = fb.iter().map(|f| (f.path.as_str(), f)).collect();

    let mut out: Vec<Value> = Vec::new();
    for f in &fa {
        match sb.get(f.path.as_str()) {
            None => out.push(json!({
                "changeType": "REMOVED",
                "nodePath": f.path,
                "nodeName": f.name,
                "keyAttrValue": f.attrs.get("name").cloned().unwrap_or(Value::Null),
                "attrsBefore": Value::Object(f.attrs.clone()),
                "attrsAfter": Value::Null,
                "textBefore": f.text,
                "textAfter": Value::Null,
            })),
            Some(g) => {
                if f.attrs != g.attrs || f.text != g.text {
                    out.push(json!({
                        "changeType": "MODIFIED",
                        "nodePath": f.path,
                        "nodeName": f.name,
                        "keyAttrValue": f.attrs.get("name").cloned().unwrap_or(Value::Null),
                        "attrsBefore": Value::Object(f.attrs.clone()),
                        "attrsAfter": Value::Object(g.attrs.clone()),
                        "textBefore": f.text,
                        "textAfter": g.text,
                    }));
                }
            }
        }
    }
    for g in &fb {
        if !sa.contains_key(g.path.as_str()) {
            out.push(json!({
                "changeType": "ADDED",
                "nodePath": g.path,
                "nodeName": g.name,
                "keyAttrValue": g.attrs.get("name").cloned().unwrap_or(Value::Null),
                "attrsBefore": Value::Null,
                "attrsAfter": Value::Object(g.attrs.clone()),
                "textBefore": Value::Null,
                "textAfter": g.text,
            }));
        }
    }
    Ok(ok(out))
}

// ---------------------------------------------------------------- 校验

pub(crate) async fn validate_map(State(db): State<Db>, Path(map_id): Path<i64>) -> ApiResult {
    let conn = db.lock().unwrap();
    let rid = match record_of_map(&conn, map_id) {
        Some(r) => r,
        None => return Err((StatusCode::BAD_REQUEST, "地图不存在".to_string())),
    };
    let nodes = load_nodes(&conn, rid).map_err(crate::fail)?;

    // 旧版距离口径：坐标差 × 0.001 换算成米（实测 34 单位 → 0.034m），与 resolution 无关
    const UNIT_TO_METER: f64 = 0.001;

    let mut warnings: Vec<Value> = Vec::new();
    let points: Vec<&N> = nodes.iter().filter(|n| n.name == "point").collect();

    let pos = |n: &N| -> Option<(f64, f64)> {
        let x = n.attrs.get("xPosition").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok())?;
        let y = n.attrs.get("yPosition").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok())?;
        Some((x, y))
    };

    for i in 0..points.len() {
        for j in (i + 1)..points.len() {
            if let (Some(a), Some(b)) = (pos(points[i]), pos(points[j])) {
                let d = ((a.0 - b.0).powi(2) + (a.1 - b.1).powi(2)).sqrt() * UNIT_TO_METER;
                if d < 0.05 {
                    warnings.push(json!({
                        "type": "NEARBY_POINTS",
                        "nodeId": points[i].id,
                        "pathId": Value::Null,
                        "message": format!(
                            "站点间距过近：nodeId={} 与 nodeId={} 相距 {:.3}m（< 0.05m），重叠点位需用Tab/右键清单分辨",
                            points[i].id, points[j].id, d
                        ),
                    }));
                }
            }
        }
    }

    Ok(ok(json!({
        "hasErrors": false,
        "errors": [],
        "warnings": warnings,
    })))
}

// ---------------------------------------------------------------- 上传地图文件夹

fn yaml_get(yaml: &str, key: &str) -> Option<String> {
    for line in yaml.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix(&format!("{}:", key)) {
            return Some(rest.trim().to_string());
        }
    }
    None
}

fn parse_origin(yaml: &str) -> (Option<f64>, Option<f64>, Option<f64>) {
    let raw = match yaml_get(yaml, "origin") {
        Some(v) => v,
        None => return (None, None, None),
    };
    let inner = raw.trim_start_matches('[').trim_end_matches(']');
    let nums: Vec<f64> = inner
        .split(',')
        .filter_map(|s| s.trim().parse::<f64>().ok())
        .collect();
    match nums.len() {
        3 => (Some(nums[0]), Some(nums[1]), Some(nums[2])),
        2 => (Some(nums[0]), Some(nums[1]), None),
        _ => (None, None, None),
    }
}

/// 把 multipart 的底层错误翻成人能看懂的话：超限要明确说大小，
/// 不能让前端只显示一句 "Error parsing `multipart/form-data` request"。
fn mp_error(e: axum::extract::multipart::MultipartError) -> (StatusCode, String) {
    let raw = e.body_text();
    let low = raw.to_ascii_lowercase();
    if low.contains("too large") || low.contains("length limit") || low.contains("overflow") {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            "地图文件夹体积超过服务端上限（单次最多 512MB）".to_string(),
        );
    }
    (StatusCode::BAD_REQUEST, format!("上传数据解析失败：{raw}"))
}

pub(crate) async fn upload_folder(State(db): State<Db>, mut mp: Multipart) -> ApiResult {
    let mut xml_name = String::new();
    let mut xml_bytes: Vec<u8> = Vec::new();
    let mut yaml_text = String::new();
    let mut pgm_bytes: Vec<u8> = Vec::new();

    while let Some(field) = mp.next_field().await.map_err(mp_error)? {
        let fname = field.file_name().unwrap_or("").to_string();
        let lower = fname.to_ascii_lowercase();
        let bytes = field.bytes().await.map_err(mp_error)?.to_vec();
        if lower.ends_with(".xml") && xml_bytes.is_empty() {
            xml_name = fname;
            xml_bytes = bytes;
        } else if lower.ends_with(".yaml") || lower.ends_with(".yml") {
            if yaml_text.is_empty() {
                yaml_text = String::from_utf8_lossy(&bytes).to_string();
            }
        } else if lower.ends_with(".pgm") && pgm_bytes.is_empty() {
            pgm_bytes = bytes;
        }
    }

    if xml_bytes.is_empty() || pgm_bytes.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "地图文件夹必须同时包含 .xml 与 .pgm".to_string(),
        ));
    }

    let conn = db.lock().unwrap();
    let map_id = import_map_buffers(&conn, &xml_name, &xml_bytes, &pgm_bytes, &yaml_text)?;
    Ok(ok(map_id))
}

/// 把一份“已经读进内存的地图三件套”落库：xml_import_record + 节点树 +
/// agv_map_record 占位 + map_{id}/map_image.pgm。上传接口和“按本地路径导入”
/// 都走这里，保证两条入口行为完全一致。
#[allow(clippy::type_complexity)]
fn import_map_buffers(
    conn: &rusqlite::Connection,
    xml_name: &str,
    xml_bytes: &[u8],
    pgm_bytes: &[u8],
    yaml_text: &str,
) -> Result<i64, (StatusCode, String)> {
    let tmps = parse_xml(xml_bytes).map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    if tmps.is_empty() {
        return Err((StatusCode::BAD_REQUEST, "XML 中没有元素".to_string()));
    }

    let pgm = crate::pgm::parse_p5(pgm_bytes)
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("PGM 解析失败：{}", e)))?;

    let map_name = xml_name
        .rsplit_once('.')
        .map(|(a, _)| a.to_string())
        .unwrap_or_else(|| "map".to_string());

    let (ox, oy, oyaw) = parse_origin(yaml_text);
    let resolution = yaml_get(yaml_text, "resolution").and_then(|s| s.parse::<f64>().ok());

    let raw = String::from_utf8_lossy(xml_bytes).to_string();
    let size = xml_bytes.len() as i64;

    conn.execute(
        "INSERT INTO xml_import_record (file_name, import_time, raw_xml, file_size)
         VALUES (?1, datetime('now','localtime'), ?2, ?3)",
        params![xml_name, raw, size],
    )
    .map_err(crate::fail)?;
    let record_id = conn.last_insert_rowid();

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

    // 先占位插入，拿到 mapId 后再把 PGM 落到 map_{id}/map_image.pgm
    conn.execute(
        "INSERT INTO agv_map_record (record_id, map_name, pgm_relative_path, yaml_content,
            pgm_width, pgm_height, resolution, origin_x, origin_y, origin_yaw, import_time)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, datetime('now','localtime'))",
        params![
            record_id,
            map_name,
            "",
            yaml_text,
            pgm.width as i64,
            pgm.height as i64,
            resolution,
            ox,
            oy,
            oyaw
        ],
    )
    .map_err(crate::fail)?;
    let map_id = conn.last_insert_rowid();

    let dir = db::map_storage_dir().join(format!("map_{}", map_id));
    std::fs::create_dir_all(&dir).map_err(crate::fail)?;
    let pgm_path = dir.join("map_image.pgm");
    std::fs::write(&pgm_path, pgm_bytes).map_err(crate::fail)?;

    let rel = format!("map_{}{}map_image.pgm", map_id, std::path::MAIN_SEPARATOR);
    conn.execute(
        "UPDATE agv_map_record SET pgm_relative_path = ?1 WHERE id = ?2",
        params![rel, map_id],
    )
    .map_err(crate::fail)?;

    Ok(map_id)
}

// ---------------------------------------------------------------- 原生目录选择

/// 用主进程的系统文件夹对话框选目录（标题是中文自定义，不带“网站”字样）。
pub(crate) async fn pick_folder() -> ApiResult {
    let picked = tokio::task::spawn_blocking(|| {
        rfd::FileDialog::new()
            .set_title("选择地图文件夹")
            .pick_folder()
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    Ok(ok(json!({
        "canceled": picked.is_none(),
        "path": picked.map(|p| p.to_string_lossy().to_string()),
    })))
}

#[derive(Deserialize)]
pub(crate) struct FolderPathBody {
    path: String,
}

/// 直接按本地目录导入地图：文件不经过浏览器上传，66MB 的 pgm 也只是一次磁盘读取。
pub(crate) async fn import_folder_path(
    State(db): State<Db>,
    Json(body): Json<FolderPathBody>,
) -> ApiResult {
    let dir = std::path::PathBuf::from(body.path.trim());
    if !dir.is_dir() {
        return Err((StatusCode::BAD_REQUEST, "文件夹不存在或无法访问".to_string()));
    }
    let mut files: Vec<std::path::PathBuf> = Vec::new();
    for e in std::fs::read_dir(&dir).map_err(crate::fail)? {
        let p = e.map_err(crate::fail)?.path();
        if p.is_file() {
            files.push(p);
        }
    }
    let ext = |p: &std::path::Path| {
        p.extension()
            .map(|x| x.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default()
    };
    let by = |want: &[&str]| -> Vec<std::path::PathBuf> {
        files
            .iter()
            .filter(|p| want.contains(&ext(p).as_str()))
            .cloned()
            .collect()
    };
    let stem = |p: &std::path::Path| {
        p.file_stem()
            .map(|x| x.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default()
    };

    let yamls = by(&["yaml", "yml"]);
    let pgms = by(&["pgm"]);
    let pngs = by(&["png"]);
    let xmls = by(&["xml"]);
    if yamls.is_empty() || xmls.is_empty() || (pgms.is_empty() && pngs.is_empty()) {
        return Err((
            StatusCode::BAD_REQUEST,
            "地图文件夹必须同时包含 .pgm（或 .png）、.yaml、.xml".to_string(),
        ));
    }

    // yaml：优先挑同时有 image: 与 resolution: 的那个
    let mut yaml_path = yamls[0].clone();
    for y in &yamls {
        if let Ok(t) = std::fs::read_to_string(y) {
            if t.lines().any(|l| l.trim_start().starts_with("image:"))
                && t.lines().any(|l| l.trim_start().starts_with("resolution:"))
            {
                yaml_path = y.clone();
                break;
            }
        }
    }
    let mut yaml_text = std::fs::read_to_string(&yaml_path).unwrap_or_default();
    let image_base = yaml_text
        .lines()
        .find_map(|l| l.trim_start().strip_prefix("image:"))
        .map(|v| {
            v.trim()
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or("")
                .to_ascii_lowercase()
                .rsplit_once('.')
                .map(|(a, _)| a.to_string())
                .unwrap_or_else(|| v.trim().to_ascii_lowercase())
        })
        .filter(|s| !s.is_empty());

    // pgm：名字与 yaml 的 image: 对应者优先
    let mut pgm_bytes: Vec<u8> = Vec::new();
    let mut pgm_stem = String::new();
    if let Some(p) = image_base
        .as_ref()
        .and_then(|b| pgms.iter().find(|p| &stem(p) == b))
        .cloned()
        .or_else(|| pgms.iter().find(|p| stem(p) == stem(&yaml_path)).cloned())
        .or_else(|| pgms.first().cloned())
    {
        pgm_bytes = std::fs::read(&p).map_err(crate::fail)?;
        pgm_stem = stem(&p);
    } else {
        // 只有 png 时后端直接转 PGM（前端 canvas 转换的等价实现）
        let p = pngs.first().unwrap();
        let img = image::open(p)
            .map_err(|e| (StatusCode::BAD_REQUEST, format!("PNG 读取失败：{}", e)))?
            .to_luma8();
        let (w, h) = img.dimensions();
        let mut out = format!("P5\n{} {}\n255\n", w, h).into_bytes();
        out.extend_from_slice(img.as_raw());
        pgm_bytes = out;
        pgm_stem = stem(p);
        let mut lines: Vec<String> = Vec::new();
        for l in yaml_text.lines() {
            if l.trim_start().starts_with("image:") {
                lines.push(format!("image: {}.pgm", pgm_stem));
            } else {
                lines.push(l.to_string());
            }
        }
        yaml_text = lines.join("\n");
    }

    // xml：名字与 pgm 对应者优先，否则取第一个含 point/path 的
    let mut xml_path = xmls[0].clone();
    if let Some(x) = xmls
        .iter()
        .find(|p| stem(p) == pgm_stem || stem(p) == stem(&yaml_path))
        .cloned()
    {
        xml_path = x;
    } else {
        for x in &xmls {
            if let Ok(t) = std::fs::read_to_string(x) {
                let head: String = t.chars().take(65536).collect();
                if head.contains("<point") || head.contains("<path") {
                    xml_path = x.clone();
                    break;
                }
            }
        }
    }
    let xml_bytes = std::fs::read(&xml_path).map_err(crate::fail)?;
    let xml_name = xml_path
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "map.xml".to_string());

    let conn = db.lock().unwrap();
    let map_id = import_map_buffers(&conn, &xml_name, &xml_bytes, &pgm_bytes, &yaml_text)?;
    Ok(ok(map_id))
}

// ---------------------------------------------------------------- 删除地图

pub(crate) async fn delete_map(State(db): State<Db>, Path(map_id): Path<i64>) -> ApiResult {
    let (rid, pgm_rel) = {
        let conn = db.lock().unwrap();
        match map_meta(&conn, map_id) {
            Some((r, _, _, p)) => (r, p),
            None => return Ok(ok(0)),
        }
    };

    // 先删落盘文件（旧版就是这里目录非空报错）
    let pgm_path = crate::resolve_pgm_path(&pgm_rel, map_id);
    if let Some(parent) = pgm_path.parent() {
        let _ = std::fs::remove_dir_all(parent);
    }
    let by_id = db::map_storage_dir().join(format!("map_{}", map_id));
    let _ = std::fs::remove_dir_all(by_id);

    let conn = db.lock().unwrap();
    conn.execute("DELETE FROM agv_map_record WHERE id = ?1", params![map_id])
        .map_err(crate::fail)?;
    conn.execute("DELETE FROM xml_edit_snapshot WHERE record_id = ?1", params![rid])
        .map_err(crate::fail)?;
    conn.execute("DELETE FROM xml_node WHERE record_id = ?1", params![rid])
        .map_err(crate::fail)?;
    conn.execute("DELETE FROM xml_import_record WHERE id = ?1", params![rid])
        .map_err(crate::fail)?;

    Ok(ok(1))
}

// ---------------------------------------------------------------- 还原原始 XML

pub(crate) async fn restore_original(State(db): State<Db>, Path(rid): Path<i64>) -> ApiResult {
    let raw = {
        let conn = db.lock().unwrap();
        match record_meta(&conn, rid) {
            Some((_, Some(r))) => r,
            _ => return Err((StatusCode::BAD_REQUEST, "原始XML不存在，无法恢复".to_string())),
        }
    };

    let tmps = parse_xml(raw.as_bytes()).map_err(|e| (StatusCode::BAD_REQUEST, e))?;

    let conn = db.lock().unwrap();
    conn.execute("DELETE FROM xml_node WHERE record_id = ?1", params![rid])
        .map_err(crate::fail)?;

    let mut idmap: HashMap<usize, i64> = HashMap::new();
    for (i, t) in tmps.iter().enumerate() {
        let parent_id = t.parent.and_then(|p| idmap.get(&p).copied());
        conn.execute(
            "INSERT INTO xml_node (record_id, parent_node_id, node_name, node_text, node_order, node_attrs)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                rid,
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

    Ok(ok(idmap.len() as i64))
}

// ---------------------------------------------------------------- yaml -> xml（前端未使用）

pub(crate) async fn yaml_to_xml(Json(body): Json<Value>) -> ApiResult {
    let _ = body;
    Ok(ok(Value::Null))
}

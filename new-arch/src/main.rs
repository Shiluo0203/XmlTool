#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::{delete, get, post, put},
    Json, Router,
};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

mod api_more;
mod api_write;
mod db;
mod pgm;
mod ui;

pub(crate) type Db = Arc<Mutex<Connection>>;
pub(crate) type ApiResult = Result<Json<Value>, (StatusCode, String)>;

pub(crate) fn ok<T: serde::Serialize>(data: T) -> Json<Value> {
    Json(json!({ "code": 200, "message": "success", "data": data }))
}

pub(crate) fn fail(e: impl std::fmt::Display) -> (StatusCode, String) {
    (StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
}

/// Java 的 LocalDateTime.toString() 会去掉小数部分末尾的 0，
/// 并且整数秒时不输出小数。这里保持一致，避免前端比较/显示出现差异。
pub(crate) fn fmt_ts(s: &str) -> String {
    let s = s.replace(' ', "T");
    if let Some(pos) = s.find('.') {
        let (base, frac) = s.split_at(pos);
        let frac = &frac[1..];
        if frac.chars().all(|c| c == '0') {
            return base.to_string();
        }
        return format!("{}.{}", base, frac.trim_end_matches('0'));
    }
    s
}

async fn log_req(req: axum::extract::Request, next: axum::middleware::Next) -> axum::response::Response {
    let m = req.method().clone();
    let u = req
        .uri()
        .path_and_query()
        .map(|x| x.as_str().to_string())
        .unwrap_or_default();
    let t0 = std::time::Instant::now();
    let resp = next.run(req).await;
    eprintln!(
        "[req] {} {} -> {} ({} ms)",
        m,
        u,
        resp.status().as_u16(),
        t0.elapsed().as_millis()
    );
    resp
}

fn wait_backend() {
    let addr: std::net::SocketAddr = "127.0.0.1:9964".parse().unwrap();
    for _ in 0..150 {
        if std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(200)).is_ok() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
}

fn main() {
    // 后端（axum + SQLite）跑在独立线程里，前台留给 Tauri 的窗口消息循环
    std::thread::spawn(|| {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("tokio runtime");
        if let Err(e) = rt.block_on(serve()) {
            eprintln!("backend error: {e}");
        }
    });
    wait_backend();

    tauri::Builder::default()
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::External("http://127.0.0.1:9964".parse().unwrap()),
            )
            .title("XmlTool")
            .inner_size(1400.0, 900.0)
            .min_inner_size(1000.0, 680.0)
            .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("failed to run XmlTool");
}

async fn serve() -> anyhow::Result<()> {
    let db_path = db::default_db_path();
    let conn = db::open(&db_path)?;
    let state: Db = Arc::new(Mutex::new(conn));

    // 前端资源默认编译进 exe（单文件）；传目录参数则改读该目录，便于调试前端
    ui::set_fs_dir(std::env::args().nth(1));

    let app = Router::new()
        .route("/xml/record/list", get(record_list))
        .route("/map/list", get(map_list))
        .route("/map/info/:id", get(map_info))
        .route("/map/path-stats/:id", get(map_path_stats))
        .route("/map/:id/pgm", get(map_pgm))
        .route("/xml/node/tree/:rid", get(node_tree))
        .route("/xml/node/page", get(node_page))
        .route("/xml/node/search", get(api_write::search_nodes))
        .route("/xml/upload", post(api_write::upload_xml))
        .route("/xml/node/batch/update", put(api_write::batch_update))
        .route("/xml/node/batch", delete(api_write::batch_delete))
        .route(
            "/xml/node/children/batch",
            post(api_write::add_children_batch)
                .put(api_write::update_children_batch)
                .delete(api_write::delete_children_batch),
        )
        .route(
            "/xml/node/:id/children",
            post(api_write::add_children)
                .put(api_write::update_children)
                .delete(api_write::delete_children),
        )
        .route("/xml/node/:id/children/sort", post(api_write::sort_children))
        .route("/xml/export/original/:rid", get(api_more::export_xml_original))
        .route("/xml/export/modified/:rid", get(api_more::export_xml_modified))
        .route("/xml/restore/:rid", post(api_more::restore_original))
        .route("/map/export/original-zip/:id", get(api_more::export_zip_original))
        .route("/map/export/modified-zip/:id", get(api_more::export_zip_modified))
        .route("/map/snapshot/diff", post(api_more::snapshot_diff))
        .route(
            "/map/snapshot/:id",
            get(api_more::snapshot_list).post(api_more::snapshot_create),
        )
        .route("/map/validate/:id", get(api_more::validate_map))
        .route("/map/upload-folder", post(api_more::upload_folder))
        .route("/map/import-folder", post(api_more::import_folder_path))
        .route("/dialog/pick-folder", post(api_more::pick_folder))
        .route("/map/:id", delete(api_more::delete_map))
        .route("/yaml/xml", post(api_more::yaml_to_xml))
        .route(
            "/xml/node/:id",
            put(api_write::update_node).delete(api_write::delete_node),
        )
        .fallback(ui::handler)
        // axum 默认请求体上限只有 2MB，而地图文件夹里一个 .pgm 就有几十 MB
        //（12744×5434 约 66MB），超限时 multipart 直接报错、前端只看到 Network Error。
        .layer(axum::extract::DefaultBodyLimit::max(512 * 1024 * 1024))
        .layer(axum::middleware::from_fn(log_req))
        .with_state(state);

    let listener = match tokio::net::TcpListener::bind("127.0.0.1:9964").await {
        Ok(l) => l,
        Err(_) => {
            // 端口已占用（多半是已经开着一份），直接返回，窗口会连上已有实例
            return Ok(());
        }
    };

    println!("xml-tool-rs listening on http://127.0.0.1:9964  db={}", db_path.display());
    axum::serve(listener, app).await?;
    Ok(())
}

#[derive(Deserialize)]
struct LimitQ {
    limit: Option<i64>,
}

async fn record_list(
    State(db): State<Db>,
    Query(q): Query<LimitQ>,
) -> ApiResult {
    let limit = q.limit.unwrap_or(10).clamp(1, 1000);
    let conn = db.lock().unwrap();
    let mut stmt = conn
        .prepare("SELECT id, file_name, import_time, file_size FROM xml_import_record ORDER BY import_time DESC LIMIT ?1")
        .map_err(fail)?;
    let rows: Vec<Value> = stmt
        .query_map([limit], |r| {
            Ok(json!({
                "id": r.get::<_, i64>(0)?,
                "fileName": r.get::<_, String>(1)?,
                "importTime": fmt_ts(&r.get::<_, String>(2)?),
                "fileSize": r.get::<_, Option<i64>>(3)?,
            }))
        })
        .map_err(fail)?
        .filter_map(|x| x.ok())
        .collect();
    Ok(ok(rows))
}

const MAP_SELECT: &str = "SELECT m.id, m.record_id, m.map_name, m.yaml_content, m.pgm_width, m.pgm_height,
        m.resolution, m.origin_x, m.origin_y, m.origin_yaw, m.import_time, r.file_name
 FROM agv_map_record m LEFT JOIN xml_import_record r ON r.id = m.record_id";

fn map_row(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, i64>(0)?,
        "recordId": r.get::<_, i64>(1)?,
        "mapName": r.get::<_, String>(2)?,
        "yamlContent": r.get::<_, String>(3)?,
        "pgmWidth": r.get::<_, Option<i64>>(4)?,
        "pgmHeight": r.get::<_, Option<i64>>(5)?,
        "resolution": r.get::<_, Option<f64>>(6)?,
        "originX": r.get::<_, Option<f64>>(7)?,
        "originY": r.get::<_, Option<f64>>(8)?,
        "originYaw": r.get::<_, Option<f64>>(9)?,
        "importTime": fmt_ts(&r.get::<_, String>(10)?),
        "fileName": r.get::<_, Option<String>>(11)?,
    }))
}

async fn map_list(State(db): State<Db>) -> ApiResult {
    let conn = db.lock().unwrap();
    let mut stmt = conn
        .prepare(&format!("{} ORDER BY m.import_time DESC", MAP_SELECT))
        .map_err(fail)?;
    let rows: Vec<Value> = stmt
        .query_map([], |r| map_row(r))
        .map_err(fail)?
        .filter_map(|x| x.ok())
        .collect();
    Ok(ok(rows))
}

async fn map_info(State(db): State<Db>, Path(id): Path<i64>) -> ApiResult {
    let conn = db.lock().unwrap();
    let mut stmt = conn
        .prepare(&format!("{} WHERE m.id = ?1", MAP_SELECT))
        .map_err(fail)?;
    let mut rows = stmt.query_map([id], |r| map_row(r)).map_err(fail)?;
    match rows.next() {
        Some(Ok(v)) => Ok(ok(v)),
        Some(Err(e)) => Err(fail(e)),
        None => Ok(Json(json!({ "code": 404, "message": "map not found", "data": Value::Null }))),
    }
}

/// 路线总长统计：地图下所有 path 节点的 length 求和。
/// length 与点位坐标同单位（毫米），米 = 求和 / 1000；
/// Direct 是两点欧氏距离，Bezier_3 是曲线弧长，直接累加即可，不再自己重算折线。
async fn map_path_stats(State(db): State<Db>, Path(id): Path<i64>) -> ApiResult {
    let conn = db.lock().unwrap();
    let (record_id, resolution) = {
        let mut stmt = conn
            .prepare("SELECT record_id, resolution FROM agv_map_record WHERE id = ?1")
            .map_err(fail)?;
        let mut rows = stmt
            .query_map([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<f64>>(1)?)))
            .map_err(fail)?;
        match rows.next() {
            Some(Ok(v)) => v,
            Some(Err(e)) => return Err(fail(e)),
            None => {
                return Ok(Json(
                    json!({ "code": 404, "message": "map not found", "data": Value::Null }),
                ))
            }
        }
    };

    let mut stmt = conn
        .prepare("SELECT node_attrs FROM xml_node WHERE record_id = ?1 AND node_name = 'path'")
        .map_err(fail)?;
    let attrs: Vec<String> = stmt
        .query_map([record_id], |r| r.get::<_, String>(0))
        .map_err(fail)?
        .filter_map(|x| x.ok())
        .collect();

    let mut total_px = 0f64;
    let mut counted = 0usize;
    let mut by_type: std::collections::BTreeMap<String, (usize, f64)> =
        std::collections::BTreeMap::new();
    for a in &attrs {
        let v: Value = serde_json::from_str(a).unwrap_or(Value::Null);
        let len = v
            .get("length")
            .and_then(|x| {
                x.as_f64()
                    .or_else(|| x.as_str().and_then(|s| s.trim().parse::<f64>().ok()))
            })
            .filter(|x| x.is_finite() && *x > 0.0)
            .unwrap_or(0.0);
        if len > 0.0 {
            total_px += len;
            counted += 1;
        }
        let t = v
            .get("type")
            .and_then(|x| x.as_str())
            .unwrap_or("Other")
            .to_string();
        let e = by_type.entry(t).or_insert((0usize, 0f64));
        e.0 += 1;
        e.1 += len;
    }

    let res = resolution
        .filter(|r| r.is_finite() && *r > 0.0)
        .unwrap_or(0.05);
    // path 的 length 与 point 的 xPosition/yPosition 同一套坐标单位：毫米。
    // 校验依据：地图 15 点位 x 跨度 1,199,581 单位，按毫米算 1199.6 m，
    // 与 pgm 实宽 12744 px × 0.1 m/px = 1274.4 m 吻合（比值 0.94，其余大图同样在 0.9 左右）。
    // 所以换算成米只做 /1000，不能再乘 resolution，否则会放大 100 倍。
    let mm_to_m = 0.001f64;
    let round3 = |v: f64| (v * 1000.0).round() / 1000.0;
    Ok(ok(json!({
        "mapId": id,
        "recordId": record_id,
        "resolution": res,
        "lengthUnit": "mm",
        "pathCount": attrs.len(),
        "countedPaths": counted,
        "totalLengthRaw": round3(total_px),
        "totalMeters": round3(total_px * mm_to_m),
        "byType": by_type
            .iter()
            .map(|(k, (n, l))| json!({ "type": k, "count": n, "meters": round3(*l * mm_to_m) }))
            .collect::<Vec<_>>(),
    })))
}

/// 解析数据库里的 pgm_relative_path，兼容绝对路径、相对 map_storage 的路径，
/// 以及历史数据只存目录名的情况。
pub(crate) fn resolve_pgm_path(raw: &str, map_id: i64) -> PathBuf {
    let store = db::map_storage_dir();
    if !raw.is_empty() {
        let p = PathBuf::from(raw);
        if p.is_absolute() && p.exists() {
            return p;
        }
        let joined = store.join(raw);
        if joined.exists() {
            return joined;
        }
    }
    let by_id = store.join(format!("map_{}", map_id)).join("map_image.pgm");
    if by_id.exists() {
        return by_id;
    }
    store.join("map_storage").join(raw)
}

async fn map_pgm(State(db): State<Db>, Path(id): Path<i64>) -> Response {
    let (raw_path, _w, _h) = {
        let conn = db.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT pgm_relative_path, pgm_width, pgm_height FROM agv_map_record WHERE id = ?1")
            .unwrap();
        let mut rows = stmt.query([id]).unwrap();
        match rows.next() {
            Ok(Some(r)) => (
                r.get::<_, String>(0).unwrap_or_default(),
                r.get::<_, Option<i64>>(1).unwrap_or(None),
                r.get::<_, Option<i64>>(2).unwrap_or(None),
            ),
            _ => (String::new(), None, None),
        }
    };

    let path = resolve_pgm_path(&raw_path, id);
    let bytes = match std::fs::read(&path) {
        Ok(b) => b,
        Err(e) => {
            return (
                StatusCode::NOT_FOUND,
                format!("pgm not found: {} ({})", path.display(), e),
            )
                .into_response()
        }
    };
    let parsed = match pgm::parse_p5(&bytes) {
        Ok(p) => p,
        Err(e) => {
            return (StatusCode::INTERNAL_SERVER_ERROR, format!("pgm parse failed: {}", e))
                .into_response()
        }
    };
    match pgm::to_png(&parsed) {
        Ok(png) => (
            [(header::CONTENT_TYPE, "image/png"), (header::CACHE_CONTROL, "no-store")],
            png,
        )
            .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, format!("png encode failed: {}", e))
            .into_response(),
    }
}

pub(crate) struct N {
    pub id: i64,
    pub rec: i64,
    pub parent: Option<i64>,
    pub name: String,
    pub text: Option<String>,
    pub order: i64,
    pub attrs: Value,
}

pub(crate) fn load_nodes(conn: &Connection, record_id: i64) -> rusqlite::Result<Vec<N>> {
    let mut stmt = conn.prepare(
        "SELECT node_id, record_id, parent_node_id, node_name, node_text, node_order, node_attrs
         FROM xml_node WHERE record_id = ?1",
    )?;
    let rows = stmt.query_map([record_id], |r| {
        let attrs_raw: String = r.get::<_, String>(6).unwrap_or_else(|_| "{}".into());
        Ok(N {
            id: r.get(0)?,
            rec: r.get(1)?,
            parent: r.get(2)?,
            name: r.get(3)?,
            text: r.get(4)?,
            order: r.get(5)?,
            attrs: serde_json::from_str(&attrs_raw).unwrap_or_else(|_| json!({})),
        })
    })?;
    Ok(rows.filter_map(|x| x.ok()).collect())
}

pub(crate) fn index_forest(nodes: &[N]) -> (Vec<usize>, HashMap<i64, Vec<usize>>) {
    let mut children: HashMap<i64, Vec<usize>> = HashMap::new();
    let mut roots: Vec<usize> = Vec::new();
    for (i, n) in nodes.iter().enumerate() {
        match n.parent {
            Some(p) => children.entry(p).or_default().push(i),
            None => roots.push(i),
        }
    }
    let key = |i: &usize| (nodes[*i].order, nodes[*i].id);
    for v in children.values_mut() {
        v.sort_by_key(key);
    }
    roots.sort_by_key(key);
    (roots, children)
}

pub(crate) fn node_json(nodes: &[N], children: &HashMap<i64, Vec<usize>>, idx: usize) -> Value {
    let n = &nodes[idx];
    // 树接口里 Java 始终给 children 一个数组（叶子是空数组 []），不能给 null
    let child_json: Value = Value::Array(
        children
            .get(&n.id)
            .map(|cs| cs.iter().map(|&c| node_json(nodes, children, c)).collect())
            .unwrap_or_default(),
    );
    json!({
        "nodeId": n.id,
        "recordId": n.rec,
        "parentNodeId": n.parent,
        "nodeName": n.name,
        "nodeText": n.text,
        "nodeAttrs": n.attrs,
        "nodeOrder": n.order,
        "children": child_json,
    })
}

pub(crate) fn flatten(nodes: &[N], children: &HashMap<i64, Vec<usize>>, idx: usize, out: &mut Vec<usize>) {
    out.push(idx);
    if let Some(cs) = children.get(&nodes[idx].id) {
        for &c in cs {
            flatten(nodes, children, c, out);
        }
    }
}

async fn node_tree(State(db): State<Db>, Path(rid): Path<i64>) -> ApiResult {
    let conn = db.lock().unwrap();
    let nodes = load_nodes(&conn, rid).map_err(fail)?;
    if nodes.is_empty() {
        return Ok(Json(json!({ "code": 404, "message": "record not found", "data": Value::Null })));
    }
    let (roots, children) = index_forest(&nodes);
    let idx = *roots.first().unwrap_or(&0);
    Ok(ok(node_json(&nodes, &children, idx)))
}

#[derive(Deserialize)]
struct PageQ {
    #[serde(rename = "recordId")]
    record_id: i64,
    page: Option<i64>,
    size: Option<i64>,
}

async fn node_page(State(db): State<Db>, Query(q): Query<PageQ>) -> ApiResult {
    let page = q.page.unwrap_or(1).max(1);
    let size = q.size.unwrap_or(20).clamp(1, 500);
    let conn = db.lock().unwrap();
    let nodes = load_nodes(&conn, q.record_id).map_err(fail)?;
    let (roots, children) = index_forest(&nodes);

    let mut flat: Vec<usize> = Vec::with_capacity(nodes.len());
    for &r in &roots {
        flatten(&nodes, &children, r, &mut flat);
    }

    let total = flat.len() as i64;
    let pages = if total == 0 { 1 } else { (total + size - 1) / size };
    let skip = ((page - 1) * size) as usize;
    let records: Vec<Value> = flat
        .iter()
        .skip(skip)
        .take(size as usize)
        .map(|&i| {
            let n = &nodes[i];
            json!({
                "nodeId": n.id,
                "recordId": n.rec,
                "parentNodeId": n.parent,
                "nodeName": n.name,
                "nodeText": n.text,
                "nodeAttrs": n.attrs,
                "nodeOrder": n.order,
                "children": Value::Null,
            })
        })
        .collect();

    // 字段与 MyBatis-Plus 的 Page 序列化结果保持一致
    Ok(ok(json!({
        "records": records,
        "total": total,
        "size": size,
        "current": page,
        "orders": [],
        "optimizeCountSql": true,
        "searchCount": true,
        "maxLimit": Value::Null,
        "countId": Value::Null,
        "pages": pages,
    })))
}

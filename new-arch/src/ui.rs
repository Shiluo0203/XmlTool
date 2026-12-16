//! 前端静态资源：默认编译进 exe（单文件分发）；
//! 若启动时传了目录参数，则改读该目录，方便改前端时不用重编译。

use axum::{
    http::{header, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use include_dir::{include_dir, Dir};
use std::path::Path;
use std::sync::OnceLock;

static UI: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/static");
static FS_DIR: OnceLock<String> = OnceLock::new();

pub fn set_fs_dir(dir: Option<String>) {
    if let Some(d) = dir {
        let _ = FS_DIR.set(d);
    }
}

fn mime(path: &str) -> &'static str {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        "json" => "application/json; charset=utf-8",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "txt" | "map" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn load(path: &str) -> Option<Vec<u8>> {
    if let Some(dir) = FS_DIR.get() {
        let p = Path::new(dir).join(path);
        if p.is_file() {
            return std::fs::read(p).ok();
        }
        return None;
    }
    UI.get_file(path).map(|f| f.contents().to_vec())
}

pub async fn handler(uri: Uri) -> Response {
    let raw = uri.path().trim_start_matches('/');
    let path = if raw.is_empty() { "index.html" } else { raw };

    if let Some(bytes) = load(path) {
        return (
            [
                (header::CONTENT_TYPE, mime(path)),
                (header::CACHE_CONTROL, "no-cache"),
            ],
            bytes,
        )
            .into_response();
    }

    // SPA fallback：未知路径统一返回 index.html（必须 200，前端路由才能工作）
    match load("index.html") {
        Some(bytes) => (
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            bytes,
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "index.html not found").into_response(),
    }
}

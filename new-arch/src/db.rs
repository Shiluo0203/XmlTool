use anyhow::Result;
use rusqlite::Connection;
use std::path::PathBuf;

/// 与旧版一致，数据放在用户目录下，地图文件沿用 map_storage 目录，
/// 这样迁移时不需要搬动几 GB 的 PGM。
pub fn home_dir() -> PathBuf {
    let base = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    PathBuf::from(base).join(".xml-tool")
}

pub fn default_db_path() -> PathBuf {
    let p = home_dir().join("xmltool.db");
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    p
}

pub fn map_storage_dir() -> PathBuf {
    home_dir().join("map_storage")
}

pub fn open(path: &PathBuf) -> Result<Connection> {
    let conn = Connection::open(path)?;
    conn.pragma_update(None, "journal_mode", "WAL")?;
    conn.pragma_update(None, "foreign_keys", "ON")?;
    init_schema(&conn)?;
    Ok(conn)
}

fn init_schema(conn: &Connection) -> Result<()> {
    // 与旧版 init.sql 一一对应，仅把 PG 的 jsonb/BIGSERIAL 换成 SQLite 对应类型。
    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS xml_import_record (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            file_name   TEXT    NOT NULL,
            import_time TEXT    NOT NULL,
            raw_xml     TEXT,
            file_size   INTEGER,
            remark      TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_import_time ON xml_import_record(import_time);

        CREATE TABLE IF NOT EXISTS xml_node (
            node_id        INTEGER PRIMARY KEY AUTOINCREMENT,
            record_id      INTEGER NOT NULL,
            parent_node_id INTEGER,
            node_name      TEXT    NOT NULL,
            node_text      TEXT,
            node_order     INTEGER NOT NULL DEFAULT 0,
            node_attrs     TEXT    NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_record_id ON xml_node(record_id);
        CREATE INDEX IF NOT EXISTS idx_parent_node ON xml_node(parent_node_id);

        CREATE TABLE IF NOT EXISTS xml_edit_snapshot (
            snapshot_id  INTEGER PRIMARY KEY AUTOINCREMENT,
            record_id    INTEGER NOT NULL,
            snapshot_xml TEXT    NOT NULL,
            create_time  TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_record_snapshot ON xml_edit_snapshot(record_id);

        CREATE TABLE IF NOT EXISTS agv_map_record (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            record_id         INTEGER NOT NULL,
            map_name          TEXT    NOT NULL,
            pgm_relative_path TEXT    NOT NULL,
            yaml_content      TEXT    NOT NULL,
            pgm_width         INTEGER,
            pgm_height        INTEGER,
            resolution        REAL,
            origin_x          REAL,
            origin_y          REAL,
            origin_yaw        REAL,
            import_time       TEXT    NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_agv_map_record_id ON agv_map_record(record_id);
        "#,
    )?;
    Ok(())
}

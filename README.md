# XmlTool

XmlTool 是一个基于 Tauri 2 + Rust + SQLite 的 XML 文档解析编辑与 AGV 地图管理桌面工具（Windows）。

![文档节点查看](docs/screenshots/node-detail.png)

## 当前版本

- 版本：`0.1.2`
- Windows：`release/XmlTool-0.1.2.exe`
- 运行需要 WebView2 Runtime（Windows 10/11 通常已自带）

## 功能

- XML 文档导入与解析：上传 XML 后拆分为节点树并存入 SQLite
- 文档节点查看：树形视图 / 分页表格视图，支持按标签递归检索、按属性名和值精确匹配
- 节点编辑：节点文本与属性修改、批量修改属性、子节点增加 / 删除 / 排序
- 版本与导出：原始 XML 与编辑后 XML 导出、编辑快照恢复
- 地图管理：地图列表、PGM 地图渲染、点位与路线编辑、贝塞尔曲线、路径总长统计
- 本地存储：SQLite 数据库位于 `%USERPROFILE%\.xml-tool\xmltool.db`，地图文件位于 `%USERPROFILE%\.xml-tool\map_storage`

## 界面截图

| 地图编辑 | 文档节点（树形视图） |
| --- | --- |
| ![地图编辑](docs/screenshots/map-editor.png) | ![文档节点](docs/screenshots/node-tree.png) |

## 从源码构建

源码位于 `new-arch/`。前端为预构建静态资源（`static/`），由 `include_dir!` 在编译期嵌入可执行文件；后端使用 axum 监听本机 `127.0.0.1:9964`。

```bash
cd new-arch
cargo build --release
```

Windows 产物为 `new-arch/target/release/xml-tool-rs.exe`，可直接运行，或按 `tauri.conf.json` 的窗口配置打包为桌面程序。

需要 Rust 稳定版工具链和 Microsoft Edge WebView2 Runtime。

## 目录结构

- `new-arch/src/`：Rust 后端（HTTP 接口、SQLite、PGM 解析、静态资源服务）
- `new-arch/static/`：内嵌前端页面与资源（`assets/` 内含皮肤与交互增强脚本 `skin-sshtools.css`、`override.css`、`enhance.js`）
- `new-arch/icons/`：应用图标
- `release/`：可执行文件发布目录
- `优化记录-20261218.md`：界面与交互迭代记录
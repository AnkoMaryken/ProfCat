// ================================================
// src/system.rs — 系统级桥（设置窗口 / 外部链接）
// ================================================
// V9.2 新增：
//   open_settings_window() —— 显示「设置」独立窗口（个人中心 / 同步设置 / API 管理）
//   open_external(url)     —— 用系统默认程序打开 http(s) 或 mailto 链接（错误结果反馈用）
//
// 设计说明：
//   · 设置窗口**在 tauri.conf.json 中声明**（label = "settings"、visible = false），
//     而不是运行时用 WebviewWindowBuilder 创建 —— 因为 additionalBrowserArgs
//     （`--no-sandbox` 等）必须与主窗口完全一致，否则该窗口的 localStorage 会失效
//     （项目已知坑：WebView2 storage service 子进程被安全策略拦 → 跨次即失）。
//     在配置里声明可保证参数一字不差。
//   · open_external 只放行 http/https/mailto 三种前缀，避免被当成任意命令执行入口。
// ================================================
use base64::Engine;
use serde::Deserialize;
use tauri::Manager;

/// Windows：静默启动外部程序。
/// 背景（用户反馈）：点「打开网页」「打开文件夹」等按钮时会闪一下 cmd 控制台窗口。
/// 原因是 std::process::Command 启动 cmd.exe 时默认会新建控制台。
/// 这里加 CREATE_NO_WINDOW(0x08000000) 标志，控制台完全不显示。
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(target_os = "windows")]
fn hidden_command(program: &str) -> std::process::Command {
    let mut c = std::process::Command::new(program);
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

/// 显示并聚焦主窗口（V10.0：从托盘/下载中心唤回窗口用）
#[tauri::command]
pub async fn app_show_main(app: tauri::AppHandle) -> Result<(), String> {
    crate::tray::show_main(&app);
    Ok(())
}

/// 是否请求打开「下载中心」（托盘菜单点的；取走即清零）
#[tauri::command]
pub async fn app_take_open_center() -> Result<bool, String> {
    Ok(crate::tray::take_open_center())
}

/// 显示并聚焦「设置」窗口
///
/// 该窗口在 tauri.conf.json 中声明（启动时隐藏），正常情况下**始终存在**：
/// main.rs 的 setup 已拦截关闭请求改为隐藏，故可反复打开。
/// 这里的重建分支只是兜底 —— 万一窗口仍被销毁（例如极端情况下的 WebView 崩溃），
/// 也能按同样参数重建，而不是把「设置窗口未创建」抛给用户。
#[tauri::command]
pub async fn open_settings_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("settings") {
        win.show().map_err(|e| format!("显示设置窗口失败：{}", e))?;
        win.set_focus().map_err(|e| format!("聚焦设置窗口失败：{}", e))?;
        return Ok(());
    }

    // ---- 兜底重建（参数须与 tauri.conf.json 的 settings 窗口保持一致）----
    let win = tauri::WebviewWindowBuilder::new(
        &app,
        "settings",
        tauri::WebviewUrl::App("pages/settings.html".into()),
    )
    .title("设置 — Prof.Cat")
    .inner_size(920.0, 680.0)
    .min_inner_size(720.0, 520.0)
    .resizable(true)
    .center()
    // 与主窗口一致：自绘标题栏
    .decorations(false)
    .additional_browser_args(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --no-sandbox",
    )
    .build()
    .map_err(|e| format!("创建设置窗口失败：{}", e))?;

    win.set_focus().map_err(|e| format!("聚焦设置窗口失败：{}", e))?;
    Ok(())
}

/// 显示（或首次创建）「纪年小窗」
///
/// 一个可缩得很小、且**可置顶**的独立窗口，用于随手查年份并复制。
///
/// 该窗口**刻意不在 tauri.conf.json 中声明**，而是首次调用时懒创建：
/// ① 省下启动开销（不必开机就建第二个 webview）；
/// ② 创建参数集中在这里，便于与主窗口保持一致的 WebView2 参数。
///
/// additionalBrowserArgs 必须与主窗口一字不差（否则该窗口的 localStorage/
/// 剪贴板行为异常，这是本项目已知坑），故这里显式复制同一串参数。
#[tauri::command]
pub async fn open_mini_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("mini") {
        win.show().map_err(|e| format!("显示纪年小窗失败：{}", e))?;
        win.set_focus().map_err(|e| format!("聚焦纪年小窗失败：{}", e))?;
        return Ok(());
    }

    let win = tauri::WebviewWindowBuilder::new(
        &app,
        "mini",
        tauri::WebviewUrl::App("mini.html".into()),
    )
    .title("纪年小窗 — Prof.Cat")
    .inner_size(460.0, 620.0)
    .min_inner_size(340.0, 380.0)
    .resizable(true)
    .always_on_top(true)
    .center()
    .decorations(false)
    .additional_browser_args(
        "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --no-sandbox",
    )
    .build()
    .map_err(|e| format!("创建纪年小窗失败：{}", e))?;

    // 关闭即隐藏：窗口对象始终存活，可反复打开（与设置窗口同一策略）
    let w = win.clone();
    win.on_window_event(move |ev| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
            api.prevent_close();
            let _ = w.hide();
        }
    });

    win.set_focus().map_err(|e| format!("聚焦纪年小窗失败：{}", e))?;
    Ok(())
}

/// 返回程序版本号（唯一来源：tauri.conf.json / Cargo.toml）/// 设置窗口的版本信息直接问 Rust 要，避免在页面里再复制一份版本字符串（易失同步）。
#[tauri::command]
pub fn app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

// ============================================================
// V9.3：导出文件与打开
// ------------------------------------------------------------
// 背景（用户反馈）：导出 CSV / Markdown 时文件直接落到某个文件夹，
// 用户不知道落在哪里、也没法打开。改为：
//   ① 由 Rust 明确写到**下载目录**并把**绝对路径**回传给前端；
//   ② 前端在主界面右下角弹横条通知，带「打开文件 / 打开所在文件夹」按钮；
//   ③ 按钮通过 open_path / reveal_path 调系统默认程序打开。
// 这样路径是可知且可见的，不再是「不知道下哪了」。
// ============================================================

/// 把文件名里的非法字符换成下划线（各平台通吃）
fn sanitize_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c == '\\' || c == '/' || c == ':' || c == '*' || c == '?' || c == '"' || c == '<'
                || c == '>' || c == '|' || (c as u32) < 0x20
            {
                '_'
            } else {
                c
            }
        })
        .collect();
    let t = cleaned.trim().trim_matches('.').to_string();
    if t.is_empty() {
        "导出.txt".to_string()
    } else {
        t
    }
}

/// 若同名文件已存在，追加 " (1)"、" (2)" … 直到不冲突
fn unique_path(dir: &std::path::Path, name: &str) -> std::path::PathBuf {
    let p = dir.join(name);
    if !p.exists() {
        return p;
    }
    let path = std::path::Path::new(name);
    let stem = path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "导出".to_string());
    let ext = path
        .extension()
        .map(|s| format!(".{}", s.to_string_lossy()))
        .unwrap_or_default();
    for i in 1..1000 {
        let cand = dir.join(format!("{} ({}){}", stem, i, ext));
        if !cand.exists() {
            return cand;
        }
    }
    dir.join(format!("{} (new){}", stem, ext))
}

/// 保存导出文件到系统下载目录，返回绝对路径
#[tauri::command]
pub async fn save_export(
    app: tauri::AppHandle,
    name: String,
    content: String,
) -> Result<String, String> {
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| format!("取下载目录失败：{}", e))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败：{}", e))?;
    let path = unique_path(&dir, &sanitize_file_name(&name));
    // 带 BOM 的 UTF-8：Excel 打开 CSV 才不会把中文显示成乱码
    let mut bytes: Vec<u8> = Vec::with_capacity(content.len() + 3);
    if path
        .extension()
        .map(|e| e.eq_ignore_ascii_case("csv"))
        .unwrap_or(false)
    {
        bytes.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    bytes.extend_from_slice(content.as_bytes());
    std::fs::write(&path, bytes).map_err(|e| format!("写入文件失败：{}", e))?;
    Ok(path.to_string_lossy().to_string())
}

// ============================================================
// V13.0：二进制导出（古籍叙录 .docx）
// ------------------------------------------------------------
// 既有 save_export 走 String（CSV / Markdown 等文本），而 .docx 是二进制，
// 不能按 UTF-8 字符串传输。前端 xulu-docx.js 把字节编码成 base64 传进来，
// 这里解码后原样写盘 —— 仍复用 unique_path / sanitize_file_name，
// 与其它导出行为一致：落到系统下载目录、同名自动加「(1)」、回传绝对路径。
// ============================================================

/// 二进制导出请求：name 为文件名（含扩展名），data_b64 为文件内容的 base64
#[derive(Deserialize)]
pub struct SaveBytesRequest {
    name: String,
    data_b64: String,
}

/// 保存二进制导出文件（.docx 等）到系统下载目录，返回绝对路径
#[tauri::command]
pub async fn save_export_bytes(
    app: tauri::AppHandle,
    req: SaveBytesRequest,
) -> Result<String, String> {
    // 兼容 data:...;base64,xxx 形式（前端若把 toDataURL 结果直接传来也能用）
    let raw = req.data_b64.trim();
    let b64 = match raw.find(',') {
        Some(i) if raw.starts_with("data:") => &raw[i + 1..],
        _ => raw,
    };
    if b64.is_empty() {
        return Err("导出内容为空".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|e| format!("解析导出内容失败（base64）：{}", e))?;
    if bytes.is_empty() {
        return Err("导出内容为空".into());
    }
    let dir = app
        .path()
        .download_dir()
        .map_err(|e| format!("取下载目录失败：{}", e))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建下载目录失败：{}", e))?;
    let path = unique_path(&dir, &sanitize_file_name(&req.name));
    std::fs::write(&path, &bytes).map_err(|e| format!("写入文件失败：{}", e))?;
    Ok(path.to_string_lossy().to_string())
}

/// 用系统默认程序打开文件
#[tauri::command]
pub async fn open_path(path: String) -> Result<(), String> {
    let p = std::path::PathBuf::from(path.trim());
    if !p.exists() {
        return Err("文件不存在（可能已被移动或删除）".into());
    }
    #[cfg(target_os = "windows")]
    {
        hidden_command("cmd")
            .args(["/C", "start", "", &p.to_string_lossy()])
            .spawn()
            .map_err(|e| format!("打开文件失败：{}", e))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&p)
            .spawn()
            .map_err(|e| format!("打开文件失败：{}", e))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&p)
            .spawn()
            .map_err(|e| format!("打开文件失败：{}", e))?;
        Ok(())
    }
}

/// 在资源管理器中打开文件所在文件夹
/// 说明：刻意**不**用 `explorer /select,`（该写法对含空格/中文路径的转义很挑剔），
///       直接打开父目录最稳，且同样达到「让我知道文件在哪」的目的。
#[tauri::command]
pub async fn reveal_path(path: String) -> Result<(), String> {
    let p = std::path::PathBuf::from(path.trim());
    let dir = if p.is_dir() {
        p.clone()
    } else {
        p.parent()
            .map(|x| x.to_path_buf())
            .unwrap_or_else(|| p.clone())
    };
    if !dir.exists() {
        return Err("文件夹不存在（可能已被移动或删除）".into());
    }
    #[cfg(target_os = "windows")]
    {
        hidden_command("explorer")
            .arg(dir.to_string_lossy().as_ref())
            .spawn()
            .map_err(|e| format!("打开文件夹失败：{}", e))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("打开文件夹失败：{}", e))?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|e| format!("打开文件夹失败：{}", e))?;
        Ok(())
    }
}

/// 设置窗口当前是否可见（供自动化探针取证 —— CDP 侧无法可靠判断原生窗口可见性）
#[tauri::command]
pub async fn settings_window_visible(app: tauri::AppHandle) -> Result<bool, String> {
    match app.get_webview_window("settings") {
        Some(w) => w.is_visible().map_err(|e| e.to_string()),
        None => Ok(false),
    }
}

/// 用系统默认程序打开外部链接（当前仅用于错误结果反馈的邮件撰写）
#[tauri::command]
pub async fn open_external(url: String) -> Result<(), String> {
    let u = url.trim();
    if !(u.starts_with("mailto:") || u.starts_with("https://") || u.starts_with("http://")) {
        return Err("仅允许打开 http(s) 或 mailto 链接".into());
    }

    #[cfg(target_os = "windows")]
    {
        // cmd /C start "" "<url>" —— 第一个空串是窗口标题占位，
        // 否则 start 会把带引号的 URL 当成标题而不去打开。
        hidden_command("cmd")
            .args(["/C", "start", "", u])
            .spawn()
            .map_err(|e| format!("调用系统默认程序失败：{}", e))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(u)
            .spawn()
            .map_err(|e| format!("调用系统默认程序失败：{}", e))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(u)
            .spawn()
            .map_err(|e| format!("调用系统默认程序失败：{}", e))?;
        Ok(())
    }
}


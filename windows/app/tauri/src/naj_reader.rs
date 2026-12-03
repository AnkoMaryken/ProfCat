// ================================================
// src/naj_reader.rs — 国立公文書館デジタルアーカイブ 在线阅读取图桥
// ================================================
// 为什么需要它（实测 2026-10）：
//   1) 阅读器要按页取 IIIF Image API 图（/api/content/item/.../full/!2400,2400/0/default.jpg）；
//   2) 原站图像响应带 Access-Control-Allow-Origin:*，但 **Cache-Control: no-store**，
//      每翻回一页都会重新走一次缓慢的原站请求（实测单页 2–6 秒）；
//   3) 桌面 WebView 直接 <img src="https://…"> 虽能显示，却无法可靠落盘缓存，
//      也无法统一限制站点、大小与超时。
//
// 因此：由 Rust 取字节 → 本机缓存 → 以 data URL 交给前端 <img>。
// 缓存只存用户当前阅读过的页，按 URL 的 SHA-256 命名，超过上限按最久未用淘汰。
//
// 安全约束：
//   · 只允许 https://www.digital.archives.go.jp/api/content/item/…（复用 naj_db 的
//     主机/路径/上跳校验，再收紧到图像端点）；
//   · 禁止跟随重定向（防止越出白名单）；
//   · 单页上限 32MB，超时 60 秒。
// ================================================
use base64::Engine;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

const HOST: &str = "www.digital.archives.go.jp";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36";
/// 单页图像上限（3000px JPEG 实测约 650KB，32MB 留足余量）
const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;
/// 本地缓存上限；超过后按最近修改时间淘汰到目标值
const MAX_CACHE_BYTES: u64 = 512 * 1024 * 1024;
const TRIM_CACHE_BYTES: u64 = 384 * 1024 * 1024;
const MAX_ATTEMPTS: u32 = 2;

#[derive(Serialize)]
pub struct ReaderImage {
    pub url: String,
    pub bytes: usize,
    pub cached: bool,
    pub mime: String,
    pub data_url: String,
}

/// 阅读器取图只允许 IIIF 内容端点（比 naj_db 的通用白名单更窄）
pub(crate) fn reader_url_allowed(url: &str) -> bool {
    if !crate::naj_db::url_allowed(url) {
        return false;
    }
    let rest = match url.strip_prefix("https://") {
        Some(r) => r,
        None => return false,
    };
    let path = match rest.find('/') {
        Some(i) => &rest[i..],
        None => return false,
    };
    let path_only = path.split(['?', '#']).next().unwrap_or("");
    path_only.starts_with("/api/content/item/")
}

fn cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let base = app
        .path()
        .app_cache_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("kanseki-naj-reader"));
    let dir = base.join("naj-reader");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("创建阅读缓存目录失败（{}）：{}", dir.display(), e))?;
    Ok(dir)
}

fn cache_path(dir: &Path, url: &str) -> PathBuf {
    let mut h = Sha256::new();
    h.update(url.as_bytes());
    let hex = format!("{:x}", h.finalize());
    dir.join(format!("{}.img", hex))
}

fn is_image_bytes(bytes: &[u8]) -> bool {
    (bytes.len() >= 3 && bytes[0] == 0xFF && bytes[1] == 0xD8 && bytes[2] == 0xFF)
        || (bytes.len() >= 8
            && bytes[0..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        || (bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP")
        || (bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a"))
}

fn detect_mime(bytes: &[u8]) -> &'static str {
    if bytes.len() >= 8
        && bytes[0..8] == [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
    {
        "image/png"
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        "image/webp"
    } else if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        "image/gif"
    } else {
        "image/jpeg"
    }
}

fn read_cached(path: &Path) -> Option<Vec<u8>> {
    let data = std::fs::read(path).ok()?;
    if data.len() < 128 || data.len() > MAX_IMAGE_BYTES || !is_image_bytes(&data) {
        let _ = std::fs::remove_file(path);
        return None;
    }
    Some(data)
}

fn write_cached(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("创建缓存目录失败（{}）：{}", parent.display(), e))?;
    }
    let tmp = path.with_extension(format!(
        "part-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    std::fs::write(&tmp, data).map_err(|e| format!("写入阅读缓存失败：{}", e))?;
    match std::fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            // 另一个并发请求已经写好了同名缓存：视为成功
            if path.exists() {
                Ok(())
            } else {
                Err(format!("保存阅读缓存失败：{}", e))
            }
        }
    }
}

/// 缓存超过上限时，按 mtime 从旧到新删除，保到 TRIM_CACHE_BYTES 以下。
/// 失败不影响本次取图（缓存只是加速层）。
fn trim_cache(dir: &Path) {
    let rd = match std::fs::read_dir(dir) {
        Ok(rd) => rd,
        Err(_) => return,
    };
    let mut files: Vec<(std::time::SystemTime, u64, PathBuf)> = Vec::new();
    let mut total: u64 = 0;
    for ent in rd.flatten() {
        let p = ent.path();
        let md = match ent.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        if !md.is_file() {
            continue;
        }
        let mtime = md.modified().unwrap_or(std::time::UNIX_EPOCH);
        total += md.len();
        files.push((mtime, md.len(), p));
    }
    if total <= MAX_CACHE_BYTES {
        return;
    }
    files.sort_by_key(|f| f.0);
    for (_t, len, p) in files {
        if total <= TRIM_CACHE_BYTES {
            break;
        }
        if std::fs::remove_file(&p).is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

/// 全局 HTTP 客户端：复用连接/TLS 会话。
/// 旧实现每取一页新建一个 Client，每页都要重新 TLS 握手（实测占 1–3 秒），
/// 是阅读器「打开很慢」的主要原因之一。
static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();

fn http_client() -> Result<&'static reqwest::blocking::Client, String> {
    CLIENT
        .get_or_init(|| {
            reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(60))
                .connect_timeout(Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .user_agent(UA)
                .build()
                .map_err(|e| format!("创建 HTTP 客户端失败：{}", e))
        })
        .as_ref()
        .map_err(|e| e.clone())
}

fn fetch_image(url: &str) -> Result<Vec<u8>, String> {
    let client = http_client()?;
    let mut last_err = String::new();
    for attempt in 1..=MAX_ATTEMPTS {
        let resp = client
            .get(url)
            .timeout(Duration::from_secs(40))
            .header("Accept", "image/jpeg, image/png, image/*;q=0.8, */*;q=0.5")
            .header("Referer", format!("https://{}/", HOST))
            .send();
        match resp {
            Ok(mut r) => {
                let status = r.status().as_u16();
                if status != 200 {
                    last_err = format!("原站返回 HTTP {}", status);
                } else {
                    let mut buf: Vec<u8> = Vec::with_capacity(512 * 1024);
                    let mut chunk = [0u8; 64 * 1024];
                    let mut failed = false;
                    loop {
                        match r.read(&mut chunk) {
                            Ok(0) => break,
                            Ok(n) => {
                                buf.extend_from_slice(&chunk[..n]);
                                if buf.len() > MAX_IMAGE_BYTES {
                                    return Err("单页图像超过 32MB 上限".into());
                                }
                            }
                            Err(e) => {
                                if buf.is_empty() {
                                    last_err = format!("读取图像失败：{}", e);
                                    failed = true;
                                }
                                break;
                            }
                        }
                    }
                    if !failed && !buf.is_empty() && is_image_bytes(&buf) {
                        return Ok(buf);
                    }
                    if !failed && !buf.is_empty() {
                        last_err = "原站返回的内容不是图像（可能被限流或改版）".into();
                    } else if !failed {
                        last_err = "原站返回空图像".into();
                    }
                }
            }
            Err(e) => last_err = format!("网络请求失败：{}", e),
        }
        if attempt < MAX_ATTEMPTS {
            std::thread::sleep(Duration::from_millis(450));
        }
    }
    Err(last_err)
}

fn load_image(app: &tauri::AppHandle, url: &str) -> Result<ReaderImage, String> {
    let dir = cache_dir(app)?;
    let path = cache_path(&dir, url);
    let (bytes, cached) = match read_cached(&path) {
        Some(b) => (b, true),
        None => {
            let b = fetch_image(url)?;
            if write_cached(&path, &b).is_ok() {
                trim_cache(&dir);
            }
            (b, false)
        }
    };
    let mime = detect_mime(&bytes);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(ReaderImage {
        url: url.to_string(),
        bytes: bytes.len(),
        cached,
        mime: mime.to_string(),
        data_url: format!("data:{};base64,{}", mime, b64),
    })
}

#[tauri::command]
pub async fn naj_reader_image(app: tauri::AppHandle, url: String) -> Result<ReaderImage, String> {
    if !reader_url_allowed(&url) {
        return Err("阅读器只允许取国立公文書館数字档案的图像端点".into());
    }
    tauri::async_runtime::spawn_blocking(move || load_image(&app, &url))
        .await
        .map_err(|e| format!("阅读器取图线程异常：{}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_allows_iiif_content_images() {
        assert!(reader_url_allowed(
            "https://www.digital.archives.go.jp/api/content/item/da12/C104174385500/iiif/M1000000000000101774_0001.jp2/full/!2400,2400/0/default.jpg"
        ));
        assert!(reader_url_allowed(
            "https://www.digital.archives.go.jp/api/content/item/da12/C104174385500/cover/M1000000000000101774_0001.jp2.jpg"
        ));
        // 其它站内端点（检索、清单、查看器页）不供阅读器取图
        assert!(!reader_url_allowed(
            "https://www.digital.archives.go.jp/api/iiif/591091/manifest.json"
        ));
        assert!(!reader_url_allowed("https://www.digital.archives.go.jp/img/591091"));
        assert!(!reader_url_allowed("https://evil.example.com/api/content/item/x.jpg"));
        assert!(!reader_url_allowed(
            "http://www.digital.archives.go.jp/api/content/item/x.jpg"
        ));
    }

    #[test]
    fn recognizes_image_magic() {
        assert!(is_image_bytes(&[0xFF, 0xD8, 0xFF, 0xE0]));
        assert!(is_image_bytes(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]));
        assert!(is_image_bytes(b"RIFFxxxxWEBP"));
        assert!(!is_image_bytes(b"<!DOCTYPE html>"));
        assert!(!is_image_bytes(&[]));
    }

    #[test]
    fn detects_image_mime() {
        assert_eq!(detect_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), "image/jpeg");
        assert_eq!(
            detect_mime(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]),
            "image/png"
        );
        assert_eq!(detect_mime(b"RIFFxxxxWEBP"), "image/webp");
    }

    #[test]
    fn cache_path_is_stable_and_url_specific() {
        let d = Path::new("C:/tmp/naj-reader");
        let u1 = "https://www.digital.archives.go.jp/api/content/item/a.jpg";
        let u2 = "https://www.digital.archives.go.jp/api/content/item/b.jpg";
        assert_eq!(cache_path(d, u1), cache_path(d, u1));
        assert_ne!(cache_path(d, u1), cache_path(d, u2));
        assert!(cache_path(d, u1).extension().unwrap() == "img");
    }
}

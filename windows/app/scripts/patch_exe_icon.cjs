// 构建后用 rcedit 重新写入圆角应用图标（Tauri/winres 嵌入的图标会丢失透明圆角）
// 在 tauri build 的 beforeBundleCommand 阶段执行：此时 exe 已编译完成、NSIS 尚未打包。
'use strict';
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

const APP_ROOT = path.resolve(__dirname, '..');
const EXE = path.join(APP_ROOT, 'tauri', 'target', 'release', 'kanseki-app.exe');
const ICON = path.join(APP_ROOT, 'tauri', 'icons', 'icon.ico');
const RCEDIT = path.join(__dirname, 'tools', 'rcedit-x64.exe');
// 不在 target/release 内直接改：部分杀软/资源管理器会锁住该目录，rcedit 会报 Unable to commit
const TMP = path.join(__dirname, 'tools', 'kanseki-app.icon.tmp.exe');

if (!fs.existsSync(EXE)) { console.error('[patch-icon] exe not found: ' + EXE); process.exit(1); }
if (!fs.existsSync(ICON)) { console.error('[patch-icon] icon not found: ' + ICON); process.exit(1); }
if (!fs.existsSync(RCEDIT)) { console.error('[patch-icon] rcedit not found: ' + RCEDIT); process.exit(1); }

try { fs.copyFileSync(EXE, TMP); } catch (e) { console.error('[patch-icon] copy failed: ' + e.message); process.exit(1); }
try {
  execFileSync(RCEDIT, [TMP, '--set-icon', ICON], { stdio: 'inherit', windowsHide: true });
  fs.copyFileSync(TMP, EXE);
  fs.unlinkSync(TMP);
  console.log('[patch-icon] 已写入圆角图标: ' + ICON);
} catch (e) {
  try { fs.unlinkSync(TMP); } catch (_) {}
  console.error('[patch-icon] rcedit failed: ' + (e && e.message));
  process.exit(1);
}

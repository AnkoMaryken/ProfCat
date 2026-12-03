// ================================================
// scripts/build-harmony.mjs
// 复用 build.mjs 生成 dist，再同步到 HarmonyOS rawfile，
// 并注入 harmony-bridge.js / harmony-platform.css。
// 用法：
//   node scripts/build-harmony.mjs
//   PROFCAT_HARMONY_ROOT=D:/ProfCatHarmony/ProfCatTablet node scripts/build-harmony.mjs
// ================================================
import { execFileSync, execSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(__dirname, '..');
const DIST = join(APP_ROOT, 'dist');
const HARMONY_ROOT = process.env.PROFCAT_HARMONY_ROOT || 'D:/ProfCatHarmony/ProfCatTablet';
const WWW = join(HARMONY_ROOT, 'entry/src/main/resources/rawfile/www');
const MARK_BRIDGE = 'js/platform/harmony-bridge.js';
const MARK_CSS = 'css/harmony-platform.css';

if (!existsSync(HARMONY_ROOT)) {
  console.error('[harmony] 找不到 HarmonyOS 工程：' + HARMONY_ROOT);
  console.error('[harmony] 请先设置 PROFCAT_HARMONY_ROOT，或把工程放到 ASCII 路径。');
  process.exit(1);
}

console.log('[harmony] 构建 Windows/Web 资源...');
execFileSync(process.execPath, [join(__dirname, 'build.mjs')], { cwd: APP_ROOT, stdio: 'inherit' });

if (!existsSync(WWW)) mkdirSync(WWW, { recursive: true });
console.log('[harmony] 同步 dist -> rawfile/www ...');
rmSync(WWW, { recursive: true, force: true });
mkdirSync(WWW, { recursive: true });
function copyDir(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, entry.name);
    const d = join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else copyFileSync(s, d);
  }
}
copyDir(DIST, WWW);

console.log('[harmony] 打包 SPA（esbuild -> app.bundle.js）...');
try {
  execSync('npx --yes esbuild js/app.js --bundle --format=iife --platform=browser --target=es2020 --outfile=js/app.bundle.js', { cwd: WWW, stdio: 'inherit', shell: true });
} catch (e) {
  console.error('[harmony] esbuild 打包失败：' + (e && e.message));
  process.exit(1);
}

const index = join(WWW, 'index.html');
let html = readFileSync(index, 'utf8');
if (!html.includes(MARK_BRIDGE)) {
  html = html.replace('</head>', '<script src="' + MARK_BRIDGE + '"></script>\n</head>');
}
if (!html.includes(MARK_CSS)) {
  html = html.replace('</head>', '<link rel="stylesheet" href="' + MARK_CSS + '">\n</head>');
}
html = html.split('Windows 桌面版').join('HarmonyOS 平板版');
html = html.replace('<script type="module" src="js/app.js"></script>', '<script src="js/app.bundle.js" defer></script>');
writeFileSync(index, html, 'utf8');

console.log('[harmony] 完成：' + WWW);

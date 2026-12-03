# Prof.Cat 2.2

古籍整理与编目工具，包含：

- **Windows 桌面版**：Tauri 2 + Rust + Web 前端
- **公文书馆检阅系统**：日本国立公文书馆馆藏检索、图像阅读与下载
- **公文书馆编审系统**：批量编目 / 编目成果审核、任务保存、自定义编审表模板与原表样式导出
- **HarmonyOS 平板版**：Stage 模型 + ArkTS + ArkWeb
- **自动更新**：Windows 版启动时检查 GitHub Release，发现新版本后引导到 GitHub 下载安装包

## 仓库结构

```
windows/   Windows 桌面版源码
harmony/   HarmonyOS 平板版源码
```

## Windows 桌面版

### 环境

- Node.js 18+
- Rust stable（MSVC 工具链）
- Tauri 2

### 构建

```bash
cd windows/app
node scripts/build.mjs
cd tauri
cargo build --release --features custom-protocol
```

生成的程序位于：

```
windows/app/tauri/target/release/kanseki-app.exe
```

### 自动检查更新

Windows 版启动工作台时会自动请求：

```
https://api.github.com/repos/AnkoMaryken/ProfCat/releases/latest
```

因此发布新版本时：

1. 在 GitHub 创建新的 Release
2. tag 使用语义化版本，例如 `v2.2.0`
3. 上传 Windows 可执行文件（文件名以 `.exe` 结尾）
4. 应用会把 release tag 与当前版本比较；发现新版本时弹出引导框，点击按钮直接打开 GitHub Release 下载

当前版本号在：

- `windows/app/tauri/tauri.conf.json`
- `windows/app/tauri/Cargo.toml`
- `windows/app/package.json`

三处需要同步修改。

## HarmonyOS 平板版

### 环境

- DevEco Studio 26+
- HarmonyOS SDK API 26
- 平板设备，开启 USB 调试

### 构建

用 DevEco Studio 打开 `harmony/`，配置自动签名后执行：

```bash
hvigorw assembleHap
```

签名材料**不包含在本仓库中**。请在 DevEco Studio 中：

1. File → Project Structure → Signing Configs
2. 勾选 Automatic generate signature
3. 登录华为开发者账号

### 运行架构说明

HarmonyOS 版内置本地 HTTP 服务：

```
http://127.0.0.1:18766
```

用于让 iframe、fetch、IndexedDB 与主页面同源。修改 Web 资源后，需要从 Windows 前端目录重新同步 rawfile，或直接使用仓库中的 `harmony/entry/src/main/resources/rawfile/www`。

## 安全说明

- 仓库不包含签名证书、私钥、密码或 API Key
- AI Key 仅保存在用户本机
- 用于自动更新检查的 GitHub API 不需要 token
- 请勿把 `build-profile.json5` 中的签名材料提交到公开仓库

## License

未单独声明；代码与内容版权归作者所有。

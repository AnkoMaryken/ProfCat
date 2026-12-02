# Prof.Cat HarmonyOS 平板版

## 状态

已在 HarmonyOS 平板（MatePad，设备号 5FFBB25C18201430，系统 API 26）安装并运行。

当前可执行：

- 开场页 → 首页 / 侧栏
- 纪年查询、古籍类目查询等静态页面
- 学习类目表（66 类，检索/部类筛选，已实测）
- 学习整理手册（内嵌 PDF，37 页，ArkWeb PDF 查看器已实测）
- 学习类目表（66 类，检索/部类筛选）
- 学习整理手册（内嵌 PDF，37 页，ArkWeb PDF 查看器已实测）
- 日本国立公文书馆检索（已验证“国会”能返回结果）
- 原生 HTTP 桥、阅读器取图桥
- AI 请求、文件导出桥（代码已接入，仍需逐项实测）
- WebDAV 请求/健康检查桥
- `resource://` 下 fetch 的资源读取适配（本地静态页文本）
- 平板平台 CSS（隐藏 Windows 窗口按钮）

## 工程位置

Hvigor 不允许工程路径包含中文字符，工程放在 ASCII 路径：

```
D:\ProfCatHarmony\ProfCatTablet
```

请用 DevEco Studio 打开这个目录，不要直接在本工作区中文路径构建。

## 关键实现

- 内置本地 HTTP 服务器（127.0.0.1:18766）加载 rawfile；iframe、fetch、IndexedDB 与主页面同源，学习类目表/整理手册/PDF 才能正常工作
- **主 SPA 使用 esbuild 打成单文件** `js/app.bundle.js`
  - 原因：`resource://` 页面不允许 ES Module 跨源加载，直接使用 `app.js` 会被 CORS 拦截，导致侧栏和交互失效。
- HarmonyOS JavaScriptProxy 使用 **同步请求编号 + 异步回调**：
  - JS 调 `harmonyBridge.invoke(cmd,argsJson)` 得到请求编号；
  - 原生执行完后通过 `window.__harmonyResolve(id, resultJson)` 回传；
  - JS 侧封装成 `window.__TAURI_INTERNALS__.invoke`。
- 自动签名使用 DevEco 生成的 `.sign/sign-config.json5` 和 `C:\Users\华为\.ohos\config` 材料。

## 构建

```bash
cd /d/ProfCatHarmony/ProfCatTablet
export DEVECO_SDK_HOME='D:\\devecostudio-windows-26.0.1.290\\DevEco Studio\\sdk'
export JAVA_HOME='D:\\devecostudio-windows-26.0.1.290\\DevEco Studio\\jbr'
node '/d/devecostudio-windows-26.0.1.290/DevEco Studio/tools/hvigor/bin/hvigorw.js' assembleHap --no-daemon
```

每次修改 Web 源码后，先在工作区 app 目录运行：

```bash
cd '/d/DeepseekHarness空间/文学院-古籍编目/文学院-古籍编目工具网站开发/app'
PROFCAT_HARMONY_ROOT='D:/ProfCatHarmony/ProfCatTablet' node scripts/build-harmony.mjs
```

它会：

1. 生成 dist
2. 同步到 rawfile
3. 注入 bridge / platform CSS
4. 用 esbuild 打包 SPA
5. 替换 index.html 的 module 标签

## 安装

```bash
hdc install -r entry/build/default/outputs/default/entry-default-signed.hap
hdc shell aa start -a EntryAbility -b cn.kanseki.catalog.tablet
```

已复制一份到桌面：

`C:\Users\华为\Desktop\Prof.Cat_HarmonyOS_2.0.0.hap`

当前 SHA-256：

```
4d8d819c18d81b5cbd864c7e8072cc0d1b78a984947731a8022bdf5e9da3b8d4
```

## 仍待完成

- 下载中心 / 原站 PDF / IIIF 成册 / ZIP / PDF 合并（原生命令尚未移植，这是当前最大缺口）
- WebDAV 同步（桥已接入，设置页仍需真机验证）
- 文件选择器“另存为”实测与交互调试
- 部分静态页使用 `fetch` 读取 `resource://` 资源会报错（更新日志等），需要改为同源资源或内嵌
- 触控手势、分屏、软键盘、返回键专项优化
- 应用图标/启动图仍使用模板资源

## 注意

- 工程内 `.sign` 和 `.ohos/config` 含签名材料路径/加密口令，不要提交到公开仓库。
- 修改 Web 源码后必须重新运行 `build-harmony.mjs`，否则 rawfile 仍是旧版。

## 屏幕适配

- 已启用沉浸式全屏：`setWindowLayoutFullScreen(true)` + 隐藏状态栏/导航栏，顶栏与屏幕边缘融合，底部无空隙
- 侧栏宽度改为 `clamp(200px, 17.5vw, 236px)`
- 竖屏/窄分屏下自动收窄侧栏和边距
- 内容区/iframe 宽度 100%，避免横向溢出
- 已在 2800×1840 平板横屏实测

## 界面调整（2026-11-29）

- 标题栏灵动岛改为华为实况窗式黑色胶囊（绿色状态点、灰色选中胶囊）
- 修复书本下拉「+」按钮被 `min-height:32px` 拉成椭圆的问题（32×32 + aspect-ratio）
- 应用图标替换为 Prof.Cat logo；应用名称统一为 `Prof.Cat Ancient`
- 设置页左侧顶部「返回主页」已删除（API 管理面板内的返回入口保留）

## 检索实测（2026-11-29）

- 国立公文书馆关键词「論語」检索成功：921 件，首屏 20 件，用时约 10.8 秒
- 检索结果中可打开「阅读」，阅读器加载《本草綱目》第 1/66 页成功
- 原站链路约 450ms 延迟、偶发 20% 丢包，首次请求较慢；已将检索超时从 45 秒调整到 120 秒

## 华为账号登录

当前自用侧载版本未接入华为账号登录。原因：Account Kit 需要先在 AppGallery Connect 注册应用、绑定包名与签名证书指纹、开通华为账号服务并申请 OAuth Client ID；个人侧载、未上架的应用没有这些配置，直接调用会失败。

- 灵动岛左侧书目条移除容器黑底/方框阴影，首页与最小化时隐藏
- ArkWeb 关闭 zoomAccess，阅读器图像区域增加双指缩放
- 应用名调整为 Prof.Cat

## 2026-11-29 修复

- 灵动岛书目条移除容器黑底/黑框阴影；首页与最小化时隐藏书目条
- ArkWeb `zoomAccess(false)` 禁用全局双指缩放；阅读器 `.nr-stage` 增加双指缩放
- 修复 en_US/zh_CN 语言资源中的 `label` 覆盖，应用名统一为 `Prof.Cat`

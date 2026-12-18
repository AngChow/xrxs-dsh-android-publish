# Changelog

## 0.2.5

- **更新文案默认值固定为「修复已知问题，优化用户体验。」**：
  - `android_publish_plan` / `android_publish_start` 的 `updateDesc` 改为可选；省略或留空时由 `normalizeRequest` 固定填入默认文案，只有用户明确指定时才原样使用传入值。
  - 工具描述和插件注入的系统提示词明确要求：用户未提供更新文案时不得自行撰写、总结或改写，应省略 `updateDesc`。
  - `build_and_submit.py` 与 `git_tag.py` 的脚本默认文案同步补上中文句号。
- 修复 `packageOnly` 审批请求带 `intent: undefined` 时被宿主「lossless JSON」校验拒绝的问题；现在仅在 `submit` 模式携带 `intent` 字段。

## 0.2.4

兼容 DSH `0.3.0-rc.1`：运行时升到 0.3 后，本插件被宿主判为 `incompatible-version`（整包跳过、行不注册），
根因是 `engines.dsh` 的上界把 `0.3.x` 挡在门外。本版只改版本声明，无功能变更：

- `engines.dsh` 由 `>=0.2.0-rc.1 <0.3.0-0` 放宽为 `>=0.2.0-rc.1 <0.4.0-0`：继续覆盖整条 `0.2.x` 线，
  同时接受 `0.3.x`（含 `0.3.0-rc.1` 等预发布）。上界仍带 `-0` 后缀——宿主用
  `semver.satisfies(version, range, { includePrerelease: true })` 判定，写 `<0.4.0` 会把
  `0.4.0-alpha.1` 一类版本也放进来。
- `peerDependencies` 里的 `@deepseek-ai/dsh-*` 同步放宽到 `>=0.2.0-rc.1 <0.4.0-0`。兼容判定只读
  `engines.dsh`，这里只是让清单与实际支持范围一致。
- 0.3.0-rc.1 兼容核对（按宿主实际安装的包逐个确认，源码未改）：`defineTool`、`ctx.tools.register(tool)`、
  `ctx.jobs.attachController/readAt`、`ctx.credentials.describe/resolve/set/unset`、
  `ctx.subprocess.spawn/resolveExecutable`、`ctx.systemPrompt.section`、`ctx.userQuestions.ask`、
  `output.presentationMeta`，以及客户端 `tool.call.toolview` / `sidebar.panellist` / `main` 槽位均保留；
  客户端未使用 React 19 移除的 API（0.3 起 Web 端由 React 18 升到 React 19）。
- `devDependencies` 仍停在最低支持版本（`0.2.0-rc.1`），CI 类型检查即下界回归。

## 0.2.3

> 原 `0.3.0` 未发布，内容并入本版。

### 两段式发布流程（手动加固）

360 加固保的 CLI 能力与 `JIAGU_*` 凭据整体移除（该链路已走不通），改为人工在
[jiagu.360.cn](https://jiagu.360.cn) 网页端加固。发布拆成两步：

- `android_publish_start` `mode=packageOnly`：只跑 `./gradlew assembleRelease`（不再 `clean`），
  把 arm64 / armeabi-v7a 两个 APK 的绝对路径、大小、SHA256 与 `mapping.txt` 的哈希写进
  `<project>/build/xrxs-publish/manifest.json`，然后把路径交给用户去加固。不碰任何渠道。
- `mode=submit` **必须**传 `hardenedApkPath`：先比对构建记录（版本号未变、APK 与 mapping 未被改动），
  再上传 Bugly 符号表（用记录里的 mapping，避免重建错位），然后重签名 + Walle 分渠道 + 逐店提审。
- 提审全部成功后按 profile 策略合并主分支并打 tag；`gitMergeToMain: false` 时只打 tag 不动主分支。
- 移除 `hardeningMode` / `allowUnhardenedSubmit` / `JIAGU_*` 环境键、设置页的「加固方式」与
  「允许提审未加固包」，`requireBugly` 默认改为 `true`。
- 删除 `jiagu_360.py` 与 `resources/vendor/360jiagu`（加固客户端模板），签名库解析逻辑内联进
  `resign_protected_apk.py`，重签名链路保持不变。
- `build_and_submit.py` 新增 `--phase build|distribute`、`--manifest`、`--no-git-merge`；
  `git_tag.py` 新增 `--no-git-merge`；`upload_bugly_symbol.py` 新增 `--mapping`。

### Web 设置页（原 0.3.0）

与 `xrxs-dsh-testpack` 对齐：新增 Web 设置页，配置不再只能手改 YAML。

- **设置页**（左侧栏「Android 发布」→ `main` 面板，`id = xrxs-dsh-android-publish`）：
  profile 切换/新建/删除、应用信息（路径、包名、目标商店、分渠道包名覆盖）、提审策略开关、
  商店凭据录入、构建环境路径、一键体检。表单实现在 `src/client/settings.ts`，发布卡片保持不变。
- **Host RPC** `POST /api/xrxs-android-publish`（`src/settings.ts`）：`settings.get` / `settings.save` /
  `credential.save` / `credential.unset` / `doctor`。非敏感配置经 `configEditor` 写回 profile 行；
  密钥经 `ctx.credentials.set/unset` 只进凭据库，读取侧只回 `configured / source / writable`。
- **凭据 ref 自动补齐**：保存时按已选商店 / Bugly / 加固开关，为缺失的密钥补
  `ANDROID_PUBLISH_<PROFILE>_<ENV_KEY>` 形式的 ref；已有 ref 不改名。修复了「必需凭据没映射 ref
  时体检不报错」的盲点，doctor 现在会显式报 `未映射到任何凭据库 ref`。
- **生产提审开关二段确认**：页面把 `allowProductionSubmit` 从 false 改 true 需勾选确认，宿主侧校验
  `confirmProduction`；落盘后 `android_publish_start` 仍走审批卡片，闸门语义不变。
- **`src/doctor.ts`**：体检逻辑从工具里抽出，工具与设置页共用；`android_publish_doctor` 行为与卡片文本不变。
- `runtime` 增加 `rawConfig`，保存时以当前行配置为基底合并，未提交的 profile 原样保留。
- 测试 61 个：新增 `tests/settings.spec.ts`（ref 推导、合并校验、生产开关确认、目录/白名单校验），
  `tests/client.spec.ts` 覆盖面板注册。

## 0.2.2

修复两个会让发布流程走不下去的 bug（无行为变更，审批卡与策略闸门不变）：

- **脚本路径**：`pre_check.py` / `build_and_submit.py` 原先以裸文件名交给 Python，且 cwd 设为
  `projectRoot`；项目里没有这些脚本时预检直接 `can't open file ... (exit 2)`，按设计永远不会
  请求审批。改为解析插件内置 `resources/scripts` 的绝对路径（`start` / `preflight` / `doctor` /
  `request` 四处）。脚本内部的子进程调用本就用 `SCRIPT_DIR`，无需改动。
- **`android_publish_plan` 返回非法 JSON**：`credentialPreview` 条目里的 `source` / `writable` /
  `issue` 可能是 `undefined`，宿主序列化报 `value is not lossless JSON`，计划卡片永远出不来。
  改为有值才赋值。
- `.gitignore` 补充 `__pycache__/` 与 `*.pyc`。

## 0.2.1

放宽 DSH 版本下界（无需任何新版本特性，纯声明与一处类型补全）：

- `engines.dsh` 由 `>=0.2.1-rc.5 <0.3.0` 改为 `>=0.2.0-rc.1 <0.3.0-0`，覆盖整个 `0.2.x` 线。
  宿主用 `semver.satisfies(version, range, { includePrerelease: true })` 判定（见
  `@deepseek-ai/dsh-app-boot` 的 `evaluatePluginCompatibility`），因此旧的 `>=0.2.1-rc.5`
  会把 `0.2.1-rc.1`～`0.2.1-rc.4`、`0.2.0-rc.1`/`rc.2` 这些已发布版本一律判为不兼容。
- 上界改为 `<0.3.0-0`：`includePrerelease` 下 `<0.3.0` 会放行 `0.3.0-rc.1`，与「未验证 0.3」矛盾。
- `peerDependencies` 同步放宽到 `>=0.2.0-rc.1 <0.3.0-0`，`@deepseek-ai/cordis` 降到 `>=4.0.4`
  （`0.2.0-rc.1`/`rc.2` 配套 4.0.4，`0.2.1-rc.x` 配套 4.0.5），`@deepseek-ai/schemastery` 降到 `>=3.18.4`。
- `src/index.ts` 补 `import '@deepseek-ai/dsh-system-prompt'`：`ctx.systemPrompt` 的 Context 声明来自
  该包的模块增强，旧版 `dsh-tools` 不再间接引入它，缺这行时 `0.2.0-rc.1`/`rc.2` 下 `tsc` 报
  `Property 'systemPrompt' does not exist on type 'Context'`。
- `devDependencies` 下移到最低支持版本，CI 的类型检查即等价于下界回归。
- 无行为变更：`defineTool`（`presentCall` / `output.presentationMeta` / `exec.signal`）、
  `ctx.jobs`、`ctx.credentials`、`ctx.userQuestions.ask` 的 `plan-review` 意图、`ctx.subprocess.spawn`、
  `tool.call.toolview` 槽位与 `block.meta` 在 `0.2.0-rc.1` 都已存在，接口形状一致。

## 0.2.0

发布卡片与审批体验升级（Host 半身重做 + 新增 Web 客户端半身）：

- 新增客户端半身：`package.json` 声明 `dsh.client`（`platform: web`）与 `./client` 导出；
  `lib/client.js` 由 `scripts/build-client.mjs`（esbuild）生成，为 5 个工具各注册一个
  `tool.call.toolview` 视图。
- 卡片数据改走 `output.presentationMeta` 的结构化 meta 通道（客户端读 `block.meta`）；
  模型可见文本由 `renderCardText()` 生成，不再回显整段 JSON。
- 修复审批卡片与审计/任务使用不同 planId 的问题：`planId` 只生成一次，贯穿审批卡片、
  `approval_denied`、`start` 审计与任务标签。
- 修复在审批卡片上取消/关闭时抛 `ASK_CANCELLED` 的问题：现在返回
  `{ ok: true, approved: false, reason: 'user_cancelled' }` 并写 `approval_denied` 审计，
  不启动任何任务。
- 审批卡片标题改为人类可读（`# 生产提审：<应用> → <渠道>`），不再以「方案 ID: ap-…」开头。
- `android_publish_status` 解析 `@@ANDROID_PUBLISH_PROGRESS/RESULT@@` 标记，卡片展示当前步骤、
  分渠道结果与输出尾部；后台任务标签包含模式、应用与目标渠道。
- 新增测试：客户端 bundle 加载与 5 个视图注册、卡片文本、标记解析、工具契约。

## 0.1.3

修复插件页仍显示英文包名的问题，**无任何行为变更**：

- `package.json` 补上 `"./locale/*.json"` 导出。0.1.2 加入的 `locale/zh.json` 因未出现在
  `exports` 中，宿主读不到 `meta.title`，插件页一直回退到包名 `xrxs-dsh-android-publish`；
  现在按 DSH 语言显示「安卓应用提审（五商店）」。
- 新增 `"./icon"` 导出与 `icon.svg`（Android 绿底：包裹 + 上传箭头 + 审批勾），
  便于和「鸿蒙应用提审 (AGC)」在插件页用颜色区分。
- `types` 及 `.` 导出的 types 由不存在的 `lib/types/index.d.ts` 改为实际产物 `lib/index.d.ts`。

## 0.1.2

用户可见文案中文化，**无任何行为变更**：

- 新增 `locale/zh.json`、`locale/en.json`（`meta.title` / `meta.description`），
  插件页按 DSH 当前语言显示中文标题与描述。
- 5 个工具的描述与参数说明改为中文（工具名、参数名、枚举值保持不变）。
- `doctor` / `plan` 输出的问题与警告文案改为中文。
- `systemPrompt` 段落改用中文表述。
- 底层校验报错（`config.ts` / `request.ts`）暂保留英文，因其被测试以正则断言。

## 0.1.1

### 兼容性

- 审批意图由 `kind: 'approval'` 改为 `kind: 'plan-review'`，使同一份源码同时兼容
  DSH `0.2.1-rc.5` 与 `0.2.2-alpha.2`。`kind: 'approval'` 自 `0.2.2` 才引入，
  此前仓库无法在 `0.2.1-rc.5` 上通过类型检查。
- `engines.dsh` 放宽为 `>=0.2.1-rc.5 <0.3.0`。
- `devDependencies` 中的 `@deepseek-ai/*` 对齐到 `0.2.1-rc.5`（类型检查以最低支持版本为准）。
- 裁决逻辑保持 fail-closed：除批准标签外的任何结果（含未选择）都视为拒绝。

### 仓库

- **32MB 的 Bugly 工具 jar 移出仓库与产物**：改由
  [`tools-v1` Release](https://github.com/AngChow/xrxs-dsh-android-publish/releases/tag/tools-v1)
  托管，`upload_bugly_symbol.py` 首次使用时下载并校验 SHA256。产物从 ~30MB 降到 200KB 以内；
  `.gitignore` 排除该 jar，`files` 白名单不再包含 `resources/tools/`。
- 新增 GitHub Actions CI：`typecheck` + `test` + `build`。
- CI 增加产物校验：`@deepseek-ai/*` 不得出现在 `dependencies` 中。
  这类包必须由宿主提供；一旦被复制进 profile 的 `node_modules`，
  `TOOL_RUNTIME_SCHEDULER` Symbol 会出现两份，导致所有工具调用失败。
- 补充 `repository` / `bugs` / `keywords` 元数据。
- `.gitignore` 补充 `.DS_Store`、`*.log`、`coverage/`。

## 0.1.0

首个可用版本。

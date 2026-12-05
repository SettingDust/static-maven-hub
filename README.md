# Static Maven Hub

目标是用一个只读 Maven 入口聚合作者 Maven、Modrinth 和 CurseForge。正式 Firebase Hosting 站点已提供作者 Maven 与 Modrinth 混合来源；本地 Bun + SQLite 入口独立运行。`main` 上影响站点的普通推送（登记、生成脚本等）按[自动发布说明](docs/plans/manifest-live.md)进入 CI，不要求分支保护；可信发布端未配置或构建失败时不会切换正式站。

Maven 和 Gradle 仓库地址：`https://settingdust-maven.web.app/maven/`。

目标用法是只登记**项目坐标和来源**。例如，Preloading Tricks 保留作者 Maven 坐标，同时关联作者仓库与 Modrinth 项目。生成时，各来源适配器发现版本与文件，按同一原始版本逐文件选源，生成可发布的元数据和跳转表。作者已有的文件优先，查询失败不当作缺失。维护者不必填写版本、附件类型或文件 URL。

只有平台来源时，自行指定命名空间和 artifactId。例如可将 CurseForge 项目映射到 `mods.community:example-mod`，不要求使用 `cf` 前缀。

## 通知 Hub 刷新

同步工作流启用后，维护者可在 **Actions → Manifest live → Run workflow** 选择 `main`；定时任务每天 03:17 UTC（北京时间 11:17）请求同一刷新。GitHub 的调度可能延迟。上游仓库也可在可信的制品发布任务成功后添加以下步骤：

```yaml
- name: Create a short-lived Hub token
  id: hub-token
  uses: actions/create-github-app-token@v2
  with:
    app-id: ${{ vars.HUB_APP_ID }}
    private-key: ${{ secrets.HUB_APP_PRIVATE_KEY }}
    owner: SettingDust
    repositories: static-maven-hub
    permission-actions: write

- name: Notify Static Maven Hub
  uses: SettingDust/static-maven-hub/request-sync@<reviewed-hub-commit-sha>
  with:
    token: ${{ steps.hub-token.outputs.token }}
```

将引用替换为包含该 Action 的已审查提交 SHA。`hub-token` 是调用方在可信发布任务中签发短期 GitHub App 安装令牌的步骤；令牌仅限 Hub 仓库，需 `Actions: write`。该权限并不限定到单个工作流，不要交给来自 fork 的 PR 作业。上游自身的 `GITHUB_TOKEN` 不具备跨仓权限。通知成功只表示 GitHub 已受理；是否发布请看 Hub 工作流结果。Action 不注册新项目，也不接收下载地址或 Firebase 凭据。保留了原有 `main` 登记变更的推送发布入口。


## 本地运行（Bun）

在 PowerShell 中设置仅本次会话使用的配置，然后启动：

```powershell
$env:HUB_ADMIN_TOKEN = [guid]::NewGuid().ToString('N')
$env:HUB_APPROVED_ROOTS = 'https://raw.githubusercontent.com/settingdust/maven/main/repository/'
bun run src/main.ts
```

默认监听 `127.0.0.1:3080`，SQLite 数据保存在当前目录。可用 `HUB_PORT`、`HUB_DB` 覆盖。多个获准 HTTPS 基址用逗号分隔；上游重定向目的地也必须获准。

在可访问同一令牌的客户端登记样例（另开终端时需安全地提供相同令牌）：

```powershell
$hub = 'http://127.0.0.1:3080'
$auth = @{Authorization = "Bearer $env:HUB_ADMIN_TOKEN"}
$body = @{group='settingdust.preloading_tricks';artifact='PreloadingTricks';root='https://raw.githubusercontent.com/settingdust/maven/main/repository/';classifiers=@('sources');extensions=@('jar','pom','module')} | ConvertTo-Json
Invoke-RestMethod "$hub/admin/mappings" -Method Post -Headers $auth -ContentType 'application/json' -Body $body
curl.exe -I "$hub/maven/settingdust/preloading_tricks/PreloadingTricks/3.7.3/PreloadingTricks-3.7.3.jar"
```

成功时最后一个请求返回 `307`，其 `Location` 是文件原站。用 `bun test` 运行测试；HTTPS 端到端测试使用 OpenSSL 创建临时证书，可通过 `OPENSSL_BIN` 指定可执行文件。

## Firebase 静态试点：从项目登记生成仓库

维护者只填写坐标和来源。以下是一个项目的完整 v2 登记示例（域名仅作示意）：

```json
{
  "version": 2,
  "projects": [{
    "coordinate": "org.example:demo",
    "sources": [{ "type": "maven", "root": "https://author.example/repository/" }]
  }]
}
```

单作者登记沿用原构建命令：生成器读取坐标下的版本索引，检查主包、作者描述、`.module` 引用和标准 `sources` 附件。平台登记改用[平台候选构建与本地验收](docs/plans/platform-local-acceptance.md)中的命令；Modrinth 和 CurseForge 通过各自的 API 发现文件，不作为 Maven 仓库扫描。使用者仍只配置 Firebase 的 `/maven/`，JAR 从获准原站下载。

### 本地生成（不会发布）

```powershell
$out = Join-Path $env:TEMP ('hub-release-' + [guid]::NewGuid().ToString('N'))
bun run scripts/firebase-hosting.ts mappings/projects.json $out
if ($LASTEXITCODE -ne 0) { throw '构建失败，勿继续' }
Get-ChildItem "$out/public" -Recurse -File
# 可选：本机预览，需要 Firebase CLI；Ctrl+C 退出。
Push-Location $out
try { firebase emulators:start --only hosting --project demo-static-maven-hub } finally { Pop-Location }
```

模拟器启动后，打开 `http://127.0.0.1:5000/` 搜索完整或部分坐标。点分组、构件、版本标签可直达相应目录，点击行空白进入构件；这些地址可以收藏和刷新。版本页列出本次打包的实际文件，点「校验值」可查看并分别复制 SHA-256 和 SHA-1。文件名仍指向原 `/maven/` 路径；仅点击 JAR 链接才会请求下载。

右栏默认 Gradle Kotlin，可切换 Maven 并复制当前片段。首页和分组页提供仓库地址，项目页提供选中固定版本的依赖，版本页提供两者。片段使用当前站点地址；本机预览时不会指向正式站。没有主 JAR 时只给仓库配置与文件入口。没有已发布 release 标记时，项目侧栏标出按稳定顺序选中的固定版本，不将它当作最新版。

[项目登记表](mappings/projects.json) 与[旧版逐文件示例](mappings/preloading-tricks.json) 是两种输入：前者自动发现版本；后者固定 `3.7.3` 的两个描述和六个 JAR，可用同一条命令打包。建议使用不可变的作者内容；否则构建后原站换字节，客户端严格校验会失败。构建需要可达的作者 HTTPS 源；若网络要求代理，请按本机政策配置进程环境，勿将代理凭据写入 Git。

版本发现以作者索引为准，不扫描或猜测历史目录。标准 `maven-metadata.xml` 确认缺失时才尝试同一坐标下的 `maven-metadata-local.xml`；限流或超时不能触发回退。示例所固定提交的后者列出 `3.7.4`，没有列出 `3.7.3`，v2 实际构建了索引中的 `3.7.4`，生成主包、`sources` 和四个 `platform-*` 的直跳规则，而非把旧 v1 的 `3.7.3` 算作自动发现。
固定提交不会随作者分支更新。若要下次生成时发现新发布，应登记经审查、索引会更新且已发布文件保持不变的仓库根；不要为了跟踪新版而跳过字节校验。

清单 v1 只允许 `version`、`approvedRoots` 和 `files`。`approvedRoots` 是 Git 中经单独核对的许可范围（包含尾部 `/`），每条 `files` 只含 `path` 和 `url`：前者是 `/maven/` 下的精确 Maven 文件路径，后者是根范围内同扩展名的匿名 HTTPS 文件。**允许范围本身是信任边界**：审查其变更与文件可分发权限，不把未审 PR 直接作为发布输入。禁止通配、凭据、查询、片段、重定向和本地文件输入；同一路径、大小写或目录冲突会在取源前报错。

- **构建时**：只为清单中的文件获取完整 `200` 表示。JAR 流式计算摘要、检查常规单卷 ZIP 头尾（不支持 ZIP64），从不落盘。POM 仅支持 UTF-8、`project` 根、无 DTD；拒绝会引入额外仓库的 `repositories` 和 `pluginRepositories`，包括 profile 中的声明，但不限制主页、许可证和 SCM 链接。这是试点输入检查，而非完整 Maven 模型验证。Gradle 描述仅支持 UTF-8 GMM 1.1；单个描述上限 8 MiB，按作者字节原样保存，不重写变体。
- 每个已选文件提供 `.sha1`（供 Maven `-C` 等客户端使用）与 `.sha256`。只探测同一作者 URL 的这两种摘要文件；只有 `404` 或 `410` 才按实际字节补算。摘要冲突、读取失败、限流、非文件错误页或不完整响应均不生成版本。GMM 的每个文件引用必须是安全相对路径且命中本版显式映射的 JAR；拒绝外站、查询、片段、未映射文件、`component.url` 或变体 `available-at` 跳转。所声明的 `size`、MD5、SHA-1/256/512 均须与实物一致。
- **产物**：新目录包含 `firebase.json` 和 `public/`；后者含首页、浏览深链接、同源样式/脚本、通用 `404.html`，以及原 `/maven/` 下的已选描述、项目版本索引（v2）及摘要，不含 JAR。输出目录必须不存在，其父目录须已存在；构建在临时同级目录进行，输入或取源验证失败时清理，不覆盖上一个版本。
- **生效与撤销**：修改 Git、生成新目录、甚至发布失败，都不会切换当前有效版本。v2 从 `projects` 移除项目（全部撤下用 `projects: []`）；v1 移除对应文件。重新生成完整包，只有新 Hosting 发布成功且生效后，旧地址才应为 `404`。回退前逐文件检查，禁止恢复已停用 URL。

### 生成可核对的候选包（不部署）

在仓库根目录执行，输出必须是尚不存在的目录：

```powershell
$candidate = Join-Path $env:TEMP ('hub-candidate-' + [guid]::NewGuid().ToString('N'))
bun run scripts/candidate.ts mappings/projects.json $candidate
if ($LASTEXITCODE -ne 0) { throw '候选包生成失败' }
bun run scripts/candidate.ts verify $candidate
```

`hosting.tar` 包含整个站点配置和静态文件；同目录的 `candidate.json` 记录来源和摘要。单独保存从可信构建记录获得的包摘要，晋级时比对。仅校验同目录的包和清单不能证明来源可信，工作区打包器的演练也不代表受审发布。远端运行的条件和隔离站验收见[静态发布计划](docs/plans/static-release.md)。

工作流默认不分配 runner。核实 Actions 月度用量上界且超限不会付费后，才可另行授权设置 `STATIC_ACTIONS_FREE_VERIFIED=true`。PR 仅运行受控回归；构建真实候选还要求手动选择 `build_candidate`，且当前受保护分支精确匹配 `STATIC_RELEASE_REF`（完整 `refs/heads/...`）。受控回归和候选作业分别限时 30、15 分钟，产物最多 64 MiB、保留一天。这些单次限制不能代替账户的月度核算。

### 复验与上线门槛

`bun test` 验证输入拒绝、逐字节保存/校验、失败清理及原动态仓库测试。`bun run scripts/firebase-smoke.ts` 使用本地 Hosting emulator 与可控 HTTPS 作者原站，不需要 Firebase 登录；需要 Bun、Firebase CLI、OpenSSL（如不在 PATH 可设置 `FIREBASE_BIN`、`OPENSSL_BIN`）。测量的是同一个本地地址跨多个完整发布包的 GET/HEAD、描述、摘要和停用效果，不代表线上 CDN 验收。

增加 `--clients` 可在同一个受控原站样例上运行 Maven 和 Gradle 客户端；需要本地 JDK、Maven、Gradle。这验证客户端行为，不代表完整真实作者坐标、多来源九件 JAR 或线上环境已经验收。

公开浏览界面的端到端复验：`bun run scripts/browse-smoke.ts --clients`。先空出 `127.0.0.1:5000`，准备上述工具、Node.js、Playwright Core 和匹配的 Chromium；需要时用 `PLAYWRIGHT_CORE` 和 `BROWSER_BIN` 指定本机安装位置。设置 `MAVEN_HOME` 或 `M2_HOME` 指向 Maven 安装目录。脚本从模拟器页面实际复制配置，用独立空缓存解析依赖，并保留浏览器和构建证据；不带 `--clients` 则跳过构建客户端复验。

**缓存是上线阻断项。** 全路径使用 `glob: "**"` 配置 `Cache-Control: no-store, max-age=0`。Firebase CLI 15.37.0 模拟器中静态 `200` 与自定义 `404` 收到该头，临时 `302` 不带 `Cache-Control` 或 `Expires`，未声明新鲜期。这不是线上 CDN 证据。候选环境必须检查客户端/代理实收响应头，并用带持久 HTTP 缓存的普通客户端或代理先读启用版，再切换停用版：同 URL、不清缓存、不强制刷新，重试 JAR、描述、摘要均须 `404`，无旧字节、无 `Location`、原站零命中。已下载到 Maven/Gradle 本地离线仓库的副本不属于 HTTP 缓存撤销范围。未证实不会复用旧响应就不上线。

部署、账单配置、GitHub Actions 发布凭据和真实候选环境均不在本次本地构建授权内。上线另需核实目标账户免费额度、超限不会自动计费、变更和回退权限，并在候选环境从空缓存只配置 Firebase 仓库运行真实 Maven/Gradle；受控原站或本地模拟器不能替代这一步。

继续阅读：[产品需求](docs/prd/maven-repository.md)、[规格与验收](docs/specs/maven-repository.md)、[实施计划](docs/plans/implementation.md)、[托管提案](docs/proposals/free-hosting.md)。

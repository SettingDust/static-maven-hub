# Static Maven Hub

目标是用一个只读 Maven 入口聚合作者 Maven、Modrinth 和 CurseForge。当前本地阶段仅实现单个已批准的作者 Maven 来源；多来源、周期刷新、校验补算和云部署不在本阶段内。

维护者登记一次项目映射，而非逐版本上传。例如，Preloading Tricks 保留作者 Maven 坐标，并关联 Modrinth 项目；同一原始版本的每个文件单独按索引选择来源。作者已有的文件优先，查询失败不当作缺失。

只有平台来源时，自行指定命名空间和 artifactId。例如可将 CurseForge 项目映射到 `mods.community:example-mod`，不要求使用 `cf` 前缀。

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

继续阅读：[产品需求](docs/prd/maven-repository.md)、[规格与验收](docs/specs/maven-repository.md)、[实施计划](docs/plans/implementation.md)、[托管提案](docs/proposals/free-hosting.md)。

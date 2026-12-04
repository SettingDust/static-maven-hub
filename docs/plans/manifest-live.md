# main 推送自动发布

本文记录移交前的本机发布流程。迁往 GitHub Actions 时使用[接管清单](actions-handoff.md)；切换后不要同时启动本机轮询。

目标为 `SettingDust/static-maven-hub` 的 Firebase Hosting **live** 站点 `static-maven-hub`。只有推到 **main** 才进入生产验证；Pages CMS 写到其他分支不会发布。正常推送涉及项目登记、`scripts/`、根目录包定义或 Bun 锁文件、生产验证工作流时触发；PR、其他分支和纯文档改动不触发。原候选工作流仍独立运行。

## 发布路径

1. 将影响站点的修改正常推送到 main，不要求启用分支保护。GitHub Actions 的 **Manifest live / Validate manifest** 在托管 runner 上验证，只有仓库读取权限，没有 Firebase 写权限。
2. 可信发布机周期调用管理员安装的 `poll-manifest-live.ps1 -Mirror ABS_GIT_REPO`。只认可指定仓库、main 上指定工作流及该次 attempt 的成功 job；按通过验证的站点变更提交而非登记文件单独去重，旧的、跳过的或失败的验证不能发布。
3. 发布机从已验证 SHA 构建，通过 Firebase 核对本站当前 live release，使用之前已激活的候选及摘要作为历史；验证并部署同一份归档，不用最后一次构建冒充当前线上版本。上线成绩以可信发布机日志、Firebase live release 和实际站点结果为准，Actions 绿色本身只说明验证通过。

## 启用之前

- 先确认 Actions 分钟数、存储和 Hosting 额度，不允许自动付费。`main` 的直接写权限意味着可以改变将被构建的站点内容，应只授予预期维护者；生产凭据及可信发布程序留在发布机，不能由待发布提交覆盖。
- 符合上述条件的推送直接进入验证。验证作业与发布机均不读取仓库变量；免费额度及超限不付费须按账户的实际计费设置核实。
- 发布机需要 PowerShell 7、Git、GitHub CLI（私有库 contents/actions/分支信息只读）、Bun 和 Firebase 工具。管理员管理 `STATIC_PUBLISHER_ROOT` 下的 `bin/`、`state/`、`candidates/`；将审核过的轮询和发布脚本安装到 `bin/`，不能从待发布提交运行生产驱动脚本。镜像仓库的 git 凭据只用于读取，不将云发布身份放到 GitHub runner。
- 交接现有生产状态时，核对 Firebase 当前 release 和站点，保留其完整已验证候选及仓库外的激活记录。不要以 `--first` 跳过迁移。不要把状态当成一个有有效期的 CI artifact。避免其他机器或人为发布绕开同一发布锁。
- 发布端用 Windows 和 PowerShell 7.4+。在 `bin/` 同时安装审核过的 `candidate.ts`、`platform-state.ts` 供可信端校验。根目录 `publisher.json` 指定 `bun`、`git`、`python`、`firebase` 程序的绝对路径，以及与发布根分离的 `buildRoot`。Python 需安装 `google-auth` 和 `requests`。发布端用 ADC 读取项目计费和 Hosting 状态并发布，不使用个人 Firebase 登录。
- 将同版 `publisher-gate.ps1` 安装在可信 `bin/`。`publisher.json` 的 `workflowBlob` 填人工审核版本的 Git blob ID，用 `git rev-parse <reviewed-sha>:.github/workflows/manifest-live.yml` 获取。不要从待发布 HEAD 自动更新这个值。工作流变更后须先审核再更新发布机配置；普通页面、生成器或登记更新不用换值。候选构建账号不能读取 GitHub、Firebase 或平台服务的凭据。
- 以发布账户把独立非管理员构建账户的 `PSCredential` 通过 `Export-Clixml` 保存为根目录 `builder.credential.xml`，用 Windows ACL 限制访问。构建账户只能写自己的构建目录，不可读取发布身份或修改前一候选、可信状态、镜像或发布工具。Git 镜像禁用自动换行转换，保持登记文件与提交字节一致。部署包及下载缓存占用本机磁盘，清理时务必保留当前上线和待核实的候选。
- 以管理员批准的独立调度器定期运行一次轮询（例如每 5 分钟）。不要将交互式开发机、长期云令牌或 SSH 管理权限交给 GitHub Actions。发布机离线时不会上线；恢复后只发布仍有效的最新登记。

## 验收与故障处理

以真实 main 页面或登记改动验证 Actions 成功、对应 SHA 的候选、Firebase live 版本和归档摘要，再从正式入口检查 GET/HEAD、旧制品和变动页面。对照其他分支、PR、纯文档、无效登记、连续两次更新和重复轮询。控制台手工发布或上线后本地记录写入失败时，先核对远端激活与候选摘要，再恢复可信记录。不得盲目重复部署或回滚到含已撤制品的版本。

连续提交以最新有效的站点变更为准，不以哪个 run 先结束为准；还原到相同字节也算新提交。重复轮询或重跑同一次已发布推送不应重复上线。生产验收还应验证不清缓存访问已撤路径时无旧跳转。不能用 CI 验证通过代替上线通知。

GitHub 对 push 路径过滤只检查 diff 的前 300 个文件。大批量混合变更时，请将部署输入拆为单独推送。若已推送却没有对应的 run，不要将旧的绿色 run 当作本次授权；下一次含实际部署输入变更且验证成功的正常推送会从完整提交构建。仅推空提交或重跑旧 SHA 不能补发。见 [GitHub 的 diff 比较规则](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#git-diff-comparisons)。

# main 登记更新自动发布

目标为 `SettingDust/static-maven-hub` 的 Firebase Hosting **live** 站点 `static-maven-hub`。Pages CMS 必须编辑 **main**（默认分支仍可能是 phase-1）。一次成功保存只意味着已提交 Git；是否已上线要核对 Firebase 的 live release。PR、其他分支、仅改文档或代码不触发此发布流程。原候选工作流仍独立运行。

## 发布路径

1. 在 main 更改 `mappings/preloading-tricks-project.json`。GitHub Actions 的 **Manifest live / Validate manifest** 在 GitHub 托管 runner 上验证受控用例，无 Firebase 写权限。
2. 可信发布机周期调用管理员安装的 `poll-manifest-live.ps1 -Mirror ABS_GIT_REPO`。它用只读 GitHub 身份读取设置、分支保护、workflow run 和对应 attempt 的 job；只有成功验证且仍是最新 manifest 的提交才会被检出。非 manifest 的后续提交不影响该次发布；旧的、跳过的或失败的 run 不晋级。
3. 发布机从已验证 SHA 构建，通过 Firebase 核对本站当前 live release，使用之前已激活的候选及摘要作为历史；验证并部署同一份归档，不用最后一次构建冒充当前线上版本。上线成绩以可信发布机日志、Firebase live release 和实际站点结果为准，Actions 绿色本身只说明验证通过。

## 启用之前

- 先确认私有仓库 Actions 分钟数、存储和 Hosting 额度，不允许自动付费；确认 `main` 受保护，同时获准的 CMS 账号仍能提交登记。保护发布代码和工作流需要独立的写权限控制；仅有分支名或布尔开关不构成信任边界。
- `STATIC_ACTIONS_FREE_VERIFIED` 和 `STATIC_LIVE_ENABLED` 两个仓库变量均设为 `true` 才可晋级。启用是单独的生产操作。本地安装或跑单测不会修改这些设置。
- 发布机需要 PowerShell 7、Git、GitHub CLI（私有库 contents/actions/variables/分支信息只读）、Bun 和 Firebase 工具。管理员管理 `STATIC_PUBLISHER_ROOT` 下的 `bin/`、`state/`、`candidates/`；将审核过的轮询和发布脚本安装到 `bin/`，不能从待发布提交运行生产驱动脚本。镜像仓库的 git 凭据只用于读取，不将云发布身份放到 GitHub runner。
- 交接现有生产状态时，核对 Firebase 当前 release 和站点，保留其完整已验证候选及仓库外的激活记录。不要以 `--first` 跳过迁移。不要把状态当成一个有有效期的 CI artifact。避免其他机器或人为发布绕开同一发布锁。
- 发布端用 Windows 和 PowerShell 7.4+。在 `bin/` 同时安装审核过的 `candidate.ts`、`platform-state.ts` 供可信端校验。根目录 `publisher.json` 指定 `bun`、`git`、`python`、`firebase` 程序的绝对路径，以及与发布根分离的 `buildRoot`。Python 需安装 `google-auth` 和 `requests`。发布端用 ADC 读取项目计费和 Hosting 状态并发布，不使用个人 Firebase 登录。
- 以发布账户把独立非管理员构建账户的 `PSCredential` 通过 `Export-Clixml` 保存为根目录 `builder.credential.xml`，用 Windows ACL 限制访问。构建账户只能写自己的构建目录，不可读取发布身份或修改前一候选、可信状态、镜像或发布工具。Git 镜像禁用自动换行转换，保持登记文件与提交字节一致。部署包及下载缓存占用本机磁盘，清理时务必保留当前上线和待核实的候选。
- 以管理员批准的独立调度器定期运行一次轮询（例如每 5 分钟）。不要将交互式开发机、长期云令牌或 SSH 管理权限交给 GitHub Actions。发布机离线时不会上线；恢复后只发布仍有效的最新登记。

## 验收与故障处理

以真实 main 登记提交验证 Actions 成功、对应 SHA 的候选、Firebase live 版本和归档摘要，再从正式入口检查 GET/HEAD、旧制品和新增文件。对照其他分支、PR、非登记文件、无效登记、连续两次更新和重复轮询。控制台手工发布或上线后本地记录写入失败时，先核对远端激活与候选摘要，再恢复可信记录。不得盲目重复部署或回滚到含已撤制品的版本。

连续提交时，以最后一次修改登记的提交为准，不以哪个 run 先结束为准；还原到相同字节也算新变更。重复轮询或重跑同一已发布登记不应重复上线。生产验收还应验证不清缓存访问已撤路径时无旧跳转。故障通知接收人需要能查看发布端任务失败记录并停止调度；不能用 CI 验证通过代替上线通知。

# 平台来源本地验收

本地构建不发布到 Firebase。不要用生产凭据运行受控夹具；CF 的真实消费只有在具备用途授权、受管密钥和可分发项目时才单独验收。

## 构建输入

候选 CLI 提取当前 Git `HEAD` 里的构建脚本与登记文件，不能靠工作树未提交的脚本验收候选。开发期在**不带远端的临时仓库**固定同一份待验脚本、浏览素材和登记，再从该仓库调用 CLI。登记只写 GA 和来源。例如：

```json
{"version":2,"projects":[{"coordinate":"settingdust.preloading_tricks:PreloadingTricks","sources":[{"type":"modrinth","projectId":"FFeAJNCx"}]}]}
```

上例只演示纯平台薄 POM。若消费需要作者声明的 Gradle 变体，应在同一登记中保留获准的作者 Maven 来源；仅有 MR 项目不会生成 `.module`。平台 API 返回的依赖不转换为 Maven 依赖。

## 激活证据

首次验收使用一个新的、位于仓库外且由测试发布者控制的状态目录；首次构建不是清除旧状态的方法。后续验收应从受信发布者**独立取得**当前站点和实际发布标识，并提供与发布记录对应的已验候选。分别保留状态和候选；不将记录、选择清单或密钥放入公开站点。

```sh
bun run scripts/candidate.ts MANIFEST NEW_DIRECTORY --site SITE --state-root ABS_DIR --first
bun run scripts/candidate.ts verify NEW_DIRECTORY
bun run scripts/candidate.ts MANIFEST NEXT_DIRECTORY --site SITE --state-root ABS_DIR --active RELEASE --previous ACTIVE_CANDIDATE_DIRECTORY
```

`--previous` 指向已激活版本的候选目录，不是最近一次构建的输出。将 `RELEASE` 与发布者独立提供的当前标识核对；不要从待验证目录反推出这个参数。验证包完整性不能证明已经激活。无平台来源的原用法不需要这些参数。

受信发布端确认激活成功后，先在状态目录中写入临时文件，再原子替换 `<ABS_DIR>/<SITE>.activation.json`。构建器对该目录只读；仅构建或运行 `verify` 均不得推进记录。记录格式如下（替换示意值）：

```json
{"version":1,"site":"SITE","release":"RELEASE","archiveSha256":"<hosting.tar 原始字节的 SHA-256>","selectionsSha256":"<selections.json 原始字节的 SHA-256>"}
```

两个摘要都使用 64 位小写十六进制。直接哈希实际激活候选中的文件，不重新打包，也不解析后重新序列化 JSON。若测试首次构建之后尚未模拟激活，后续 `--active` 报缺记录是预期行为。

模拟 A 已激活、B 仅构建、C 在重启后遇到同路径冲突。C 只能沿用仍合格的 A；A 失去许可后，曾经激活也不能恢复它。用权属受控的本地记录演练不证明生产激活，同一部署方在真正切换时仍须核对站点、当前发布和归档摘要。

## 判定结果

- 用 `verify` 校验归档，再服务实际归档。区分“生成成功”“包一致”“客户端已消费”“已正式发布”四类结果。
- 核对原站 GET/HEAD 方法、精确跳转、独立摘要、描述原始字节、无 JAR 镜像。固定样例的作者变体与普通 Maven classifier 分开验证。
- 受控 MR/CF 与真实平台分别报告；未读页或请求失败不是上游缺失。未经批准的真实来源不访问、不标通过。生产撤下和 CDN 缓存验证不属于本地结果。

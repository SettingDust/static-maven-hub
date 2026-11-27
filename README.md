# Static Maven Hub

一个聚合 Maven、Modrinth 和 CurseForge 的只读 Maven 入口。项目目前只有文档，没有同步程序、已发布仓库或部署资源。

维护者登记一次项目映射，而非逐版本上传。例如，Preloading Tricks 保留作者 Maven 坐标，并关联 Modrinth 项目；同一原始版本的每个文件单独按索引选择来源。作者已有的文件优先，查询失败不当作缺失。

只有平台来源时，自行指定命名空间和 artifactId。例如可将 CurseForge 项目映射到 `mods.community:example-mod`，不要求使用 `cf` 前缀。

新会话从这里开始：读[产品需求](docs/prd/maven-repository.md)确认用户目标，再读[行为规格与验收](docs/specs/maven-repository.md)核对结果。[免费托管提案](docs/proposals/free-hosting.md)解释 Actions 和 Pages 可以承担什么、还需证明什么。两份规范是本项目的独立正文；实现方案与部署尚未批准。

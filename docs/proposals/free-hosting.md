# 免费托管候选：GitHub Actions 与 Cloudflare Pages

前提是满足[产品需求](../prd/maven-repository.md)与[技术规格](../specs/maven-repository.md)。以下是可行性分析，不是以 Git 清单替代管理 API、删除按需解析或启动部署的决定。

| 可评估的用途 | 不能据此宣称已满足的合同 |
| --- | --- |
| Actions 对确认缺少校验值的所选文件流式补算，或构建公开视图 | 先按免费运行预算估算文件大小、数量和重试成本；超预算保留未完成状态，不转由客户端下载请求代算。CI 成功不代表配置管理、逐来源执行／保存和周期恢复已满足。 |
| Pages 提供公开页面或已生成的静态表示 | 静态文件及固定重定向本身不能验证当前资格、处理冷目标或及时撤回失效入口。不得未经资格检查把旧快照当兜底。 |
| 保留动态管理和消费入口，只将适合静态化的工作移出下载路径 | 仍须验证按需解析、完整索引 XML、作者表示与校验、逐文件 Maven 优先、并发换代和真实客户端行为。静态内容不得成为绕过这些检查的第二入口。 |

若用 Actions 定时检查来源，生产默认每小时调用刷新程序。60 秒是测试实例的周期：测试直接运行同一刷新入口，不依赖 Actions 定时事件。Actions 的最短调度间隔不是该项验收的选型限制。

需要对照的动态方案是 Worker 提供消费和管理入口、D1 保存元数据与执行状态、Queue 执行有界任务、Cron 触发定时刷新。新项目不复用其它项目的资源。Actions 和 Pages 不能仅凭发布成功证明行为等价；若按需解析、失效检查或受限来源不能用纯静态入口满足，应在实施计划中给出动态部分、费用上界和验法，再确认是否采用。

成本评估按实际账户核对 [GitHub Actions 计费](https://docs.github.com/en/billing/concepts/product-billing/github-actions)、[Pages 限额](https://developers.cloudflare.com/pages/platform/limits/)及[重定向限制](https://developers.cloudflare.com/pages/configuration/redirects/)。未知成本不视为零，不自动付费。本目录没有启用工作流、部署页面或验证容量。

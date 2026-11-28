# 单作者试点：运行动态后端

Firebase Hosting 首跳不存储映射、不持有管理 token。本节仅在已有机器上运行动态服务，不需要选择云厂商，也不会部署任何 Firebase 资源。`/maven/` 与 `/admin/mappings` 都由后端处理；只有为后端配置实际可访问的 HTTPS 入口，外部客户端才能使用它。不要经明文公网 HTTP 发送 Bearer token。

## 一个实例、一块卷

需要可运行 Linux 容器的主机，以及支持 SQLite 文件锁、跨容器重建仍保留的读写卷。禁止将副本数调到 2、滚动更新时并行运行新旧实例，或将数据库放到容器可写层、tmpfs、临时盘。镜像会检查 `/data` 是挂载点且数据库路径未被改走；它无法判断挂载介质是否真正持久。无持久盘或不能保证单实例的平台不适用。命名卷也不等于备份：需要迁移时先停止服务，再备份整个卷（包含 SQLite 旁文件），在新主机恢复并核对映射后再切流量。

以下命令在仓库根目录执行。运行前用本机秘密管理工具将随机管理密钥注入调用进程的 `HUB_ADMIN_TOKEN` 环境变量；`HUB_APPROVED_ROOTS` 由维护者设置为实际批准的 HTTPS 仓库根 URL（多个用逗号分隔）。两者都必填，不要写进镜像、静态页面、命令历史或构建参数。控制本机 Docker 管理权限，有该权限者可以读取容器环境。

```sh
docker build -t static-maven-hub:pilot-local .
docker volume create static-maven-pilot-data
docker run -d --name static-maven-pilot --mount type=volume,source=static-maven-pilot-data,target=/data -p 127.0.0.1:3080:3080 -e HUB_ADMIN_TOKEN -e HUB_APPROVED_ROOTS static-maven-hub:pilot-local
```

容器使用非 root 用户，监听 `0.0.0.0:3080`，示例只向主机 loopback 发布；可由同主机 HTTPS 反向代理接入。使用自己的 bind mount 时，提前使目录对容器用户 `bun` 可写。镜像仅复制四个运行时源文件，不复制本地数据库、凭据、站点或测试。非容器运行 `bun run src/main.ts` 仍默认监听 `127.0.0.1:3080`；可用 `HUB_HOST`、`HUB_PORT`、`HUB_DB` 显式配置，试点时 `HUB_DB` 应指向持久目录的绝对路径。

## 验证、重建与回退

1. 未附凭据 GET `http://127.0.0.1:3080/admin/mappings` 应返回 401（不是 200 的健康检查）。携带当前 Bearer token 访问应为 200。
2. 通过管理 API 为已批准源注册一个新的测试坐标，确认 POST 返回 201，记录 group/artifact。
3. 执行 `docker stop static-maven-pilot`，再 `docker rm static-maven-pilot`；不要删除或清理命名卷。重新执行上述 `docker run`。携带 token GET `/admin/mappings/<group>/<artifact>` 应为 200，并返回原 root。轮换 token 时注入新值后重建，旧值应为 401。
4. 回退前先隔离公开流量（包括直连后端的入口），再停新实例。在隔离环境用已知可用的旧镜像启动单个实例；数据库版本兼容时沿用原卷，不兼容时从升级前备份恢复到另一块卷，保留原卷供核对。
5. **恢复旧备份不是撤销停用、删除、换代或撤批的授权。** 用备份后的变更记录或回退前保存的当前状态逐坐标核对并重放这些变化；同时向维护者确认当前批准源，使用当前批准清单和有效 token，不沿用备份时的授权。缺少记录、无法确认现行状态的坐标一律停用或删除；无法确定受影响范围时保持整个入口隔离。
6. 切流前在隔离入口对每个受影响的旧 Maven 路径分别做 GET、HEAD，不自动跟随重定向：已停用、删除或撤批的路径不得返回内容或重定向；已换代的路径不得给出旧地址，并应符合当前映射。不仅要看管理列表，还要实际检查响应状态和 `Location`。所有旧入口逐一验证通过后才恢复公开流量；失败则继续隔离。撤除测试坐标时仅删除该坐标。

自动本地检查：`bun test ./tests/runtime-restart.test.ts` 用两个独立进程、临时数据库和随机 token 验证注册、重启读取及旧 token 失效，**不**证明主机卷、公开 HTTPS 或 Firebase 已打通。发布前还需在目标机器实际执行容器重建检查。

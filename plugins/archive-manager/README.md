# @dfy-plugins/dsh-archive-manager

DeepSeek Harness 归档会话管理插件：在「设置」里新增「归档管理」页，
按项目列出已归档的对话，并支持取消归档、永久删除单条或全部删除。

- Host 半区通过工作区注册表管理归档。DSH 0.4 直接查询会话和投影，按工作区 ID 分组，显示默认环境的主目录。旧版仍按磁盘记录读取。
- Client 半区：注册 `settings.section` 设置页（id: `archives`，标签「归档管理」）

## 构建与测试

```bash
pnpm install
pnpm run typecheck   # host + client 类型检查
pnpm run build       # tsc -> lib/index.js + esbuild 打包 -> lib/client.js
pnpm test            # node --test（归档逻辑，基于临时目录）
```

## 安装

```bash
dsh plugin --profile web add /path/to/dfy-dsh-plugins/plugins/archive-manager
```

`dsh.bundle.patch` 让插件加入 Profile 层栈；`dsh.client` 让浏览器端扫描并加载
`./client` bundle。重启 DeepSeek Harness 后生效。

## 使用

设置 →「归档管理」：按项目查看对话标题和最后活动时间；点击「取消归档」可立即
恢复到原项目与原位置，点击垃圾桶并确认后永久删除。删除只针对**已归档**对话；
右上角的「全部删除」会在二次确认后永久删除当前全部归档对话，未归档对话会被拒绝。
DSH 0.4 使用官方删除接口。关联的侧对话和子智能体会话也会一并删除。会话被其他进程占用或后端拒绝删除时，插件保留原记录并提示错误。旧版使用磁盘删除方式，保留归档标记以隐藏旧索引。

# CoopAgent

本地运行的多 Agent 协作原型。目前只接入 Codex。用一份 JSON 计划指定每个任务的 Agent 类型、账号和依赖。示例让两个账号并行审查同一个 Git 仓库，随后由第三个 Agent 读取两份报告并排序。

[分阶段执行计划](docs/execution-plan.md) · [架构文档入口](docs/architecture.md)（总架构 → 子模块 → 二级模块） · [双账号示例](examples/review.json)

## 离线体验

需要 Node.js 22+，没有第三方依赖。以下命令无需登录，也不会请求模型。

```sh
npm test
npm run demo
```

演示走真实调度器，使用固定的模拟报告。输出中 `demo` 为 `true`，最后一项 `lead` 应同时包含 `architecture` 和 `testing`。

## 连接两个 Codex 账号

需要 PATH 中有可直接执行的 [Codex CLI](https://developers.openai.com/codex/cli/)，Windows 使用 `codex.exe`。需要可用的系统凭据库。请在自己信任的 Git 仓库内运行，只使用有权访问该仓库的账号。

```sh
node src/cli.js login alpha --agent codex
node src/cli.js login beta
node src/cli.js status alpha
node src/cli.js status beta
node src/cli.js run examples/review.json
```

逐次完成浏览器授权，第二次留意浏览器选中的身份。别名仅代表本地配置，两个别名可能登录同一个实际账号。最后一条命令会真实调用 Codex，消耗相应账号额度。要退出单个账号，运行 `node src/cli.js logout beta`。

- 在计划中用 `"agent": "codex"` 指定任务的执行器。`login`、`status` 和 `logout` 支持 `--agent codex`。两处省略时都默认使用 Codex。指定尚未接入的类型（如 `claude`）会在访问账号前报错。
- 每个别名使用独立的 `~/.coopagent/accounts/codex-<别名>`，凭据交给 Codex 的 `keyring` 后端。系统凭据库不可用时不自动降级到明文。平台不读取或复制默认 `~/.codex/auth.json`。
- 审查目录为启动命令时的工作目录。计划中的 `id` 和 `account` 以小写字母开头，最长 48 位，可包含小写字母、数字、下划线和连字符。`prompt` 必填，`dependsOn` 可省略。修改示例即可复用同一账号或添加任务。
- 先校验整张依赖图、Agent 类型和各账号登录状态。单次计划最多并发 4 个任务，同一 `agent + account` 组合同时执行 1 个。单任务限时 10 分钟，标准输出和错误流各限 4 MiB。任务失败会阻断依赖它的分支，独立分支继续。
- 运行进度发往 stderr，结果以 JSON 写到 stdout。存在失败、阻断或预检错误时退出码非零。报告可能包含仓库信息，请谨慎保存。

## 范围

当前支持单机、单用户、只读、一次性执行。每个任务启动独立的 `codex exec`，多个任务可读同一份代码。仅把直接依赖的最终文本传给下游，**跨账号依赖意味着报告会发给另一个账号**。请先核对各账号的数据访问范围。只读限制写操作，无法阻止读取敏感文件，账号目录也无法提供操作系统级别的用户隔离。

暂未实现桌面界面、写代码的独立 worktree、断点恢复和交互式审批。运行中请勿用另一进程重新登录或退出同一别名。

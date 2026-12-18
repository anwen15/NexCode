# NexCode

本地运行的多 Agent 协作原型。目前只接入 Codex。用一份 JSON 计划指定每个任务的 Agent 类型、账号和依赖。示例让两个账号并行审查同一个 Git 仓库，随后由第三个 Agent 读取两份报告并排序。

[本地运行时](src/runtime.js) · [双账号示例](examples/review.json)

本地设计文档位于 `docs/architecture.md` 和 `docs/execution-plan.md`，不随 Git 仓库分发。

## 离线体验

需要 Node.js 22.13+，使用内置 `node:sqlite`，已在 Node.js 24.15 上验证。以下命令无需登录，也不会请求模型。

```sh
npm test
npm run demo
```

演示走真实调度器，使用固定的模拟报告。输出中 `demo` 为 `true`，最后一项 `lead` 应同时包含 `architecture` 和 `testing`。

## Windows 桌面客户端

解压便携包，保留 `NexCode.exe` 和同级的 `runtime` 文件夹，双击 `NexCode.exe`。默认使用离线执行器演示一次完整协作，不访问账号。客户端使用原生 WPF 控件，通过进程管道连接随包提供的 Node.js Runtime，无需浏览器或单独启动服务。

从源码构建需要 Windows x64、.NET Framework 4.8、Node.js 22.13+ 和 curl。首次构建或更换 Node 版本时，构建脚本从 Node.js 官方仓库下载匹配的许可证。重新构建前请关闭已运行的客户端，等待空闲主机退出。

```sh
npm run build:desktop
npm run test:desktop
npm run ui
```

以上命令分别用于构建、执行离线 WPF 交互测试、构建并启动。构建目录为 `dist/NexCode/`。源码包括[窗口布局](desktop/Window.xaml)、[控件与交互](desktop/Window.cs)、[进程通信](desktop/Runtime.cs)、[桌面运行时入口](src/desktop.js)、[会话工作区](src/workspace.js)和[构建脚本](desktop/build.js)。

- 选择「新建协作」，核对计划、账号和上游依赖。提交的目标会追加到每项任务。按 Enter 发送，Shift + Enter 换行。
- 在「agent集群」点选 Worker 图标或上下文块，查看该次派发的要求和报告来源。「查看任务」展示派发 ID、阻断原因和报告正文。超过三个任务时可按组切换。
- 总 Agent 位置展示 Runtime 的静态计划。只有整个计划成功且有唯一末端任务时，才能向该任务的账号追问。发送内容包括最终报告和当前会话的问答历史。
- 「新建对话」使用计划内选定的单个账号，不生成协作任务。每轮单独执行，历史资料超过 64,000 个字符时会提示新建对话。

登录计划使用的账号后，选择左下角「打开 Codex 模式」，选取受信任的项目文件夹。也可从项目目录运行下列命令。启动窗口不会自动运行真实任务。**在真实模式发送消息或提交计划会消耗账号额度**。可用 `--plan` 指定其他受信任的计划。

```sh
npm run ui -- --live --plan examples/review.json
```

## 共享主机与恢复

同一用户、同一模式下的桌面窗口和 CLI 通过本机 IPC 共用一个 [Runtime Host](src/host.js)。[窗口桥接进程](src/desktop.js)退出后，已受理的任务仍由主机执行。空闲约一分钟后主机自动退出，下次使用时按需启动。未发送草稿仅在窗口内保存。

演示和真实数据分别在 `~/.nexcode/demo/` 与 `~/.nexcode/live/`。调度权由 `owner.sqlite` 独占，`workspace.sqlite` 保存项目、会话正文、任务提示、报告、派发来源和回执。**这些本地数据库与备份包含明文项目资料，请勿上传或共享。** 系统凭据库仍由 Codex 管理。不要在运行期间删除锁或替换数据库。

在项目目录运行以下命令。保留 `--demo` 可安全演练。重复使用同一请求 ID 和内容会返回原运行，改用新 ID 才会创建新运行。

```sh
node src/cli.js hello --demo
node src/cli.js run examples/review.json --demo --request-id review-01
node src/cli.js receipt review-01 --demo
node src/cli.js runs --demo
node src/cli.js inspect <runId> --demo
node src/cli.js events <runId> --after 0 --demo
node src/cli.js claims --demo
node src/cli.js backup --demo
node src/cli.js inspect-backup <副本.sqlite>
```

- 使用 `pause` 暂停领取，`cancel` 拒绝新派发及迟到报告。已启动的只读调用可继续收尾。主机中断后，先用 `recover <runId>` 查看现场，确认后执行 `resume <runId>`。查询和恢复核对均不触发模型调用。控制命令支持 `--request-id`。
- 已有启动意图但结果未知时，账号保留占用。核对真实进程、工具与外部结果后，才能用 `resolve <runId> --dispatch <派发ID> --evidence "停止证据"` 标记已停止。失联对话或账号操作使用 `resolve-claim <holder> --evidence "停止证据"`。核对不会伪造成功报告。尚未结束的运行可用 `retry` 加相同参数对已确认失败的派发申请新尝试。
- `policy` 查看当前项目版本，`configure <配置文件> --version <当前版本>` 显式更新。支持 `maxParallel`（1 到 4）、`allowCrossAccount`（默认允许计划声明的跨账号依赖）和附加基线列表 `repositories`（包含 `id`、绝对 `path`）。主机仍只在项目主目录执行。未提交的文件只记录有无改动，不保存工作目录副本。
- 备份包含业务库和同名 `.json` 清单。只读检查不会覆盖活动库，也不能证明备份后没有新操作。当前版本仅支持内联文本报告，外部附件与原库替换不自动处理。

## 在 Node.js 中调用

CLI 和默认程序调用接入同一个共享主机。以下示例注入离线执行器，使用独立的内存调度路径，展示汇总任务实际使用了哪两次派发的结果。

```js
import { readFile } from 'node:fs/promises'
import { executePlan } from './src/runtime.js'

const plan = JSON.parse(await readFile('examples/review.json', 'utf8'))
const run = await executePlan(plan, {
  resolveAgent(name) {
    if (name !== 'codex') throw new Error('示例仅模拟 Codex')
    return {
      manageAccount() {},
      execute(task, inputs) {
        return task.dependsOn.length ? Object.values(inputs).join('、') : task.id
      }
    }
  },
  onEvent(event) {
    console.error(event.sequence, event.type)
  }
})

console.log(run.runId)
console.log(run.dispatches.find(item => item.taskId === 'lead').inputDispatchIds)
```

省略 `resolveAgent` 会使用真实注册表并检查账号。预检失败时调用抛错，不启动任务。运行开始后，单项失败会记在 `results` 中，调用方应逐项检查 `status`。

`results` 按计划顺序返回，`dispatches` 按领取顺序记录执行尝试，`reports` 只包含成功交付的文本。用 `dispatchId` 关联派发与报告。受阻任务没有派发。`run` 和 `demo` 的标准输出仍只包含 `demo` 和 `results`，请求与运行 ID 写入标准错误流。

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
- 新账号使用 `~/.nexcode/accounts/codex-<别名>`。如果新目录下没有该别名，NexCode 会继续使用已有的 `~/.coopagent/accounts/codex-<别名>`，不迁移或复制凭据。凭据交给 Codex 的 `keyring` 后端。系统凭据库不可用时不自动降级到明文。平台不读取或复制默认 `~/.codex/auth.json`。
- 审查目录为启动命令时的工作目录。计划中的 `id` 和 `account` 以小写字母开头，最长 48 位，可包含小写字母、数字、下划线和连字符。`prompt` 必填，`dependsOn` 可省略。修改示例即可复用同一账号或添加任务。
- 先校验整张依赖图、Agent 类型和各账号登录状态。单次计划最多并发 4 个任务，同一 `agent + account` 组合同时执行 1 个。单任务限时 10 分钟，标准输出和错误流各限 4 MiB。任务失败会阻断依赖它的分支，独立分支继续。
- 运行进度发往 stderr，结果以 JSON 写到 stdout。存在失败、阻断或预检错误时退出码非零。报告可能包含仓库信息，请谨慎保存。

## 范围

当前支持单机、单用户、只读、一次性执行。每个任务启动独立的 `codex exec`，多个任务可读同一份代码。仅把直接依赖的最终文本传给下游，**跨账号依赖意味着报告会发给另一个账号**。请先核对各账号的数据访问范围。只读限制写操作，无法阻止读取敏感文件，账号目录也无法提供操作系统级别的用户隔离。

当前恢复粒度为已确认的报告和未启动的任务。尚未实现原模型线程续跑、独立 Agent 实例管理、自主规划、mem 认领与自动接替、写代码的独立 worktree 和交互式审批。请勿通过其他程序绕过主机修改在用账号。

# ai-scheduler · AI 机器人任务安排桥接

把使用者的模糊描述交给外部 AI 机器人整理成任务草案，经过预览、编辑与确认后写入现有清单 store。模块本身**不内置模型、不发起网络请求、不保存凭据**；语言模型由机器人侧提供，页面只通过注册的解析函数接收结果。

## 文件

```
index.js            常驻面板 UI、预览编辑、确认写入、事件生命周期
store.js            纯桥接逻辑：解析上下文、结果校验、预览令牌、幂等提交与回滚
styles.css          .mod-ai-scheduler-* 命名空间样式
__tests__/           node:test：解析契约、校验、并发、幂等、回滚
README.md            本文件
```

## 输入与输出

`mount(context)`：

- `context.root`：页面级常驻面板根 `<div data-module-root="ai-scheduler" hidden>`，在 `#view-root` 之外，只挂载一次。
- `context.state` / `context.data`：快照；面板不依赖视图锚点。
- `context.services.aiScheduler`：主干部创建的桥接服务，接口见下。

`createAiSchedulerService({ inbox, createId?, now?, timeZone?, timeoutMs? })`：

| 方法 | 说明 |
| --- | --- |
| `setParser(parser)` | 注册异步解析函数；使旧预览与未完成请求失效 |
| `clearParser()` | 清除解析器；使旧预览失效 |
| `status()` | `{ configured: boolean }` |
| `preview({ text })` | 使用宿主时钟与时区调用解析器，返回可编辑预览；不写入任务 |
| `commit(preview)` | 校验全部任务后批量写入；同一预览重复提交幂等 |
| `validateTask(input)` | 委托 `services.inbox.validateTask`，与新增任务共享校验 |

宿主独占 `now` / `timeZone`，避免调用方传入互相矛盾的日期上下文。`preview` 只接受 `text`（1–2000 字符）；解析器收到：

```ts
interface AiParserRequest {
  text: string;
  now: string;        // ISO 时间戳，例如 2026-12-04T15:14:00+08:00 的 UTC 表示
  today: string;      // 与 timeZone 一致的 YYYY-MM-DD
  timeZone: string;   // IANA 时区，例如 Asia/Shanghai
  maxTasks: number;   // 20
}
```

解析器返回：

```ts
interface AiParserResult {
  tasks: Array<{
    title: string;       // 1–80 code point，纯文本
    icon?: string;       // emoji 字符串，最多 8 code point，缺省 📝
    date?: string;       // YYYY-MM-DD；只填日期 = 全天任务
    start?: string;      // HH:mm，07:00–20:59；与 duration 成对
    duration?: number;   // 5–720 的整数；结束不得晚于 21:00
    due?: string;        // YYYY-MM-DD，且不得早于 date
  }>;
  clarifications?: string[]; // 有歧义时提问；存在时禁止提交
}
```

解析器输出按发布类型严格校验，不做 `String(number)` 之类的隐式转换。任务字段再由 `services.inbox.validateTask` 做最终业务校验。解析器超时默认 15 秒。

预览对象包含 `id`、`parserGeneration`、`today`、`timeZone`、`tasks[].key` 与 `clarifications`。服务端内存只保留最新预览的密钥与澄清状态：旧预览、伪造 id、重复 / 伪造 task key、解析器变更后的预览都不能提交。提交使用稳定 key 生成 `ai-<previewId>-task-N`，因此删除中间预览行不会改变后续任务 id。

## 界面与交互

- 顶栏常驻「AI 安排」入口，任何视图可用；面板为模态层 `role="dialog"`。
- 输入模糊内容 → 「整理为任务」→ 展示可编辑的任务卡片；可移除不需要的条目。
- 日期、开始、持续、截止都可修正；确认前不会写入。
- 机器人返回澄清问题时展示问题并禁用提交；使用者补充原文后重新整理。
- 确认加入后写入现有 inbox，自动进入日 / 周 / 月统一任务链路，并写浏览器本机快照。
- 「查看安排」打开第一项的日期；未排期任务打开今天。
- `Escape` 优先取消预览，否则关闭面板；面板打开时屏蔽日历导航快捷键。
- 所有文本转义；原始模糊内容不进入预览对象、不持久化，提交成功后清空输入框。

## 数据与不变量

- 任务只有确认后才写入；模块不创建第二份任务数据。
- 提交前验证全部任务与稳定 id；批量写入失败时按 id 对账并撤回本次新增。若回滚失败，错误明确标记 `rollbackFailed: true`，UI 不宣称已撤回。
- 同一预览重复提交返回已有任务，不重复添加；编辑已提交内容会产生 `AI_TASK_CONFLICT`，不覆盖原任务。
- 并发整理只接受最新请求；旧请求即使晚返回也会被丢弃。
- 澄清状态由服务端内存记录，调用方不能通过清空 `preview.clarifications` 绕过。
- 无日期 / 截止的任务按现有契约进入收集区；日期与时间始终使用宿主时区，不做 UTC 日期换算。
- 零运行时依赖、无网络请求、无凭据、无真实内容写入仓库。

## 错误码

`AI_INPUT_INVALID`、`AI_PARSER_NOT_CONFIGURED`、`AI_PARSER_INVALID`、`AI_PARSER_FAILED`、`AI_PARSER_TIMEOUT`、`AI_RESULT_INVALID`、`AI_TASK_INVALID`、`AI_CLARIFICATION_REQUIRED`、`AI_PREVIEW_INVALID`、`AI_PREVIEW_STALE`、`AI_TASK_CONFLICT`、`AI_COMMIT_FAILED`。

## 注册点（主干接口登记点）

- `index.html`：顶栏 `<button data-ai-toggle>`、页面级 `<div data-module-root="ai-scheduler" hidden>`、一行模块样式 `<link>`。
- `src/app.js`：创建 `aiScheduler` 服务、常驻 mount、入口开合与 `ai-scheduler:open-date` 导航、面板打开时屏蔽快捷键、`window.schedule.ai`。
- `src/modules/inbox/store.js`：新增纯校验 `validateTaskInput` 与 store 方法 `validateTask`，供桥接预览共享现有规则；`addTask` 复用同一校验，行为不变。
- `assets/styles.css`：顶栏 `.ai-entry` 与窄屏顶栏间距；面板样式全部在模块内。

完整机器人接入示例见 `docs/ai-scheduler.md`。

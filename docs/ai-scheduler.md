# AI 机器人任务安排桥接

版本：`0.10`
配套文档：`docs/interfaces.md`、`docs/schedule-api.md`、`docs/integration.md`

本文档说明如何把外部 AI 机器人接到「日程」：使用者输入模糊内容，机器人提取任务字段，页面预览并确认后写入现有日历。仓库只实现**桥接机制**；模型、认证和服务端端点由部署方 / 机器人侧提供，不在静态页面里放 token。

## 1. 当前边界

- 页面是零依赖静态应用，没有内置模型、后端或自动网络请求。
- 机器人在已打开的页面中注册一个解析函数：`window.schedule.ai.setParser(parser)`。
- 解析函数接收原文与宿主时间上下文，返回结构化任务或澄清问题。
- 页面展示可编辑预览；使用者确认后，模块通过 `services.inbox` 写入同一份任务数据。
- 写入后沿用现有日视图时间表、周图、月视图与本机快照持久化；不写回 `local/schedule.json`。
- 原始模糊内容不进入预览对象、不进入 localStorage、不提交 GitHub。

## 2. 注册解析器

在机器人已能执行的页面上下文（浏览器控制台、自动化 `Runtime.evaluate` 或受信任的页面脚本）中注册：

```js
window.schedule.ai.setParser(async ({ text, now, today, timeZone, maxTasks }) => {
  // 部署方实现：调用自己的机器人 / 模型服务。
  const response = await fetch('/api/bot/schedule/parse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, now, today, timeZone, maxTasks }),
  });
  if (!response.ok) throw new Error(`robot parse failed: ${response.status}`);
  return response.json();
});
```

`/api/bot/schedule/parse` 是**部署方接口示例，不是仓库已实现的路由**。接口应使用部署方已有认证，不要把 token 写进前端静态文件或仓库。

不接网络时，也可注册一个受信任的本地函数做自动化演示：

```js
window.schedule.ai.setParser(async () => ({
  tasks: [
    { title: '示例任务', date: '2026-12-09', start: '15:00', duration: 60 },
  ],
}));
```

清除注册：

```js
window.schedule.ai.clearParser();
window.schedule.ai.status(); // { configured: false }
```

注册或清除解析器会使旧预览与未完成请求失效。

## 3. 解析契约

### 3.1 输入

```ts
interface AiParserRequest {
  text: string;        // 去首尾空白，1–2000 code point
  now: string;         // ISO 时间戳（UTC 表示）
  today: string;       // 与 timeZone 一致的 YYYY-MM-DD
  timeZone: string;    // IANA 时区，例如 Asia/Shanghai
  maxTasks: number;    // 20
}
```

`now` / `today` / `timeZone` 由宿主服务统一提供，调用方不能给 `preview` 传入另一套日期上下文。相对日期（明天、下周三、周五前）必须基于 `today` 与 `timeZone` 解析；日期字段本身仍是本地 `YYYY-MM-DD`，不做 UTC 日期换算。

### 3.2 输出

```ts
interface AiParserResult {
  tasks: Array<{
    title: string;
    icon?: string;
    date?: string;
    start?: string;
    duration?: number;
    due?: string;
  }>;
  clarifications?: string[];
}
```

字段规则与现有 Task 一致：

- `title`：1–80 code point 纯文本。
- `icon`：可选 emoji 字符串，最多 8 code point，缺省 `📝`。
- `date`：可选 `YYYY-MM-DD`；只填日期 = 全天任务。
- `start` + `duration`：必须成对；开始 07:00–20:59，持续 5–720 分钟整数，结束不晚于 21:00。
- `due`：可选 `YYYY-MM-DD`，不得早于 `date`。
- 不填 `date` / `due`：进入未排期收集区。
- 一次最多 20 项；澄清问题最多 10 条。

解析结果按类型严格校验：标题 / 日期 / 时间必须是字符串，持续分钟必须是 number；不做隐式转换。

### 3.3 模糊与澄清

机器人不应猜测缺失的关键信息。遇到「下周」「下午」「一会儿」等无法唯一确定的表达时，在 `clarifications` 中提问，必要时返回已经确定的任务与问题：

```js
{
  tasks: [{ title: '整理周报', due: '2026-12-11' }],
  clarifications: ['周报计划在哪一天完成？'],
}
```

只要本次预览存在澄清问题，页面就禁用提交；服务端内存也会记住该状态，不能通过修改预览对象绕过。使用者把答案补充到原文后重新整理。

## 4. 页面与运行时 API

### 4.1 页面流程

1. 顶栏点击「AI 安排」。
2. 输入模糊内容，点击「整理为任务」。
3. 机器人返回结果；页面显示任务卡片与澄清问题。
4. 使用者可修改标题、日期、开始、持续、截止，或移除不需要的任务。
5. 点击「确认加入 N 项」后写入；「查看安排」跳到第一项日期。

### 4.2 `window.schedule.ai`

| 方法 | 说明 |
| --- | --- |
| `setParser(parser)` | 注册解析函数，返回 `{ configured: true }` |
| `clearParser()` | 清除解析器，返回 `{ configured: false }` |
| `status()` | 返回 `{ configured: boolean }` |
| `preview({ text })` | 异步返回最新预览；不写入任务 |
| `commit(preview)` | 同步写入预览任务，返回 `{ tasks, added, existing }` |
| `validateTask(input)` | 使用 inbox 的同一套规则校验并规范化任务，不写入 |

直接调用示例：

```js
const preview = await window.schedule.ai.preview({ text: '下周三下午三点整理周报一小时' });
// 可修改 preview.tasks 的字段，或移除整项；不要修改 id / key。
const result = window.schedule.ai.commit(preview);
// { tasks, added, existing }
```

只有最新预览可以提交；旧预览、伪造 id、重复 / 伪造 task key、解析器变更后的预览都会失败。同一预览重复提交是幂等的，不会重复添加。

## 5. 错误与回滚

错误码：

- `AI_INPUT_INVALID`：内容、宿主时钟或时区无效。
- `AI_PARSER_NOT_CONFIGURED` / `AI_PARSER_INVALID`：未注册或注册值不是函数。
- `AI_PARSER_FAILED` / `AI_PARSER_TIMEOUT`：机器人失败或超时（默认 15 秒）。
- `AI_RESULT_INVALID` / `AI_TASK_INVALID`：返回结构或任务字段不合法。
- `AI_CLARIFICATION_REQUIRED`：预览仍有澄清问题。
- `AI_PREVIEW_INVALID` / `AI_PREVIEW_STALE`：预览结构、密钥或版本无效。
- `AI_TASK_CONFLICT`：同一稳定 id 已存在但内容不同。
- `AI_COMMIT_FAILED`：批量写入失败；`rollbackFailed: true` 表示部分新增未能撤回。

提交前会校验全部任务。写入过程中失败时，模块按稳定 id 对账并撤回本次新增；若回滚失败，页面明确提示检查日历，不宣称已撤回。

## 6. 已知边界

- 批量写入在内存中逐条调用现有 `inbox.addTask`，因此订阅者可能观察到中间状态；若日视图同时有未保存的手工表单草稿，连续重绘可能影响草稿。当前没有引入新的 batch / 通知抑制接口，保持 inbox 既有契约不变。
- 面板有 `role="dialog"` / `aria-modal` 与 `Escape`，但尚无焦点陷阱；这与现有蓄水池面板一致。
- 注册的解析函数是受信任代码，会接收原始内容；前端无法限制它自行发起的网络请求或日志行为。

## 7. 安全与隐私

- 只注册受信任的解析函数；原始内容会交给该函数及其部署端。
- 不要把飞书私有内容、真实安排、凭据或 token 写进仓库、测试、Issue、PR 或公共预览。
- 机器人服务端必须自己做认证、授权、限流与内容校验；前端校验不是安全边界。
- 具体任务内容仍只放本地内容层；运行时确认写入使用浏览器本机快照，不提交 GitHub。

/**
 * AI scheduler bridge: pure orchestration between an external bot parser and
 * the canonical inbox store. No network calls, credentials or DOM access live
 * here; the host supplies the parser and the inbox service.
 */

import { parseDateKey, toDateKey } from '../../calendar.js';

export const AI_TEXT_MAX_LENGTH = 2000;
export const AI_MAX_TASKS = 20;
export const AI_MAX_CLARIFICATIONS = 10;
export const AI_DEFAULT_TIMEOUT_MS = 15000;

export const AI_ERROR_CODES = Object.freeze({
  INPUT_INVALID: 'AI_INPUT_INVALID',
  PARSER_NOT_CONFIGURED: 'AI_PARSER_NOT_CONFIGURED',
  PARSER_INVALID: 'AI_PARSER_INVALID',
  PARSER_FAILED: 'AI_PARSER_FAILED',
  PARSER_TIMEOUT: 'AI_PARSER_TIMEOUT',
  RESULT_INVALID: 'AI_RESULT_INVALID',
  TASK_INVALID: 'AI_TASK_INVALID',
  CLARIFICATION_REQUIRED: 'AI_CLARIFICATION_REQUIRED',
  PREVIEW_INVALID: 'AI_PREVIEW_INVALID',
  PREVIEW_STALE: 'AI_PREVIEW_STALE',
  TASK_CONFLICT: 'AI_TASK_CONFLICT',
  COMMIT_FAILED: 'AI_COMMIT_FAILED',
});

function invalid(code, message, details = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, details);
  return error;
}

function codePointLength(value) {
  return [...value].length;
}

function normalizeText(value) {
  if (typeof value !== 'string') throw invalid(AI_ERROR_CODES.INPUT_INVALID, '请先输入要整理的内容');
  const text = value.trim();
  if (!text) throw invalid(AI_ERROR_CODES.INPUT_INVALID, '请先输入要整理的内容');
  if (codePointLength(text) > AI_TEXT_MAX_LENGTH) {
    throw invalid(AI_ERROR_CODES.INPUT_INVALID, `内容不能超过 ${AI_TEXT_MAX_LENGTH} 个字符`);
  }
  return text;
}

function defaultTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

function normalizeTimeZone(value) {
  const timeZone = String(value ?? '').trim();
  if (!timeZone) throw invalid(AI_ERROR_CODES.INPUT_INVALID, '当前环境无法确定时区，暂时不能整理');
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone });
  } catch {
    throw invalid(AI_ERROR_CODES.INPUT_INVALID, '时区无效');
  }
  return timeZone;
}

function normalizeNow(value) {
  const date = value === undefined ? new Date() : value instanceof Date ? new Date(value) : new Date(value);
  if (!Number.isFinite(date.getTime())) throw invalid(AI_ERROR_CODES.INPUT_INVALID, '解析时间无效');
  return date;
}

function normalizeToday(value, now) {
  const text = String(value ?? toDateKey(now)).trim();
  const parsed = parseDateKey(text);
  if (!parsed || toDateKey(parsed) !== text) {
    throw invalid(AI_ERROR_CODES.INPUT_INVALID, 'today 必须是 YYYY-MM-DD');
  }
  return text;
}

function dateKeyInTimeZone(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function normalizeClarifications(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > AI_MAX_CLARIFICATIONS) {
    throw invalid(AI_ERROR_CODES.RESULT_INVALID, 'clarifications 必须是最多 10 项的字符串数组');
  }
  return Array.from(value, (item) => {
    if (typeof item !== 'string') {
      throw invalid(AI_ERROR_CODES.RESULT_INVALID, '澄清问题必须是字符串');
    }
    const text = item.trim();
    if (!text || codePointLength(text) > 500) {
      throw invalid(AI_ERROR_CODES.RESULT_INVALID, '澄清问题必须是非空文本');
    }
    return text;
  });
}

function assertDraftTypes(candidate, index, strict) {
  for (const field of ['title', 'icon', 'date', 'start', 'due']) {
    if (candidate[field] !== undefined && typeof candidate[field] !== 'string') {
      throw invalid(AI_ERROR_CODES.TASK_INVALID, `第 ${index + 1} 项任务的 ${field} 必须是字符串`, { taskIndex: index });
    }
  }
  if (candidate.duration !== undefined) {
    const validType = strict ? typeof candidate.duration === 'number' : ['number', 'string'].includes(typeof candidate.duration);
    if (!validType) {
      throw invalid(AI_ERROR_CODES.TASK_INVALID, `第 ${index + 1} 项任务的 duration 类型无效`, { taskIndex: index });
    }
  }
}

function normalizeDraft(candidate, index, inbox, { strict = false } = {}) {
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw invalid(AI_ERROR_CODES.RESULT_INVALID, `第 ${index + 1} 项不是有效任务`, { taskIndex: index });
  }
  assertDraftTypes(candidate, index, strict);
  try {
    return inbox.validateTask(candidate);
  } catch (cause) {
    throw invalid(AI_ERROR_CODES.TASK_INVALID, `第 ${index + 1} 项任务未通过日历校验`, {
      taskIndex: index,
      cause,
    });
  }
}

function normalizeResult(result, inbox) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw invalid(AI_ERROR_CODES.RESULT_INVALID, '机器人返回的任务格式无效');
  }
  if (!Array.isArray(result.tasks) || result.tasks.length > AI_MAX_TASKS) {
    throw invalid(AI_ERROR_CODES.RESULT_INVALID, `tasks 必须是最多 ${AI_MAX_TASKS} 项的数组`);
  }
  const clarifications = normalizeClarifications(result.clarifications);
  if (result.tasks.length === 0 && clarifications.length === 0) {
    throw invalid(AI_ERROR_CODES.RESULT_INVALID, '机器人没有返回任务或澄清问题');
  }
  const tasks = Array.from(result.tasks, (task, index) => normalizeDraft(task, index, inbox, { strict: true }));
  return { tasks, clarifications };
}

function sameTask(left, right) {
  return ['title', 'icon', 'date', 'start', 'duration', 'due'].every(
    (key) => (left[key] ?? '') === (right[key] ?? '')
  );
}

function normalizePreviewId(value) {
  const id = String(value ?? '').trim();
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id)) {
    throw invalid(AI_ERROR_CODES.PREVIEW_INVALID, '预览标识无效，请重新整理');
  }
  return id;
}

function taskKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!/^task-[1-9]\d*$/.test(key)) throw invalid(AI_ERROR_CODES.PREVIEW_INVALID, '任务标识无效，请重新整理');
  return key;
}

/**
 * @param {{
 *   inbox: {
 *     validateTask(input: object): object,
 *     listTasks(): object[],
 *     addTask(input: object): object,
 *     deleteTask(id: string): object
 *   },
 *   createId?: (prefix: string) => string,
 *   now?: () => Date,
 *   timeZone?: string,
 *   timeoutMs?: number
 * }} options
 */
export function createAiSchedulerService({ inbox, createId, now = () => new Date(), timeZone, timeoutMs = AI_DEFAULT_TIMEOUT_MS } = {}) {
  if (
    !inbox ||
    typeof inbox.validateTask !== 'function' ||
    typeof inbox.listTasks !== 'function' ||
    typeof inbox.addTask !== 'function' ||
    typeof inbox.deleteTask !== 'function'
  ) {
    throw new TypeError('ai-scheduler: services.inbox must provide validateTask/listTasks/addTask/deleteTask');
  }
  if (typeof now !== 'function') throw new TypeError('ai-scheduler: now must be a function');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TypeError('ai-scheduler: timeoutMs must be positive');
  const configuredTimeZone = timeZone === undefined ? null : normalizeTimeZone(timeZone);

  let idSequence = 0;
  const nextId =
    typeof createId === 'function'
      ? createId
      : (prefix) => {
          idSequence += 1;
          const random = globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${idSequence}`;
          return `${prefix}-${random}`;
        };

  let parser = null;
  let parserGeneration = 0;
  let requestSequence = 0;
  let latestRequest = 0;
  let activePreview = null;

  function invalidatePreview() {
    parserGeneration += 1;
    requestSequence += 1;
    latestRequest = requestSequence;
    activePreview = null;
  }

  function setParser(value) {
    if (typeof value !== 'function') throw invalid(AI_ERROR_CODES.PARSER_INVALID, '解析器必须是函数');
    parser = value;
    invalidatePreview();
    return { configured: true };
  }

  function clearParser() {
    parser = null;
    invalidatePreview();
    return { configured: false };
  }

  function status() {
    return { configured: Boolean(parser) };
  }

  async function preview(input = {}) {
    const text = normalizeText(input?.text);
    if (!parser) throw invalid(AI_ERROR_CODES.PARSER_NOT_CONFIGURED, '尚未连接 AI 机器人解析器');

    const nowDate = normalizeNow(now());
    const timeZone = configuredTimeZone ?? normalizeTimeZone(defaultTimeZone());
    const today = normalizeToday(dateKeyInTimeZone(nowDate, timeZone), nowDate);
    const generation = parserGeneration;
    const activeParser = parser;
    const requestId = ++requestSequence;
    latestRequest = requestId;
    activePreview = null;
    const request = Object.freeze({ text, now: nowDate.toISOString(), today, timeZone, maxTasks: AI_MAX_TASKS });

    let timer;
    let result;
    try {
      result = await Promise.race([
        Promise.resolve().then(() => activeParser(request)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(invalid(AI_ERROR_CODES.PARSER_TIMEOUT, 'AI 机器人整理超时，请重试')), timeoutMs);
        }),
      ]);
    } catch (cause) {
      if (cause?.code === AI_ERROR_CODES.PARSER_TIMEOUT) throw cause;
      throw invalid(AI_ERROR_CODES.PARSER_FAILED, 'AI 机器人整理失败，请重试', { cause });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (requestId !== latestRequest || generation !== parserGeneration) {
      throw invalid(AI_ERROR_CODES.PREVIEW_STALE, '已有新的整理请求，请使用最新结果');
    }
    const normalized = normalizeResult(result, inbox);
    const id = normalizePreviewId(nextId('ai'));
    const keys = normalized.tasks.map((_, index) => `task-${index + 1}`);
    activePreview = {
      id,
      parserGeneration: generation,
      keys: Object.freeze(keys),
      clarifications: Object.freeze([...normalized.clarifications]),
    };
    return {
      id,
      parserGeneration: generation,
      createdAt: nowDate.toISOString(),
      today,
      timeZone,
      tasks: normalized.tasks.map((task, index) => ({ key: keys[index], ...task })),
      clarifications: normalized.clarifications,
    };
  }

  function commit(previewValue) {
    if (!previewValue || typeof previewValue !== 'object' || Array.isArray(previewValue)) {
      throw invalid(AI_ERROR_CODES.PREVIEW_INVALID, '预览内容无效，请重新整理');
    }
    const previewId = normalizePreviewId(previewValue.id);
    if (!activePreview || activePreview.id !== previewId || activePreview.parserGeneration !== parserGeneration) {
      throw invalid(AI_ERROR_CODES.PREVIEW_STALE, '预览已过期，请重新整理后再确认');
    }
    if (previewValue.parserGeneration !== parserGeneration) {
      throw invalid(AI_ERROR_CODES.PREVIEW_STALE, '机器人解析器已变更，请重新整理');
    }
    if (activePreview.clarifications.length > 0) {
      throw invalid(AI_ERROR_CODES.CLARIFICATION_REQUIRED, '请先补充机器人提出的澄清信息');
    }
    if (!Array.isArray(previewValue.tasks) || previewValue.tasks.length === 0) {
      throw invalid(AI_ERROR_CODES.PREVIEW_INVALID, '预览中没有可加入的任务');
    }
    if (previewValue.tasks.length > AI_MAX_TASKS) {
      throw invalid(AI_ERROR_CODES.PREVIEW_INVALID, `一次最多加入 ${AI_MAX_TASKS} 项任务`);
    }

    const allowedKeys = new Set(activePreview.keys);
    const seenKeys = new Set();
    const validated = Array.from(previewValue.tasks, (task, index) => {
      const key = taskKey(task?.key);
      if (!allowedKeys.has(key) || seenKeys.has(key)) {
        throw invalid(AI_ERROR_CODES.PREVIEW_INVALID, '任务标识无效或重复，请重新整理', { taskIndex: index });
      }
      seenKeys.add(key);
      return {
        ...normalizeDraft(task, index, inbox),
        key,
        id: `ai-${previewId}-${key}`,
      };
    });

    const existing = new Map(inbox.listTasks().map((task) => [task.id, task]));
    const pending = [];
    const results = new Array(validated.length);

    validated.forEach((task, index) => {
      const current = existing.get(task.id);
      if (current) {
        if (!sameTask(current, task)) {
          throw invalid(AI_ERROR_CODES.TASK_CONFLICT, `第 ${index + 1} 项与已加入内容不一致`, { taskIndex: index });
        }
        results[index] = current;
      } else {
        pending.push({ task, index });
      }
    });

    const attemptedIds = [];
    let writtenCount = 0;
    try {
      for (const item of pending) {
        attemptedIds.push(item.task.id);
        const task = inbox.addTask(item.task);
        if (!task || task.id !== item.task.id) throw new Error('inbox returned an unexpected task');
        writtenCount += 1;
        results[item.index] = task;
      }
    } catch (cause) {
      const remainingIds = [];
      try {
        const currentIds = new Set(inbox.listTasks().map((task) => task.id));
        for (const id of attemptedIds) {
          if (!currentIds.has(id)) continue;
          try {
            inbox.deleteTask(id);
          } catch {
            // Verify below: deleteTask may notify after mutating and still throw.
          }
        }
        const afterIds = new Set(inbox.listTasks().map((task) => task.id));
        for (const id of attemptedIds) if (afterIds.has(id)) remainingIds.push(id);
      } catch {
        remainingIds.push(...attemptedIds);
      }
      const rollbackFailed = remainingIds.length > 0;
      throw invalid(
        AI_ERROR_CODES.COMMIT_FAILED,
        rollbackFailed ? '写入失败，部分新增未能撤回，请检查日历' : '写入日历失败，已撤回本次新增任务',
        { cause, rollbackFailed, remainingIds }
      );
    }

    return {
      tasks: results,
      added: writtenCount,
      existing: results.length - writtenCount,
    };
  }

  return Object.freeze({
    setParser,
    clearParser,
    status,
    preview,
    commit,
    validateTask(input) {
      return inbox.validateTask(input);
    },
  });
}

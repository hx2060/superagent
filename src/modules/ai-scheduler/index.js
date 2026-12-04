/**
 * AI scheduler module: a persistent panel that turns fuzzy text into a
 * reviewable task preview. The actual language model belongs to the external
 * bot; this module only brokers its parser result into the canonical inbox.
 */

export {
  AI_DEFAULT_TIMEOUT_MS,
  AI_ERROR_CODES,
  AI_MAX_CLARIFICATIONS,
  AI_MAX_TASKS,
  AI_TEXT_MAX_LENGTH,
  createAiSchedulerService,
} from './store.js';

import { formatDuration, toDateKey } from '../../calendar.js';
import { AI_TEXT_MAX_LENGTH } from './store.js';

const CLOSE_EVENT = 'ai-scheduler:close';
const OPENED_EVENT = 'ai-scheduler:opened';
const OPEN_DATE_EVENT = 'ai-scheduler:open-date';

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    switch (character) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function messageForError(error) {
  switch (error?.code) {
    case 'AI_PARSER_NOT_CONFIGURED':
      return '尚未连接 AI 机器人。请先让机器人注册解析器（window.schedule.ai.setParser）。';
    case 'AI_PARSER_TIMEOUT':
      return 'AI 机器人整理超时，请稍后重试。';
    case 'AI_PARSER_FAILED':
      return 'AI 机器人暂时没有整理成功，请重试。';
    case 'AI_TASK_INVALID':
      return '提取出的任务不符合日历规则，请补充或修正日期、时间后重新整理。';
    case 'AI_CLARIFICATION_REQUIRED':
      return '请先回答机器人提出的澄清问题，再重新整理。';
    case 'AI_PREVIEW_STALE':
      return '预览已过期，请重新整理后再确认。';
    case 'AI_TASK_CONFLICT':
      return '这项内容与之前加入的任务不一致，请取消后重新整理。';
    case 'AI_COMMIT_FAILED':
      return error.rollbackFailed
        ? '写入日历失败，部分新增未能撤回，请检查日历后重试。'
        : '写入日历失败，本次新增已撤回，请重试。';
    case 'AI_INPUT_INVALID':
      return error.message;
    default:
      return '整理没有成功，请检查内容后重试。';
  }
}

function formatTaskMeta(task) {
  const parts = [];
  if (task.date) parts.push(task.date);
  if (task.start && task.duration) parts.push(`${task.start} · ${formatDuration(Number(task.duration))}`);
  else if (task.date) parts.push('全天');
  if (task.due) parts.push(`截止 ${task.due}`);
  if (!task.date && !task.due) parts.push('未排期 · 收集区');
  return parts.join(' · ');
}

/**
 * @param {{
 *   root: HTMLElement,
 *   state: Readonly<{ view: 'month'|'week'|'day', anchor: Date }>,
 *   data?: object,
 *   services: { aiScheduler: ReturnType<import('./store.js').createAiSchedulerService> }
 * }} context
 * @returns {{ update?: (context: object) => void, destroy: () => void }}
 */
export function mount(context) {
  const root = context?.root;
  const service = context?.services?.aiScheduler;
  if (!root) throw new Error('ai-scheduler: context.root is required.');
  if (!service) throw new Error('ai-scheduler: services.aiScheduler is required.');

  root.classList.add('mod-ai-scheduler-slot');

  let text = '';
  let preview = null;
  let busy = false;
  let error = '';
  let announcement = '';
  let result = null;

  function requestClose() {
    root.dispatchEvent(new CustomEvent(CLOSE_EVENT, { bubbles: true }));
  }

  function renderClarifications() {
    if (!preview?.clarifications?.length) return '';
    return `<section class="mod-ai-scheduler-clarifications" role="alert" aria-label="需要澄清的信息">
      <h3>还需要确认</h3>
      <ul>${preview.clarifications.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>
      <p>把答案补充到上方内容里，再点一次「整理为任务」。</p>
    </section>`;
  }

  function renderTask(task, index) {
    const title = escapeHtml(task.title);
    return `<article class="mod-ai-scheduler-task" data-ai-task-index="${index}">
      <header class="mod-ai-scheduler-task-head">
        <span class="mod-ai-scheduler-task-number">任务 ${index + 1}</span>
        <span class="mod-ai-scheduler-task-meta">${escapeHtml(formatTaskMeta(task))}</span>
        <button
          type="button"
          class="mod-ai-scheduler-remove"
          data-ai-remove-task="${index}"
          ${busy ? 'disabled' : ''}
          aria-label="移除任务 ${index + 1}"
        >移除</button>
      </header>
      <div class="mod-ai-scheduler-fields">
        <label class="mod-ai-scheduler-field mod-ai-scheduler-field--wide">
          <span>任务名称</span>
          <input data-ai-field="title" data-ai-index="${index}" value="${title}" maxlength="80" ${busy ? 'disabled' : ''} />
        </label>
        <label class="mod-ai-scheduler-field">
          <span>日期</span>
          <input data-ai-field="date" data-ai-index="${index}" type="date" value="${escapeHtml(task.date ?? '')}" ${busy ? 'disabled' : ''} />
        </label>
        <label class="mod-ai-scheduler-field">
          <span>开始时间</span>
          <input data-ai-field="start" data-ai-index="${index}" type="time" value="${escapeHtml(task.start ?? '')}" ${busy ? 'disabled' : ''} />
        </label>
        <label class="mod-ai-scheduler-field">
          <span>持续（分钟）</span>
          <input data-ai-field="duration" data-ai-index="${index}" type="number" min="5" max="720" step="5" value="${escapeHtml(task.duration ?? '')}" ${busy ? 'disabled' : ''} />
        </label>
        <label class="mod-ai-scheduler-field">
          <span>截止日期</span>
          <input data-ai-field="due" data-ai-index="${index}" type="date" value="${escapeHtml(task.due ?? '')}" ${busy ? 'disabled' : ''} />
        </label>
      </div>
    </article>`;
  }

  function renderPreview() {
    if (!preview) return '';
    const hasClarifications = preview.clarifications.length > 0;
    return `<section class="mod-ai-scheduler-preview" aria-label="任务预览">
      <header class="mod-ai-scheduler-preview-head">
        <div>
          <h3>确认提取结果</h3>
          <p>共 ${preview.tasks.length} 项；确认后才会写入日历。</p>
        </div>
        <button type="button" class="mod-ai-scheduler-secondary" data-ai-cancel-preview ${busy ? 'disabled' : ''}>取消预览</button>
      </header>
      ${renderClarifications()}
      <div class="mod-ai-scheduler-tasks">${preview.tasks.map(renderTask).join('')}</div>
      <footer class="mod-ai-scheduler-preview-actions">
        <span class="mod-ai-scheduler-preview-note">日期和时间按 ${escapeHtml(preview.timeZone)} 处理。</span>
        <button
          type="button"
          class="mod-ai-scheduler-primary"
          data-ai-commit
          ${busy || hasClarifications || preview.tasks.length === 0 ? 'disabled' : ''}
        >${busy ? '正在写入…' : `确认加入 ${preview.tasks.length} 项`}</button>
      </footer>
    </section>`;
  }

  function renderResult() {
    if (!result) return '';
    return `<section class="mod-ai-scheduler-result" role="status">
      <div>
        <h3>已加入日历</h3>
        <p>新增 ${result.added} 项${result.existing ? `，已有 ${result.existing} 项保持不变` : ''}。</p>
      </div>
      <button type="button" class="mod-ai-scheduler-primary" data-ai-view>查看安排</button>
    </section>`;
  }

  function render() {
    root.innerHTML = `<div class="mod-ai-scheduler-backdrop" data-ai-close></div>
      <section
        class="mod-ai-scheduler"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mod-ai-scheduler-title"
        aria-busy="${busy ? 'true' : 'false'}"
      >
        <header class="mod-ai-scheduler-head">
          <div>
            <h2 id="mod-ai-scheduler-title">AI 安排</h2>
            <p class="mod-ai-scheduler-lead">把模糊想法交给机器人，确认后再写入日历。</p>
          </div>
          <button type="button" class="mod-ai-scheduler-close" data-ai-close aria-label="关闭 AI 安排">×</button>
        </header>

        <form class="mod-ai-scheduler-form" data-ai-form>
          <label class="mod-ai-scheduler-field mod-ai-scheduler-field--wide">
            <span>想安排什么？</span>
            <textarea
              data-ai-text
              maxlength="${AI_TEXT_MAX_LENGTH}"
              autocomplete="off"
              spellcheck="false"
              placeholder="例如：下周三下午三点和设计聊聊新版首页，大概一小时；周五前把周报发出去"
              ${busy ? 'disabled' : ''}
            >${escapeHtml(text)}</textarea>
          </label>
          <div class="mod-ai-scheduler-form-actions">
            <p class="mod-ai-scheduler-hint">按当前环境时区解析；不明确的地方机器人会追问。</p>
            <button type="button" class="mod-ai-scheduler-secondary" data-ai-clear ${busy ? 'disabled' : ''}>清空</button>
            <button type="submit" class="mod-ai-scheduler-primary" ${busy || !text.trim() ? 'disabled' : ''}>
              ${busy ? '整理中…' : '整理为任务'}
            </button>
          </div>
        </form>

        <div class="mod-ai-scheduler-live" aria-live="polite">${escapeHtml(announcement)}</div>
        ${error ? `<p class="mod-ai-scheduler-error" role="alert">${escapeHtml(error)}</p>` : ''}
        ${renderPreview()}
        ${renderResult()}
      </section>`;
  }

  async function handleParse(event) {
    event?.preventDefault();
    if (busy) return;
    const value = text.trim();
    if (!value) {
      error = '请先输入要整理的内容';
      render();
      return;
    }

    busy = true;
    error = '';
    result = null;
    preview = null;
    announcement = '';
    render();
    try {
      preview = await service.preview({ text: value });
      announcement = preview.clarifications.length
        ? '机器人需要补充信息，请查看澄清问题。'
        : `已整理出 ${preview.tasks.length} 项任务，请确认。`;
    } catch (cause) {
      error = messageForError(cause);
      announcement = '整理失败。';
    } finally {
      busy = false;
      render();
    }
  }

  async function handleCommit() {
    if (busy || !preview) return;
    busy = true;
    error = '';
    announcement = '';
    render();
    try {
      result = await service.commit(preview);
      preview = null;
      text = '';
      announcement = `已加入 ${result.added} 项任务。`;
    } catch (cause) {
      error = messageForError(cause);
      announcement = '写入失败。';
    } finally {
      busy = false;
      render();
    }
  }

  function handleView() {
    const tasks = result?.tasks ?? [];
    const date = tasks.find((task) => task.date)?.date ?? tasks.find((task) => task.due)?.due ?? toDateKey(new Date());
    root.dispatchEvent(new CustomEvent(OPEN_DATE_EVENT, { bubbles: true, detail: { date } }));
  }

  function onClick(event) {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (target.closest('[data-ai-close]')) {
      requestClose();
      return;
    }
    if (target.closest('[data-ai-clear]')) {
      text = '';
      preview = null;
      result = null;
      error = '';
      announcement = '';
      render();
      root.querySelector('[data-ai-text]')?.focus();
      return;
    }
    if (target.closest('[data-ai-cancel-preview]')) {
      preview = null;
      error = '';
      announcement = '';
      render();
      root.querySelector('[data-ai-text]')?.focus();
      return;
    }
    const remove = target.closest('[data-ai-remove-task]');
    if (remove && preview) {
      preview.tasks.splice(Number(remove.dataset.aiRemoveTask), 1);
      error = '';
      render();
      return;
    }
    if (target.closest('[data-ai-commit]')) {
      handleCommit();
      return;
    }
    if (target.closest('[data-ai-view]')) handleView();
  }

  function onInput(event) {
    const target = event.target;
    if (!(target instanceof HTMLInputElement) && !(target instanceof HTMLTextAreaElement)) return;
    if (target.matches('[data-ai-text]')) {
      text = target.value;
      if (preview || result) {
        const cursor = target.selectionStart;
        preview = null;
        result = null;
        error = '';
        announcement = '';
        render();
        const next = root.querySelector('[data-ai-text]');
        next?.focus();
        if (cursor !== null) next?.setSelectionRange(cursor, cursor);
        return;
      }
      const button = root.querySelector('[data-ai-form] button[type="submit"]');
      if (button) button.disabled = busy || !text.trim();
      return;
    }
    if (target.matches('[data-ai-field]') && preview) {
      const index = Number(target.dataset.aiIndex);
      const field = target.dataset.aiField;
      if (Number.isInteger(index) && preview.tasks[index]) {
        if (field === 'duration') {
          if (target.value === '') delete preview.tasks[index].duration;
          else preview.tasks[index].duration = Number(target.value);
        } else {
          preview.tasks[index][field] = target.value;
        }
        error = '';
        const meta = root.querySelector(`[data-ai-task-index="${index}"] .mod-ai-scheduler-task-meta`);
        if (meta) meta.textContent = formatTaskMeta(preview.tasks[index]);
      }
    }
  }

  function onKeyDown(event) {
    if (root.hidden || event.key !== 'Escape') return;
    event.preventDefault();
    if (preview && !busy) {
      preview = null;
      error = '';
      announcement = '';
      render();
      root.querySelector('[data-ai-text]')?.focus();
    } else if (!busy) {
      requestClose();
    }
  }

  function onOpened() {
    root.querySelector('[data-ai-text]')?.focus();
  }

  function onSubmit(event) {
    if (event.target.matches('[data-ai-form]')) handleParse(event);
  }

  root.addEventListener('submit', onSubmit);
  root.addEventListener('click', onClick);
  root.addEventListener('input', onInput);
  document.addEventListener('keydown', onKeyDown);
  root.addEventListener(OPENED_EVENT, onOpened);
  render();

  return {
    destroy() {
      root.removeEventListener('submit', onSubmit);
      root.removeEventListener('click', onClick);
      root.removeEventListener('input', onInput);
      document.removeEventListener('keydown', onKeyDown);
      root.removeEventListener(OPENED_EVENT, onOpened);
      root.innerHTML = '';
      root.classList.remove('mod-ai-scheduler-slot');
    },
  };
}

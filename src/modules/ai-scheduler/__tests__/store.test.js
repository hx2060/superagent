import test from 'node:test';
import assert from 'node:assert/strict';

import { createInboxStore } from '../../inbox/index.js';
import {
  AI_ERROR_CODES,
  AI_MAX_TASKS,
  createAiSchedulerService,
} from '../store.js';

const NOW = new Date('2026-12-04T15:14:00+08:00');

function setup(options = {}) {
  const store = createInboxStore({ idFactory: (prefix) => `${prefix}-inbox` });
  let sequence = 0;
  const service = createAiSchedulerService({
    inbox: store,
    createId: (prefix) => `${prefix}-preview-${++sequence}`,
    now: () => NOW,
    timeZone: 'Asia/Shanghai',
    ...options,
  });
  return { store, service };
}

function task(overrides = {}) {
  return {
    title: '整理周报',
    date: '2026-12-09',
    start: '15:00',
    duration: 60,
    ...overrides,
  };
}

test('AI 桥接：未配置解析器时拒绝预览', async () => {
  const { service } = setup();
  assert.deepEqual(service.status(), { configured: false });
  await assert.rejects(
    service.preview({ text: '下周整理周报' }),
    (error) => error.code === AI_ERROR_CODES.PARSER_NOT_CONFIGURED
  );
  assert.throws(() => service.setParser(null), (error) => error.code === AI_ERROR_CODES.PARSER_INVALID);
});

test('AI 桥接：预览使用宿主时钟与时区，规范化任务且不保存原文', async () => {
  const { service, store } = setup();
  let received;
  service.setParser(async (request) => {
    received = request;
    return { tasks: [task({ title: '  整理周报  ' })] };
  });

  const preview = await service.preview({
    text: '  下周三下午三点整理周报一小时  ',
    now: '2020-01-01T00:00:00Z',
    today: '2020-01-01',
    timeZone: 'UTC',
  });
  assert.deepEqual(received, {
    text: '下周三下午三点整理周报一小时',
    now: NOW.toISOString(),
    today: '2026-12-04',
    timeZone: 'Asia/Shanghai',
    maxTasks: AI_MAX_TASKS,
  });
  assert.equal(preview.tasks[0].title, '整理周报');
  assert.equal(preview.tasks[0].icon, '📝');
  assert.equal(preview.text, undefined);
  assert.equal(store.listTasks().length, 0);
});

test('AI 桥接：空内容、非法时区和无效时钟被拒绝', async () => {
  const { service } = setup();
  service.setParser(() => ({ tasks: [task()] }));
  await assert.rejects(service.preview({ text: '   ' }), (error) => error.code === AI_ERROR_CODES.INPUT_INVALID);
  await assert.rejects(service.preview({ text: 123 }), (error) => error.code === AI_ERROR_CODES.INPUT_INVALID);

  assert.throws(
    () => setup({ timeZone: 'Not/AZone' }),
    (error) => error.code === AI_ERROR_CODES.INPUT_INVALID
  );
  const broken = setup({ now: () => new Date('invalid') }).service;
  broken.setParser(() => ({ tasks: [task()] }));
  await assert.rejects(broken.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.INPUT_INVALID);
});

test('AI 桥接：解析器失败与超时使用稳定错误码', async () => {
  const { service } = setup({ timeoutMs: 5 });
  service.setParser(() => {
    throw new Error('provider failed');
  });
  await assert.rejects(
    service.preview({ text: '安排' }),
    (error) => error.code === AI_ERROR_CODES.PARSER_FAILED
  );

  service.setParser(() => new Promise(() => {}));
  await assert.rejects(
    service.preview({ text: '安排' }),
    (error) => error.code === AI_ERROR_CODES.PARSER_TIMEOUT
  );
});

test('AI 桥接：拒绝非法结果、超量任务与未通过日历校验的任务', async () => {
  const { service } = setup();
  service.setParser(() => null);
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.RESULT_INVALID);

  service.setParser(() => ({ tasks: Array.from({ length: AI_MAX_TASKS + 1 }, () => task()) }));
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.RESULT_INVALID);

  service.setParser(() => ({ tasks: [task({ date: '2026-02-30' })] }));
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.TASK_INVALID);

  service.setParser(() => ({ tasks: [task({ start: '06:00' })] }));
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.TASK_INVALID);

  service.setParser(() => ({ tasks: [task({ due: '2026-12-08' })] }));
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.TASK_INVALID);
});

test('AI 桥接：解析结果必须符合发布类型，不做隐式字符串转换', async () => {
  const { service } = setup();
  service.setParser(() => ({ tasks: [{ ...task(), title: 123 }] }));
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.TASK_INVALID);

  service.setParser(() => ({ tasks: [{ ...task(), duration: '60' }] }));
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.TASK_INVALID);

  service.setParser(() => ({ tasks: [task()], clarifications: [{}] }));
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.RESULT_INVALID);

  service.setParser(() => ({ tasks: new Array(1) }));
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.RESULT_INVALID);

  service.setParser(() => ({ tasks: [task()], clarifications: new Array(1) }));
  await assert.rejects(service.preview({ text: '安排' }), (error) => error.code === AI_ERROR_CODES.RESULT_INVALID);
});

test('AI 桥接：只有澄清问题时允许预览，且不能通过篡改预览绕过', async () => {
  const { service, store } = setup();
  service.setParser(() => ({ tasks: [], clarifications: ['是下周三还是周四？'] }));
  const preview = await service.preview({ text: '下周整理周报' });
  assert.deepEqual(preview.tasks, []);
  assert.deepEqual(preview.clarifications, ['是下周三还是周四？']);
  assert.throws(() => service.commit(preview), (error) => error.code === AI_ERROR_CODES.CLARIFICATION_REQUIRED);
  assert.throws(
    () => service.commit({ ...preview, clarifications: [] }),
    (error) => error.code === AI_ERROR_CODES.CLARIFICATION_REQUIRED
  );
  assert.equal(store.listTasks().length, 0);
});

test('AI 桥接：提交写入 canonical inbox，重复提交幂等', async () => {
  const { service, store } = setup();
  service.setParser(() => ({ tasks: [task(), task({ title: '回复邮件', date: undefined, start: undefined, duration: undefined })] }));
  const preview = await service.preview({ text: '安排' });

  const first = service.commit(preview);
  assert.equal(first.added, 2);
  assert.equal(first.existing, 0);
  assert.equal(store.listTasks().length, 2);
  assert.ok(first.tasks.every((item) => item.id.startsWith('ai-ai-preview-1-task-')));
  assert.equal(store.listCalendarEvents('2026-12-09').length, 1);

  const second = service.commit(preview);
  assert.equal(second.added, 0);
  assert.equal(second.existing, 2);
  assert.equal(store.listTasks().length, 2);
});

test('AI 桥接：移除中间任务后稳定 key 不改变其他任务 id', async () => {
  const { service, store } = setup();
  service.setParser(() => ({
    tasks: [task({ title: '第一项' }), task({ title: '第二项' }), task({ title: '第三项' })],
  }));
  const preview = await service.preview({ text: '安排' });
  preview.tasks.splice(1, 1);

  const result = service.commit(preview);
  assert.deepEqual(store.listTasks().map((item) => item.title), ['第一项', '第三项']);
  assert.ok(result.tasks[0].id.endsWith('-task-1'));
  assert.ok(result.tasks[1].id.endsWith('-task-3'));
});

test('AI 桥接：编辑后重复提交产生冲突而不覆盖原任务', async () => {
  const { service, store } = setup();
  service.setParser(() => ({ tasks: [task()] }));
  const preview = await service.preview({ text: '安排' });
  service.commit(preview);
  preview.tasks[0].title = '另一个任务';

  assert.throws(() => service.commit(preview), (error) => error.code === AI_ERROR_CODES.TASK_CONFLICT);
  assert.equal(store.listTasks()[0].title, '整理周报');
});

test('AI 桥接：提交前校验全部任务，任一非法都不会部分写入', async () => {
  const { service, store } = setup();
  service.setParser(() => ({ tasks: [task(), task({ title: '第二项' })] }));
  const preview = await service.preview({ text: '安排' });
  preview.tasks[1].date = '2026-02-30';

  assert.throws(() => service.commit(preview), (error) => error.code === AI_ERROR_CODES.TASK_INVALID);
  assert.equal(store.listTasks().length, 0);
});

test('AI 桥接：批量写入失败会撤回本次新增', async () => {
  const store = createInboxStore({ idFactory: (prefix) => `${prefix}-inbox` });
  const inbox = {
    validateTask: (input) => store.validateTask(input),
    listTasks: () => store.listTasks(),
    addTask(input) {
      if (input.title === '触发失败') throw new Error('write failed');
      return store.addTask(input);
    },
    deleteTask: (id) => store.deleteTask(id),
  };
  const service = createAiSchedulerService({
    inbox,
    createId: () => 'ai-preview-rollback',
    now: () => NOW,
    timeZone: 'Asia/Shanghai',
  });
  service.setParser(() => ({ tasks: [task(), task({ title: '触发失败' })] }));
  const preview = await service.preview({ text: '安排' });

  assert.throws(
    () => service.commit(preview),
    (error) => error.code === AI_ERROR_CODES.COMMIT_FAILED && error.rollbackFailed === false
  );
  assert.equal(store.listTasks().length, 0);
});

test('AI 桥接：订阅者写入后抛错时仍能清理已突变的任务', async () => {
  const { service, store } = setup();
  store.subscribe(() => {
    throw new Error('subscriber failed');
  });
  service.setParser(() => ({ tasks: [task()] }));
  const preview = await service.preview({ text: '安排' });

  assert.throws(
    () => service.commit(preview),
    (error) => error.code === AI_ERROR_CODES.COMMIT_FAILED && error.rollbackFailed === false
  );
  assert.equal(store.listTasks().length, 0);
});

test('AI 桥接：回滚失败会明确报告部分写入风险', async () => {
  const store = createInboxStore({ idFactory: (prefix) => `${prefix}-inbox` });
  const inbox = {
    validateTask: (input) => store.validateTask(input),
    listTasks: () => store.listTasks(),
    addTask(input) {
      store.addTask(input);
      throw new Error('write failed after mutation');
    },
    deleteTask() {
      throw new Error('delete failed');
    },
  };
  const service = createAiSchedulerService({
    inbox,
    createId: () => 'ai-preview-rollback-failed',
    now: () => NOW,
    timeZone: 'Asia/Shanghai',
  });
  service.setParser(() => ({ tasks: [task()] }));
  const preview = await service.preview({ text: '安排' });

  assert.throws(
    () => service.commit(preview),
    (error) =>
      error.code === AI_ERROR_CODES.COMMIT_FAILED &&
      error.rollbackFailed === true &&
      error.remainingIds.length === 1
  );
  assert.equal(store.listTasks().length, 1);
});

test('AI 桥接：新预览使旧预览失效，伪造 id 被拒绝', async () => {
  const { service } = setup();
  let sequence = 0;
  service.setParser(() => ({ tasks: [task({ title: `任务 ${++sequence}` })] }));
  const older = await service.preview({ text: '第一次' });
  const newer = await service.preview({ text: '第二次' });

  assert.throws(() => service.commit(older), (error) => error.code === AI_ERROR_CODES.PREVIEW_STALE);
  assert.throws(() => service.commit({ ...newer, id: 'forged' }), (error) => error.code === AI_ERROR_CODES.PREVIEW_STALE);
});

test('AI 桥接：重复或伪造任务 key 被拒绝', async () => {
  const { service, store } = setup();
  service.setParser(() => ({ tasks: [task(), task({ title: '第二项' })] }));
  const preview = await service.preview({ text: '安排' });
  preview.tasks[1].key = preview.tasks[0].key;
  assert.throws(() => service.commit(preview), (error) => error.code === AI_ERROR_CODES.PREVIEW_INVALID);

  preview.tasks[1].key = 'task-999';
  assert.throws(() => service.commit(preview), (error) => error.code === AI_ERROR_CODES.PREVIEW_INVALID);
  assert.throws(
    () => service.commit({ ...preview, tasks: new Array(1) }),
    (error) => error.code === AI_ERROR_CODES.PREVIEW_INVALID
  );
  assert.equal(store.listTasks().length, 0);
});

test('AI 桥接：并发整理只接受最新请求结果', async () => {
  const { service } = setup();
  const resolvers = [];
  service.setParser(() => new Promise((resolve) => resolvers.push(resolve)));
  const first = service.preview({ text: '第一次' });
  const second = service.preview({ text: '第二次' });
  await Promise.resolve();
  resolvers[1]({ tasks: [task({ title: '新结果' })] });
  await second;
  resolvers[0]({ tasks: [task({ title: '旧结果' })] });
  await assert.rejects(first, (error) => error.code === AI_ERROR_CODES.PREVIEW_STALE);
});

test('AI 桥接：解析器变更使旧预览失效，并忽略未完成的旧解析', async () => {
  const { service } = setup();
  let resolveOld;
  const oldResult = new Promise((resolve) => {
    resolveOld = resolve;
  });
  service.setParser(() => oldResult);
  const pending = service.preview({ text: '安排' });
  await Promise.resolve();
  service.setParser(() => ({ tasks: [task()] }));
  resolveOld({ tasks: [task({ title: '旧结果' })] });
  await assert.rejects(pending, (error) => error.code === AI_ERROR_CODES.PREVIEW_STALE);

  const preview = await service.preview({ text: '安排' });
  service.clearParser();
  assert.throws(() => service.commit(preview), (error) => error.code === AI_ERROR_CODES.PREVIEW_STALE);
});

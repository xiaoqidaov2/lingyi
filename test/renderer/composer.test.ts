import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { Composer, type ComposerProps } from '../../src/renderer/components/Composer.js';

/**
 * 输入区模式切换（设计规范 §3.2）：探索/录制/复跑/工作四种模式都已接线；
 * 运行中 locked 或录制中时全部禁用。
 */

function props(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    mode: 'explore',
    onModeChange: () => undefined,
    locked: false,
    running: false,
    recording: false,
    unbound: false,
    draft: '打一局杀戮尖塔 2',
    onDraft: () => undefined,
    onSubmit: () => undefined,
    onStop: () => undefined,
    rerunSelected: false,
    workReady: true,
    blockedHint: undefined,
    picker: undefined,
    budget: undefined,
    ...overrides,
  };
}

function modeButton(html: string, label: string): string {
  const match = html.match(new RegExp(`<button[^>]*>${label}</button>`));
  assert.ok(match, `找不到模式按钮 ${label}`);
  return match[0];
}

test('四种模式都可点，且不再标注未接线', () => {
  const html = renderToStaticMarkup(Composer(props()));

  const explore = modeButton(html, '探索');
  assert.doesNotMatch(explore, /disabled=""/);
  assert.match(explore, /模型决策，产出 Trace 与 Candidate/);

  const record = modeButton(html, '录制');
  assert.doesNotMatch(record, /disabled=""/);
  assert.match(record, /你操作，系统记录结构化动作/);

  const rerun = modeButton(html, '复跑');
  assert.doesNotMatch(rerun, /disabled=""/);
  assert.match(rerun, /按已发布 Workflow 执行/);

  const work = modeButton(html, '工作');
  assert.doesNotMatch(work, /disabled=""/);
  assert.match(work, /在本地工作区连续多轮完成任务/);

  assert.doesNotMatch(html, /未接线/);
  assert.doesNotMatch(html, /data-unwired/);
});

test('运行中锁定时四种模式全部禁用', () => {
  const html = renderToStaticMarkup(Composer(props({ locked: true, running: true })));

  for (const label of ['探索', '录制', '复跑', '工作']) {
    assert.match(modeButton(html, label), /disabled=""/);
  }
});

test('录制中锁定模式与发送，避免同时开第二个目标', () => {
  const html = renderToStaticMarkup(Composer(props({ recording: true, mode: 'record' })));

  for (const label of ['探索', '录制', '复跑', '工作']) {
    assert.match(modeButton(html, label), /disabled=""/);
  }
  assert.match(html, /录制中/);
  assert.match(html, /disabled=""/);
});

test('复跑未选 Workflow 时禁用提交并给中文说明；选中后可提交空草稿', () => {
  const blocked = renderToStaticMarkup(
    Composer(
      props({
        mode: 'rerun',
        draft: '',
        rerunSelected: false,
        blockedHint: '先选择一个已发布的 Workflow',
      }),
    ),
  );
  assert.match(blocked, /disabled=""/);
  assert.match(blocked, /先选择一个已发布的 Workflow/);

  const ready = renderToStaticMarkup(
    Composer(props({ mode: 'rerun', draft: '', rerunSelected: true })),
  );
  const submit = ready.match(/<button[^>]*data-variant="primary"[^>]*>([^<]*)<\/button>/);
  assert.ok(submit, '找不到发送按钮');
  assert.doesNotMatch(submit[0], /disabled=""/);
  assert.equal(submit[1], '开始复跑');
});

test('录制模式发送按钮文案是开始录制', () => {
  const html = renderToStaticMarkup(Composer(props({ mode: 'record' })));
  assert.match(html, /开始录制/);
});

test('工作模式：未校验工作区时禁用提交，就绪后按「开始工作」提交', () => {
  const blocked = renderToStaticMarkup(
    Composer(props({ mode: 'work', draft: '修好失败的测试', workReady: false })),
  );
  assert.match(blocked, /描述这一轮要在工作区完成什么/);
  assert.match(blocked, /开始工作/);
  assert.match(blocked, /<button[^>]*data-variant="primary"[^>]*disabled=""/);
  assert.match(blocked, /工作模式不绑定游戏窗口/);

  const ready = renderToStaticMarkup(
    Composer(props({ mode: 'work', draft: '修好失败的测试', workReady: true })),
  );
  const submit = ready.match(/<button[^>]*data-variant="primary"[^>]*>([^<]*)<\/button>/);
  assert.ok(submit, '找不到发送按钮');
  assert.doesNotMatch(submit[0], /disabled=""/);
  assert.equal(submit[1], '开始工作');
});

test('发送按钮是表单提交按钮：点击和 Enter 走同一条提交路径', () => {
  const html = renderToStaticMarkup(Composer(props()));
  const submit = html.match(/<button[^>]*data-variant="primary"[^>]*>/);
  assert.ok(submit, '找不到发送按钮');
  assert.match(submit[0], /type="submit"/);
});

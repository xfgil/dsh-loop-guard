#!/usr/bin/env node
/**
 * dsh-loop-guard / selftest.mjs
 *
 * 只测纯函数（detect.js）与一两个接线面。理由同其他插件：**不依赖真实宿主**
 * 才能随时跑。真挂没挂上要靠实测，测试只负责把判据钉死。
 *
 * 跑：node test/selftest.mjs
 */

import {
  DEFAULTS,
  createLedger,
  fingerprintOf,
  isReadOnly,
  isReviewTool,
  narrateLine,
  stableStringify,
  stopMessage,
  warnMessage,
  targetOf,
} from '../lib/detect.js';

let pass = 0;
let fail = 0;

function ok(value, label) {
  if (value) {
    pass += 1;
  } else {
    fail += 1;
    console.error(`✗ ${label}`);
  }
}

function eq(actual, expected, label) {
  if (actual === expected) {
    pass += 1;
  } else {
    fail += 1;
    console.error(`✗ ${label}\n    期望 ${JSON.stringify(expected)} / 实际 ${JSON.stringify(actual)}`);
  }
}

// ── stableStringify：键序不影响结果 ──────────────────────────────────────
{
  eq(
    stableStringify({ b: 1, a: 2 }),
    stableStringify({ a: 2, b: 1 }),
    'stableStringify：键序不同但内容相同，结果一致',
  );
  eq(stableStringify([1, { z: 1, y: 2 }]), '[1,{"y":2,"z":1}]', 'stableStringify：数组与嵌套对象');
}

// ── parseArgs：字符串与对象都要能吃 ──────────────────────────────────────
{
  eq(fingerprintOf('a', '{"x":1}'), fingerprintOf('a', { x: 1 }), 'fingerprintOf：字符串参数与对象参数同指纹');
  ok(fingerprintOf('a', { x: 1 }) !== fingerprintOf('b', { x: 1 }), 'fingerprintOf：换工具就换指纹');
  ok(fingerprintOf('a', 'not json') !== fingerprintOf('a', 'not json 2'), 'fingerprintOf：非 JSON 字符串按命令处理');
}

// ── targetOf：这才是抓改写循环的关键 ────────────────────────────────────
{
  eq(targetOf('write', { file_path: 'D:/a/b.py' }), 'file:D:/a/b.py', 'targetOf：认 file_path');
  eq(targetOf('write', { filePath: 'D:/a/b.py' }), 'file:D:/a/b.py', 'targetOf：也认 filePath');
  eq(
    targetOf('write', { file_path: 'D:/a/b.py', content: '完全不同的内容 v2' }),
    'file:D:/a/b.py',
    'targetOf：内容变了但目标没变 —— 正是 turn 33 的形状',
  );
  ok(
    targetOf('pwsh', { command: 'python a.py --timeout 5' })
      === targetOf('pwsh', { command: 'python   a.py   --timeout 9' }),
    'targetOf：同一条命令改个参数数字，仍算同一个目标（判宽一点）',
  );
  eq(targetOf('ping', {}), 'tool:ping', 'targetOf：没有路径也没有命令就退回工具名');
}

// ── createLedger：三个判据 ──────────────────────────────────────────────
{
  // 1) 同一个目标反复动（turn 33 的形态：每次内容都不一样）
  //
  // 注意断言**第一次**叫停的时机，不是「循环结束时还有没有返回值」——
  // 叫停之后按设计会锁住同一个目标（`relocked`），最后一次必然是锁定。
  const l = createLedger({ maxSameTarget: 3, targetWarnAt: 0, maxSameCall: 99, maxFailures: 99, maxCallsPerTurn: 999 });
  const v1 = [];
  for (let i = 0; i < 5; i += 1) {
    v1.push(l.noteCall('write', { file_path: 'D:/x.py', content: `第 ${i} 版` }));
  }
  ok(v1[3] !== null && v1[3].kind === 'same-target', 'ledger：内容每次不同，仍按「同一个目标」叫停');
  ok(v1[4] !== null && v1[4].kind === 'relocked', 'ledger：叫停之后同一个目标继续被拒，别当一次性通知');

  // 2) 一模一样的调用
  const l2 = createLedger({ maxSameCall: 2, maxSameTarget: 999, maxFailures: 99, maxCallsPerTurn: 999 });
  const v2 = [];
  for (let i = 0; i < 4; i += 1) v2.push(l2.noteCall('read', { file_path: 'D:/same.txt' }));
  ok(v2[2] !== null, 'ledger：完全相同的调用会被叫停');

  // 3) 连续失败
  const l3 = createLedger({ maxSameCall: 999, maxSameTarget: 999, maxFailures: 3, maxCallsPerTurn: 999 });
  l3.noteResult(false);
  l3.noteResult(false);
  ok(l3.noteCall('a', { file_path: 'D:/f1' }) === null, 'ledger：失败两次还不叫停');
  l3.noteResult(false);
  const v3 = l3.noteCall('b', { file_path: 'D:/f2' });
  ok(v3 !== null && v3.kind === 'failures', 'ledger：连续失败够数就叫停（换个工具也拦）');

  // 4) 成功了就清零 —— 偶尔失败不该攒成老账
  const l4 = createLedger({ maxSameCall: 999, maxSameTarget: 999, maxFailures: 3, maxCallsPerTurn: 999 });
  l4.noteResult(false);
  l4.noteResult(false);
  l4.noteResult(true);
  l4.noteResult(false);
  eq(l4.get().consecutiveFailures, 1, 'ledger：一次成功就把连续失败清零');

  // 5) 单轮总量硬顶（turn 21 是 59 次）
  const l5 = createLedger({ maxSameCall: 999, maxSameTarget: 999, maxFailures: 999, maxCallsPerTurn: 3 });
  const v5 = [];
  for (let i = 0; i < 6; i += 1) v5.push(l5.noteCall(`t${i}`, { file_path: `D:/f${i}` }));
  ok(v5[3] !== null && v5[3].kind === 'budget', 'ledger：单轮工具调用超量也叫停');

  // 5b) `maxCallsPerTurn: 0` = 不设上限（2026-11-27）。
  //
  // 这条测试必须能变红：把 judge() 里那一截 `cap > 0 &&` 删掉，配 0 会变成
  // 「第二次调用就拦」—— 下面 v5b 立刻出现 kind === 'budget'。
  {
    const l5b = createLedger({ maxSameCall: 999, maxSameTarget: 999, maxFailures: 999, maxCallsPerTurn: 0 });
    const v5b = [];
    for (let i = 0; i < 50; i += 1) v5b.push(l5b.noteCall(`t${i}`, { file_path: `D:/g${i}` }));
    ok(v5b.every((v) => v === null), 'ledger：maxCallsPerTurn=0 时不按次数叫停');
  }

  // 6) 叫停之后：**同一个目标**继续拒（换写法也拒），换目标才放行。
  //    2026-11-08 改。原来是「整轮静音」，结果模型看到「停一下」就换个写法
  //    再试，插件不再响应 —— 那份拒绝被降级成了一次性通知。
  {
    const l6 = createLedger({ maxSameTarget: 2, targetWarnAt: 0, muteAfterTrip: true });
    l6.noteCall('write', { file_path: 'D:/x' });
    l6.noteCall('write', { file_path: 'D:/x' });
    const first = l6.noteCall('write', { file_path: 'D:/x' });
    ok(first !== null && first.kind === 'same-target', 'ledger：动满就叫停');
    const again = l6.noteCall('write', { file_path: 'D:/x' });
    ok(again !== null && again.kind === 'relocked', 'ledger：叫停后同一个目标继续被拒（换写法也不行）');
    eq(l6.noteCall('write', { file_path: 'D:/y' }), null, 'ledger：换成别的目标就放行（这才是「换个脑子」）');
  }

  // 6a) 审查动作永远放行，且跑完能解锁（2026-11-09 加）。
  //     白开水原话：截停之后该起子代理判断「我这么做有没有问题、会引发
  //     什么后果」，然后自己决定继续还是换路 —— 不是强制换路。
  {
    const l6a = createLedger({ maxSameTarget: 2, targetWarnAt: 0, maxSameCall: 99, muteAfterTrip: true });
    l6a.noteCall('write', { file_path: 'D:/z' });
    l6a.noteCall('write', { file_path: 'D:/z' });
    const trip = l6a.noteCall('write', { file_path: 'D:/z' });
    ok(trip !== null && trip.kind === 'same-target', 'ledger：先撞满（为解锁测试做准备）');
    const stillLocked = l6a.noteCall('write', { file_path: 'D:/z' });
    ok(stillLocked !== null && stillLocked.kind === 'relocked', 'ledger：锁着的时候同一个目标还是拒');
    // 锁着的时候，审查动作不该被拒
    eq(l6a.noteCall('ask_advisor', { question: '我这么做有没有问题' }), null, 'ledger：被锁之后 ask_advisor 依然能调');
    eq(l6a.noteCall('spawn_teammate', { name: 'x' }), null, 'ledger：被锁之后派子代理依然能调');
    // 解锁：清掉锁，目标计数归零
    ok(l6a.clearTrip() === true, 'ledger：clearTrip 能解掉锁');
    eq(l6a.get().tripped, null, 'ledger：解锁后 tripped 为空');
    eq(l6a.noteCall('write', { file_path: 'D:/z' }), null, 'ledger：解锁后原来的目标能重新动（完整新配额）');
  }

  // 6a2) 没被锁的时候 clearTrip 返回 false，不要凭空造出「解锁」事件
  {
    const l6a2 = createLedger({ maxSameTarget: 4, targetWarnAt: 0 });
    ok(l6a2.clearTrip() === false, 'ledger：本来就没锁，clearTrip 返回 false');
  }

  // 6a3) isReviewTool：判据本身
  {
    ok(isReviewTool('ask_advisor') === true, 'isReviewTool：认得 ask_advisor');
    ok(isReviewTool('spawn_teammate') === true, 'isReviewTool：认得 spawn_teammate');
    ok(isReviewTool('write') === false, 'isReviewTool：write 不是审查动作');
    ok(isReviewTool(undefined) === false, 'isReviewTool：undefined 不乱认');
  }

  // 6a4) 反复问顾问不该被 same-call 判据拦（2026-11-09 加）。
  //      这是 isReviewTool 真正的作用点。注意必须用**完全相同的参数**：
  //      第一版这里每句 question 都不一样，指纹不同自然不撞 maxSameCall，
  //      破坏免疫后测试照样全绿 —— 假通过。改成同一句才测得到。
  {
    const l6a4 = createLedger({ maxSameCall: 2, maxSameTarget: 4, targetWarnAt: 0 });
    const same = { question: '我这么做有没有问题' };
    eq(l6a4.noteCall('ask_advisor', same), null, '审查：第一次问顾问放行');
    eq(l6a4.noteCall('ask_advisor', same), null, '审查：第二次原样再问也放行');
    eq(l6a4.noteCall('ask_advisor', same), null, '审查：第三次原样再问仍放行（不撞 maxSameCall）');
    eq(l6a4.noteCall('ask_advisor', same), null, '审查：第四次原样再问仍放行');
    ok(l6a4.get().tripped === null, '审查：连问四次也没触发叫停');
    // 对照组：同样的调用次数换成 write，第三次就该撞
    const l6a4c = createLedger({ maxSameCall: 2, maxSameTarget: 4, targetWarnAt: 0 });
    l6a4c.noteCall('write', { file_path: 'D:/w' });
    l6a4c.noteCall('write', { file_path: 'D:/w' });
    const third = l6a4c.noteCall('write', { file_path: 'D:/w' });
    ok(third !== null && third.kind === 'same-call', '对照：write 同参数第三次就撞（证明 maxSameCall 本身是活的）');
  }

  // 6b) 轻提醒：到 targetWarnAt 只提示、不锁，而且只说一次
  {
    const l6b = createLedger({ maxSameTarget: 4, targetWarnAt: 3, maxSameCall: 99, muteAfterTrip: true });
    l6b.noteCall('write', { file_path: 'D:/w' });
    l6b.noteCall('write', { file_path: 'D:/w' });
    const w = l6b.noteCall('write', { file_path: 'D:/w' });
    ok(w !== null && w.kind === 'warn', 'ledger：到 targetWarnAt 给轻提醒');
    eq(l6b.get().tripped, null, 'ledger：轻提醒不锁定（没记进 tripped）');
    eq(l6b.noteCall('write', { file_path: 'D:/w' }), null, 'ledger：轻提醒只说一次，第 4 次才锁');
    const locked = l6b.noteCall('write', { file_path: 'D:/w' });
    ok(locked !== null && locked.kind === 'same-target', 'ledger：第 5 次（超 maxSameTarget=4）真锁');
  }

  // 7) reset 之后重新记账
  const l7 = createLedger({ maxSameTarget: 2, targetWarnAt: 0 });
  l7.noteCall('write', { file_path: 'D:/x' });
  l7.reset();
  eq(l7.noteCall('write', { file_path: 'D:/x' }), null, 'ledger：换了轮次账本清空（不记仇）');

  // 8) 关掉就什么都不做
  const l8 = createLedger({ enabled: false, maxSameTarget: 1 });
  eq(l8.noteCall('write', { file_path: 'D:/x' }), null, 'ledger：enabled=false 时不叫停');
}

// ── 撞墙提醒：必须说清「不拦你」，还得给一条别的出路 ─────────────────────
//
// 2026-11-27 改：硬限制改软限制。白开水原话「硬限制改软限制吧，只提醒不锁」。
// 所以这里从「预告下一次会被拒」改成「明确说不会拦」——断言跟着反转，
// 而且反转得有意义：文本里再出现「会被拒绝」「被锁住」就是退回去了。
{
  const text = stopMessage({ kind: 'same-target', detail: 'file:D:/x.py 被动了 12 次', tool: 'write' });
  ok(text.includes('12'), 'stopMessage：把实际次数说出来');
  ok(text.includes('办不成就说办不成'), 'stopMessage：给出「放弃」这条出路');
  ok(text.includes('ask_advisor'), 'stopMessage：把 ask_advisor 点名说出来（不是「自己再想想」）');
  ok(text.includes('判断权在你'), 'stopMessage：把判断权还给它（不是强制换路）');
  ok(text.includes('会不会把别的东西弄坏'), 'stopMessage：让它先想后果');
  // 核心断言：不能再说拒绝/锁定。
  ok(!text.includes('会被拒绝'), 'stopMessage：不再预告「下一次调用会被拒绝」（改软了）');
  ok(!text.includes('被锁'), 'stopMessage：不再说目标被锁住');
}

// ── 撞满之后仍然撞：话一样是提醒，不是拒绝 ───────────────────────────────
{
  const text = stopMessage({ kind: 'relocked', detail: 'file:D:/x 被动了 6 次（还在原地）', tool: 'write' });
  ok(!text.includes('会被拒绝') && !text.includes('被锁'), 'stopMessage(relocked)：仍然是提醒，不是政策拒绝');
  ok(text.includes('还在原地'), 'stopMessage(relocked)：保留「还在原地」这个信息');
}

// ── warnMessage：轻提醒，只是提一句 ───────────────────────────────────────
{
  const text = warnMessage({ kind: 'warn', detail: 'file:D:/x 已经动了 3 次', tool: 'write' });
  ok(text.includes('3'), 'warnMessage：把次数说出来');
  ok(!text.includes('锁'), 'warnMessage：不再预告会被锁');
  ok(!text.includes('ask_advisor'), 'warnMessage：还不到喊顾问的程度，别拿重炮打蚊子');
}

// ── narrateLine：长任务播报 ─────────────────────────────────────────────
{
  const T = Date.parse('2026-10-27T16:00:00+08:00');
  const cfg = { narrateAfterMs: 180_000, narrateEveryMs: 240_000 };

  // 还没到点
  eq(narrateLine({ startedAt: T, lastNarratedAt: null, alreadySpoke: false }, T + 60_000, cfg), null,
    'narrate：跑了 1 分钟不催');

  // 到点了
  const line = narrateLine({ startedAt: T, lastNarratedAt: null, alreadySpoke: false }, T + 200_000, cfg);
  ok(typeof line === 'string' && line.includes('3 分钟'), 'narrate：跑够 3 分钟就提醒一句');
  ok(line.includes('还没跟用户说过一句'), 'narrate：说的是「没出声」，不是「太慢」');

  // 已经说话就不催 —— 她自己在同步，插件不该多嘴
  eq(narrateLine({ startedAt: T, lastNarratedAt: null, alreadySpoke: true }, T + 400_000, cfg), null,
    'narrate：已经说过话就不再催');

  // 播报过要隔一阵
  eq(narrateLine({ startedAt: T, lastNarratedAt: T + 200_000, alreadySpoke: false }, T + 300_000, cfg), null,
    'narrate：距上次播报不足间隔就不再出声');
  ok(
    typeof narrateLine({ startedAt: T, lastNarratedAt: T + 200_000, alreadySpoke: false }, T + 500_000, cfg) === 'string',
    'narrate：隔够了就再提醒一次',
  );

  // 关掉就不播
  eq(narrateLine({ startedAt: T, lastNarratedAt: null, alreadySpoke: false }, T + 999_000, { ...cfg, narrateAfterMs: 0 }), null,
    'narrate：after=0 表示不播报');

  // 时间戳坏了不能炸
  eq(narrateLine({ startedAt: undefined, lastNarratedAt: null, alreadySpoke: false }, T, cfg), null,
    'narrate：没有起始时间时安静返回 null');
}

// ── 只读工具不计入 target（2026-10-27 误报的回归） ───────────────────────
{
  ok(isReadOnly('read') === true, 'isReadOnly：read 是只读');
  ok(isReadOnly('ops_inspect_local_file') === true, 'isReadOnly：ops_inspect_local_file 是只读');
  ok(isReadOnly('web_fetch') === true, 'isReadOnly：web_fetch 是只读');
  ok(isReadOnly('write') === false, 'isReadOnly：write 不是只读');
  ok(isReadOnly('ops_bash') === false, 'isReadOnly：ops_bash 有副作用（可能是 rm）');

  // 关键回归：同一个文件读 10 次不该被叫停。这是 2026-10-27 真实踩到的那次误报
  // —— 我在排查问题时读同一个文件读了 7 次（每次看不同段落），被自己的插件拦了。
  const l = createLedger({ maxSameTarget: 3, maxSameCall: 99, maxFailures: 99, maxCallsPerTurn: 999 });
  const verdicts = [];
  for (let i = 0; i < 10; i += 1) {
    verdicts.push(l.noteCall('read', { file_path: 'D:/x.js', offset: i * 20 }));
  }
  eq(verdicts.filter((v) => v !== null).length, 0, 'ledger：同一个文件反复读（不同 offset）不该被叫停');

  // 但改成写，就该拦 —— 别把这条例外开得太大。
  const l2 = createLedger({ maxSameTarget: 3, maxSameCall: 99, maxFailures: 99, maxCallsPerTurn: 999 });
  const w = [];
  for (let i = 0; i < 6; i += 1) w.push(l2.noteCall('write', { file_path: 'D:/x.js', content: `v${i}` }));
  ok(w[3] !== null && w[3].kind === 'same-target', 'ledger：同一个文件反复写仍然要叫停');
}

// ── 复现 turn 33 的真实序列 ─────────────────────────────────────────────
{
  // 原始序列（简化）：write 同一个文件、跑同一条命令，反复十几遍，每次都失败。
  const l = createLedger({ ...DEFAULTS });
  const hits = [];
  for (let i = 0; i < 14; i += 1) {
    const w = l.noteCall('write', { file_path: 'D:/Documents/deepseek-harness/default-workspace/_ssh_upload.py', content: `v${i}` });
    if (w !== null) hits.push({ step: i * 2, kind: w.kind });
    const p = l.noteCall('pwsh', { command: `python _ssh_upload.py --try ${i}` });
    if (p !== null) hits.push({ step: i * 2 + 1, kind: p.kind });
    l.noteResult(false);
  }
  ok(hits.length > 0, 'turn33 复现：这种循环一定会被叫停');
  ok(hits[0].step <= 12, `turn33 复现：在第 ${hits[0].step} 次调用内就叫停（不是跑到第 59 次才喊）`);
}


// 2026-12-03：后台观察允许原样重复，失败依旧记账。
{
  const ledger = createLedger();
  const names = ['job_output', 'job_list', 'terminal_read', 'advisor_watch'];
  for (const name of names) {
    ok(isReadOnly(name), name + ' 是只读');
    const values = Array.from({ length: 15 }, () => ledger.noteCall(name, { job_id: 'wait-a' }));
    ok(values.every(value => value === null), name + ' 原样观察十五次不误报');
  }
  for (let i = 0; i < 5; i++) ledger.noteResult(false);
  eq(ledger.noteCall('job_output', { job_id: 'wait-a' })?.kind, 'failures', '观察失败仍提示连续失败');
}

// 真实接线：inbox 只有 user，正文通过 session/event，状态按会话隔离。
const { apply } = await import('../lib/index.js');
function fakeHost() {
  const hooks = new Map();
  let guard;
  let route;
  const ctx = {
    logger: { info() {}, warn() {} },
    on(name, fn) { const list = hooks.get(name) ?? []; list.push(fn); hooks.set(name, list); return () => {}; },
    effect(fn) { return fn(); },
    inject(_services, fn) { return fn(ctx); },
    tools: { guard(fn) { guard = fn; return () => {}; } },
    webServer: { register(spec) { route = spec.handler; return () => {}; } },
  };
  apply(ctx, { maxSameTarget: 2, targetWarnAt: 1, maxSameCall: 99, tripNoticeEveryMs: 20000 });
  return {
    event(sid, turn, content, type = 'assistant/message') {
      for (const fn of hooks.get('session/event') ?? []) fn({ id: sid }, { type, data: { turn, message: { role: 'assistant', content } } });
    },
    async step(sid, turn, step = 1) {
      const payload = { agent: { session: { id: sid } }, turn, step, messages: [{ role: 'user', content: [{ type: 'text', text: 'inbox user' }] }] };
      const fns = hooks.get('agent/pre-step') ?? [];
      const dispatch = async i => i < fns.length ? fns[i](payload, () => dispatch(i + 1)) : { kind: 'enter', messages: [] };
      return dispatch(0);
    },
    call(sid, name, args) { const exec = { agent: { session: { id: sid } }, name, arguments: args }; eq(guard(exec), undefined, '守卫始终放行'); return exec; },
    async result(exec, value) { for (const fn of hooks.get('tools/post-execute') ?? []) await fn(exec, value, async () => ({ kind: 'keep' })); },
    async snapshot() { let body; await route({}, { writeHead() {}, end(text) { body = text; } }); return JSON.parse(body); },
  };
}
const realNow = Date.now;
let now = 1000000;
Date.now = () => now;
try {
  const h = fakeHost();
  await h.step('main', 1);
  h.event('main', 1, [{ type: 'reasoning', text: 'private thought' }]);
  eq((await h.snapshot()).sessions?.main?.alreadySpoke, false, '推理不算正文');
  h.event('main', 1, [{ type: 'text', text: '进展已经说过' }]);
  now += 200000;
  eq((await h.step('main', 1, 2)).messages.length, 0, '正文事件后不再误催没说话');
  eq((await h.snapshot()).sessions?.main?.alreadySpoke, true, '正文事件被记录');
  await h.step('advisor', 1);
  now += 200000;
  ok((await h.step('advisor', 1, 2)).messages.some(m => m.content?.some(p => p.text?.includes('还没跟用户'))), '顾问没有正文仍会提醒');
  eq((await h.step('main', 1, 3)).messages.length, 0, '顾问没有正文不影响主会话');
  await h.step('main', 2);
  h.event('main', 1, [{ type: 'text', text: '迟到的旧正文' }]);
  eq((await h.snapshot()).sessions?.main?.alreadySpoke, false, '新轮不继承旧轮或迟到正文');
  now += 200000;
  ok((await h.step('main', 2, 2)).messages.length > 0, '新轮没说话仍会提醒');

  const isolation = fakeHost();
  await isolation.step('a', 1);
  const oldExec = isolation.call('a', 'write', { file_path: 'D:/same.js', content: 'v1' });
  await isolation.step('b', 1);
  eq((await isolation.step('b', 1, 2)).messages.length, 0, 'A 的提醒不能被 B 取走');
  let snap = await isolation.snapshot();
  eq(snap.sessions?.a?.ledger.targets['file:D:/same.js'], 1, 'B 开轮不清 A 的账');
  ok(snap.sessions?.a?.pendingWarn === true, 'A 的待发提醒留在 A');
  ok((await isolation.step('a', 1, 2)).messages.length > 0, 'A 能收到自己的提醒');
  isolation.call('b', 'write', { file_path: 'D:/same.js', content: 'v2' });
  isolation.call('a', 'write', { file_path: 'D:/same.js', content: 'v3' });
  now += 21000;
  isolation.call('a', 'write', { file_path: 'D:/same.js', content: 'v4' });
  snap = await isolation.snapshot();
  eq(snap.sessions?.a?.ledger.tripped?.kind, 'same-target', 'A 的重复修改被独立识别');
  eq(snap.sessions?.b?.ledger.tripped, null, 'A 撞墙不污染 B 的状态');
  await isolation.result(oldExec, { isError: true });
  snap = await isolation.snapshot();
  eq(snap.sessions?.a?.ledger.consecutiveFailures, 1, '失败回填归 A');
  eq(snap.sessions?.b?.ledger.consecutiveFailures, 0, 'A 失败不计入 B');
  await isolation.step('a', 2);
  await isolation.result(oldExec, { isError: true });
  eq((await isolation.snapshot()).sessions?.a?.ledger.consecutiveFailures, 0, '迟到结果不污染新轮');
  const unknown = isolation.call(undefined, 'write', { file_path: 'D:/unknown.js' });
  await isolation.result(unknown, { isError: true });
  eq((await isolation.snapshot()).sessions?.a?.ledger.consecutiveFailures, 0, '没有归属的调用不混入主会话');
} finally { Date.now = realNow; }

console.log(`\npass=${pass} fail=${fail}`);
if (fail > 0) process.exitCode = 1;

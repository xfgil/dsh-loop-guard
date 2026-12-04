/**
 * dsh-loop-guard / index.js
 *
 * 给 agent 的干活循环加两道刹。
 *
 * ## 为什么单独一个插件，不塞进 dsh-onebot-companion
 *
 * 2026-10-27 用户当场指出来的：companion 是**给 QQ 通道**看的插件，它的每个
 * 挂载点都挂在 `dsh-onebot-qq` 的类上（`InboundPipeline#processInbound`、
 * `sendToChat`、`sendMsg`）。而「转 20 分钟不出声」这件事发生在 **GUI 会话**
 * 里，用的是宿主自己的 agent 循环。拿 QQ 的工具去修 GUI 的病，不成立。
 *
 * 所以这个插件只用宿主**通用**的两个钩子：
 *
 *   - `ctx.on('agent/pre-step')`  —— 每步之前，用来播报进展；
 *   - `ctx.tools.guard()`        —— 每次工具调用之前，用来记账与叫停。
 *
 * 两者都与 QQ、与人格、与任何具体渠道无关。它对所有会话一视同仁，谁卡住
 * 都管 —— 包括 subagent、包括网页、包括以后任何新渠道。
 *
 * ## 它治的是什么（有实测依据，不是臆想）
 *
 * 证据来自 2026-10-26 的会话 `session-a2c5aa3f`：
 *
 * | turn | 用时 | 工具调用 | 发生了什么 |
 * |---|---|---|---|
 * | 21 | **847 秒** | 59 次 | 用 SSH 传 289MB 安装包，全程几乎没跟用户说话 |
 * | 33 | 362 秒 | 16 次 | `write 脚本 → 跑 → write 同一个脚本 → 跑`，撞了十几遍 |
 *
 * 前者是「闷头干」，后者是「原地打转」。两个都不是上下文太长的问题 ——
 * 这也是用户的判断：装压缩插件治不了这个。
 *
 * @module dsh-loop-guard
 */

import { DEFAULTS, createLedger, isReviewTool, narrateLine, stopMessage, warnMessage } from './detect.js';

export { DEFAULTS, createLedger, fingerprintOf, isReadOnly, targetOf, stableStringify, stopMessage, warnMessage, narrateLine } from './detect.js';

export const name = 'loop-guard';

/**
 * 不需要任何服务注入：`ctx.tools` 由宿主提供，缺了就在 `apply` 里退化。
 */
export const inject = [];

/** 注入消息的 source.kind，同时用来去重。 */
const INJECT_KIND = 'loop-guard';

/**
 * 宿主的 `@deepseek-ai/dsh-*` 在 profile 层的第三方插件里**不保证可解析**
 * （本机 `node_modules\@deepseek-ai` 只有 cosmokit 与 schemastery）。所以受控
 * 动态加载 + 本地兜底，跟 `dsh-session-clock` 同一套写法。
 */
let createUserMessage;
try {
  ({ createUserMessage } = await import('@deepseek-ai/dsh-llm'));
} catch {
  createUserMessage = undefined;
}

/** 兜底：形状与宿主一致，不依赖任何包。 */
function fallbackUserMessage(text) {
  return {
    id: `loop-guard-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: INJECT_KIND, form: 'snapshot', sections: [{ name: INJECT_KIND, text }] },
  };
}

function buildMessage(text) {
  if (typeof createUserMessage === 'function') {
    try {
      return createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind: INJECT_KIND, form: 'snapshot', sections: [{ name: INJECT_KIND, text }] },
      });
    } catch {
      /* 掉到本地兜底 */
    }
  }
  return fallbackUserMessage(text);
}

/** 从 host 的 agent 对象上尽力取出会话 id（各家实现字段不一）。 */
function sessionIdOf(agent) {
  if (agent === null || agent === undefined) return null;
  const direct = agent.sessionId ?? agent.session_id;
  if (typeof direct === 'string' && direct !== '') return direct;
  const nested = agent.session?.id ?? agent.id;
  return typeof nested === 'string' && nested !== '' ? nested : null;
}

/**
 * 判断一次工具调用的结果算不算失败。
 *
 * 宿主给的结果形状不统一（`{ok}` / `{error}` / 报错文本），所以判宽一点：
 * 明确报错才算失败，说不清的一律当成功 —— 误判成失败会让「连续失败」这条
 * 判据乱跳。
 */
function isFailure(result) {
  if (result === null || result === undefined) return false;
  if (typeof result === 'object') {
    // 宿主的标准形状优先：`isError: true` 就是失败，别再往下猜。
    if (result.isError === true) return true;
    if (result.ok === false) return true;
    if (result.success === false) return true;
    if (result.error !== undefined && result.error !== null) return true;
  }
  return false;
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) };
  const log = (level, message) => {
    try {
      const fn = ctx.logger?.[level] ?? ctx.logger?.info;
      if (typeof fn === 'function') fn.call(ctx.logger, `[loop-guard] ${message}`);
    } catch {
      /* 日志失败不该连累任何东西 */
    }
  };

  if (cfg.enabled === false) {
    log('info', '已停用');
    return;
  }

  /** 每个会话只留当前轮的状态，工具计数、待发提醒和节流一起隔离。 */
  const sessions = new Map();
  const executionStates = new WeakMap();

  function enterTurn(sid, turn, now = Date.now()) {
    if (!sid || !Number.isSafeInteger(turn) || turn < 0) return null;
    let state = sessions.get(sid);
    // 旧轮迟到的事件不能把新轮状态倒回去。
    if (state && turn < state.turn) return null;
    if (!state || state.turn !== turn) {
      state = {
        turn, startedAt: now, lastNarratedAt: null, alreadySpoke: false, step: 0,
        ledger: createLedger(cfg), pendingWarn: null, lastTripNoticeAt: null, active: true,
      };
      sessions.set(sid, state);
      stats.turns += 1;
      // 只淘汰已经结束的会话，不打断仍在运行的计数。
      if (sessions.size > 128) {
        for (const [id, old] of sessions) {
          if (sessions.size <= 128) break;
          if (!old.active && id !== sid) sessions.delete(id);
        }
      }
    }
    stats.lastSession = sid;
    return state;
  }

  const stats = {
    turns: 0,
    calls: 0,
    trips: 0,
    warned: 0,
    relocked: 0,
    results: 0,
    unlocked: 0,
    narrated: 0,
    noticed: 0,
    lastTrip: null,
    lastNotice: null,
    lastWarn: null,
    lastUnlock: null,
    lastNarrated: null,
    lastError: null,
    lastSession: null,
  };

  /**
   * 撞墙提醒的节流：同一个会话本轮内最多每 `tripNoticeEveryMs` 注入一次。
   *
   * 2026-11-27 加。改软之后 guard 不再拒调用，每一步都可能命中同一条判据，
   * 不节流会变成「每一步都跟你说一句停一下」——那比锁还烦。
   */
  const tripNoticeEveryMs = Number.isFinite(Number(cfg.tripNoticeEveryMs))
    ? Number(cfg.tripNoticeEveryMs)
    : 20000;
  // 节流时间保存在各自会话状态的 lastTripNoticeAt 中。

  /**
   * 待注入的轻提醒（targetWarnAt 触发时由 guard 写下，下个 pre-step 取走）。
   *
   * 为什么不直接在 guard 里 return：guard 返回字符串等于**拒绝这次调用**，
   * 而轻提醒的本意是「还能干，但小心点」。所以只能走注入这条路。
   */
  // 待发提醒保存在各自会话状态的 pendingWarn 中。

  // pre-step.messages 是 inbox 中待接收的 user 消息；正文从已提交事件认。
  try {
    ctx.on('session/event', (session, event) => {
      try {
        const sid = typeof session?.id === 'string' ? session.id : null;
        if (event?.type === 'turn/end') {
          const state = sessions.get(sid);
          if (state?.turn === event.data?.turn) state.active = false;
          return;
        }
        if (event?.type !== 'assistant/message') return;
        const parts = event.data?.message?.content;
        if (!Array.isArray(parts) || !parts.some((part) =>
          part?.type === 'text' && String(part.text ?? '').trim() !== '')) return;
        const state = enterTurn(sid, event.data?.turn);
        if (state) state.alreadySpoke = true;
      } catch (error) {
        stats.lastError = String(error?.message ?? error);
      }
    }, { global: true });
  } catch (error) {
    stats.lastError = String(error?.message ?? error);
    log('warn', '正文事件监听注册失败：' + stats.lastError);
  }

  // ── 每轮开始：清账 + 起表 ─────────────────────────────────────────────
  //
  // `agent/pre-step` 在**每一步**都会被调到，所以「这一轮开始」要自己判：
  // step === 1 就是新一轮。turn 号也参与判断，防止同一轮分了多个 step 时
  // 被重复重置（reset 太勤会让阈值永远攒不满）。
  try {
    ctx.on(
      'agent/pre-step',
      async (payload, next) => {
        try {
          const turn = payload?.turn;
          const step = payload?.step;
          const sid = sessionIdOf(payload?.agent);
          const clock = enterTurn(sid, turn);
          if (clock && Number.isFinite(step) && step > clock.step) clock.step = step;
        } catch (error) {
          stats.lastError = String(error?.message ?? error);
        }
        return next();
      },
      { global: true },
    );
  } catch (error) {
    stats.lastError = String(error?.message ?? error);
    log('warn', `agent/pre-step 注册失败：${stats.lastError}`);
  }

  // ── 工具守卫：记账 + 叫停 ─────────────────────────────────────────────
  //
  // 用 `ctx.tools.guard()` 而不是 `tools/pre-execute`：宿主文档写明「一个必须
  // 无视顺序成立的拒绝，用 guard」。这里正是这种 —— 不管别的插件怎么插，
  // 撞够次数就该停。返回字符串 = 拒绝，并把这句话当作工具结果喂回模型。
  try {
    ctx.inject(['tools'], (toolsCtx) => {
      const service = toolsCtx.tools ?? ctx.tools;
      if (typeof service?.guard !== 'function') {
        log('warn', 'tools 服务没有 guard()，叫停功能未生效');
        return;
      }
      toolsCtx.effect(
        () =>
          service.guard((execution) => {
            try {
              if (cfg.enabled === false) return undefined;
              const toolName = String(execution?.name ?? '');
              stats.calls += 1;
              const sid = sessionIdOf(execution?.agent);
              const state = sessions.get(sid);
              // 不知道归属的调用只放行，不把不同会话记成同一个 unknown。
              if (!state) return undefined;
              stats.lastSession = sid;
              if (execution && typeof execution === 'object') executionStates.set(execution, state);
              const verdict = state.ledger.noteCall(toolName, execution?.arguments);
              if (verdict === null) return undefined;

              // 轻提醒不算拒绝：放行，记下来，交给 pre-step 在下一条用户消息前
              // 注入一句。在 guard 里返回字符串 = 直接拒这次调用，那太狠了。
              if (verdict.kind === 'warn') {
                stats.warned += 1;
                stats.lastWarn = { at: Date.now(), detail: verdict.detail, tool: verdict.tool };
                state.pendingWarn = warnMessage(verdict);
                return undefined;
              }

              if (verdict.kind === 'relocked') {
                // 撞满之后还在同一个目标上打转。这不是「新的一次叫停」，
                // 单独计数，别让真实叫停次数被淹没。
                stats.relocked += 1;
              } else {
                stats.trips += 1;
              }
              stats.lastTrip = {
                at: Date.now(),
                kind: verdict.kind,
                detail: verdict.detail,
                tool: verdict.tool,
                session: sessionIdOf(execution?.agent),
              };

              // ── 2026-11-27：这里不再返回字符串（等于拒绝这次调用），
              // 改成「只提醒、放行」。白开水的原话是「硬限制改软限制吧，
              // 只提醒不锁」——插件不该替他判断该不该继续干。
              //
              // 节流不可少：guard 每一步都会被调到，撞满之后每步都注入一句
              // 会把人吵死。所以同一个会话本轮内，这类提醒最多每
              // `tripNoticeEveryMs` 一次。
              const now = Date.now();
              if (state.lastTripNoticeAt === null || now - state.lastTripNoticeAt >= tripNoticeEveryMs) {
                state.lastTripNoticeAt = now;
                stats.noticed = (stats.noticed ?? 0) + 1;
                stats.lastNotice = { at: now, kind: verdict.kind, detail: verdict.detail };
                state.pendingWarn = stopMessage(verdict);
                log('info', `提醒（放行）：${verdict.detail}（${toolName}）`);
              }
              return undefined;
            } catch (error) {
              // 守自己出错就放行 —— 宁可让它多转两圈，也不能把工具整个卡死。
              stats.lastError = String(error?.message ?? error);
              log('warn', `守卫异常，本次放行：${stats.lastError}`);
              return undefined;
            }
          }),
        `${name}: loop-guard`,
      );
    });
  } catch (error) {
    stats.lastError = String(error?.message ?? error);
    log('warn', `tools 守卫注册失败：${stats.lastError}`);
  }

  // ── 记账：每次工具结果回填「成没成」 ──────────────────────────────────
  //
  // 2026-11-08 补。`ledger.noteResult()` 从插件装上那天起就没被调用过 ——
  // 也就是说 `maxFailures` 这条判据形同虚设（consecutiveFailures 永远是 0）。
  // 303 次调用只叫停 2 次，很大一部分原因在这里：'同一条命令改七八遍还在报错'
  // 本来最贴合「连续失败」，可那条路根本没接线。
  //
  // 挂 `tools/post-execute`（waterfall）。注意：**guard 拒绝掉的调用不会到这里**
  // ——宿主在 prepareExecution 里 guard 一拒就直接 post-result，绕开了
  // post-execute。所以修这条不会产生「被拒 → 算失败 → 越锁越死」的雪崩。
  //
  // 签名对齐宿主：`(exec, result, next) => Promise<PostToolDecision>`。
  try {
    ctx.effect(() => {
      const off = ctx.on(
        'tools/post-execute',
        async (exec, result, next) => {
          const decision = await next();
          try {
            if (cfg.enabled === false) return decision;
            stats.results += 1;
            const ok = !isFailure(result);
            // 用这次执行捕获的轮次状态，迟到结果也不会污染下一轮。
            const state = exec && typeof exec === 'object' ? executionStates.get(exec) : undefined;
            if (!state) return decision;
            executionStates.delete(exec);
            state.ledger.noteResult(ok);
            // 审查动作成功了 → 解锁（2026-11-09 加）。白开水指出「叫停之后
            // 强制换路」是错的：该做的是逼它想一遍，想完自己判断继续还是换。
            // 这里就是「想完了」的那一下。
            if (ok && isReviewTool(exec?.name)) {
              if (state.ledger.clearTrip()) {
                stats.unlocked = (stats.unlocked ?? 0) + 1;
                stats.lastUnlock = { at: Date.now(), by: String(exec?.name ?? '') };
                log('info', `审查后解锁：${exec?.name}`);
              }
            }
          } catch (error) {
            stats.lastError = String(error?.message ?? error);
          }
          return decision;
        },
        { global: true },
      );
      return () => {
        try {
          off?.();
        } catch {
          /* 卸载失败不重要 */
        }
      };
    }, `${name}: post-execute`);
  } catch (error) {
    stats.lastError = String(error?.message ?? error);
    log('warn', `post-execute 注册失败：${stats.lastError}`);
  }

  // ── 长任务播报 ────────────────────────────────────────────────────────
  //
  // 也用 `agent/pre-step`（同一个处理器里做不了注入，所以另挂一个）：
  // 在决策里追加一条 user 消息，代价最小且不会改动 system prompt（前缀缓存
  // 不会失效）。
  try {
    ctx.effect(() => {
      const off = ctx.on(
        'agent/pre-step',
        async (payload, next) => {
          const decision = await next();
          try {
            if (cfg.enabled === false) return decision;
            if (decision?.kind === 'reject') return decision;
            const clock = sessions.get(sessionIdOf(payload?.agent));
            if (!clock || clock.turn !== payload?.turn) return decision;

            const extra = [];

            // 轻提醒优先：它有时间性，攒着就凉了。取走即清，不重复注入。
            if (clock.pendingWarn !== null) {
              const line = clock.pendingWarn;
              clock.pendingWarn = null;
              extra.push(buildMessage(line));
            }

            const line = narrateLine(clock, Date.now(), cfg);
            if (line !== null) {
              clock.lastNarratedAt = Date.now();
              stats.narrated += 1;
              stats.lastNarrated = { at: Date.now(), turn: payload?.turn, step: payload?.step };
              extra.push(buildMessage(line));
            }

            if (extra.length === 0) return decision;
            return { ...decision, messages: [...(decision?.messages ?? []), ...extra] };
          } catch (error) {
            stats.lastError = String(error?.message ?? error);
            return decision;
          }
        },
        { global: true },
      );
      return () => {
        try {
          off?.();
        } catch {
          /* 卸载失败不重要 */
        }
      };
    }, `${name}: narrate`);
  } catch (error) {
    stats.lastError = String(error?.message ?? error);
    log('warn', `播报注册失败：${stats.lastError}`);
  }

  // ── 只读自检口 ────────────────────────────────────────────────────────
  //
  // 不提供「停用/重启」之类的一键开关：这个插件的作用是让 agent 别把人晾着，
  // 不是给人一个遥控器。看得到状态就够。
  try {
    ctx.inject(['webServer'], (webCtx) => {
      const server = webCtx.webServer;
      if (typeof server?.register !== 'function') {
        log('warn', 'webServer 没有 register()，观测面未开启');
        return;
      }
      // 宿主的接口是 `register({ kind, path, handler })`，**不是** express 那套
      // `.get()/.route()`。2026-10-27 第一版照 express 写，结果路由从未注册，
      // 探活一直 404 —— 而且不报错，因为 guard 那边全是 try/catch 放行。
      // 对照实现在 dsh-session-clock 的 `ctx.inject(['webServer'])` 段。
      webCtx.effect(
        () =>
          server.register({
            kind: 'prefix',
            path: `/${name}`,
            handler: async (request, response) => {
              try {
                const body = JSON.stringify(
                  {
                     ok: true, at: new Date().toISOString(), stats,
                     ledger: sessions.get(stats.lastSession)?.ledger.get() ?? createLedger(cfg).get(),
                     sessions: Object.fromEntries([...sessions].map(([sid, state]) => [sid, {
                       turn: state.turn, alreadySpoke: state.alreadySpoke,
                       startedAt: state.startedAt, pendingWarn: state.pendingWarn !== null,
                       ledger: state.ledger.get(),
                     }])),
                     limits: cfg,
                   },
                  null,
                  2,
                );
                response.writeHead?.(200, { 'content-type': 'application/json; charset=utf-8' });
                response.end?.(body);
              } catch (error) {
                stats.lastError = String(error?.message ?? error);
                try {
                  response.writeHead?.(500, { 'content-type': 'application/json; charset=utf-8' });
                  response.end?.(JSON.stringify({ ok: false, error: stats.lastError }));
                } catch {
                  /* 写不出去就算了 */
                }
              }
            },
          }),
        `${name}: http`,
      );
    });
  } catch (error) {
    stats.lastError = String(error?.message ?? error);
    log('warn', `观测面注册失败：${stats.lastError}`);
  }
}

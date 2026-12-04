/**
 * dsh-loop-guard / detect.js
 *
 * 判断「这个 agent 是不是在同一个坑里反复摔」。
 *
 * ## 为什么不能用「完全相同的参数」当判据
 *
 * 最直觉的指纹是 `name + JSON.stringify(args)`，但实测抓不到真正的死循环。
 *
 * 证据来自 2026-10-26 的会话 `session-a2c5aa3f`（turn 33，362 秒 / 16 次调用）：
 *
 * ```
 * write _ssh_upload.py  →  pwsh 跑它  →  write _ssh_upload.py  →  pwsh 跑它  →  …
 * ```
 *
 * 那个脚本**每次都被改了一点点再写一遍**（改超时、改编码、换 base64 写法）。
 * 参数永远不同，指纹永远不同，可它做的事一模一样：往同一个文件里再灌一版，
 * 再跑一次，再失败。
 *
 * 所以真正的判据不是「参数相同」，而是**「同一个目标被反复动」**：
 * 同一个文件路径、同一条命令的开头。这才是「在原地打转」的形状。
 *
 * ## 三类判据，各管一种卡法
 *
 *   1. `target` 重复 —— 同一个目标被动了 N 次（上面那种改写循环）；
 *   2. `fingerprint` 完全重复 —— 一模一样地再来一次（工具自身在重试）；
 *   3. `failures` 持续 —— 连着 N 次调用都失败了（换了花样也还是不通）。
 *
 * 三条都是**每轮重置**。跨轮累计会变成一本老账：昨天改过十次文件，今天
 * 一提文件就挨骂。那不叫看住它，那叫记仇。
 *
 * @module dsh-loop-guard/detect
 */

/** 默认阈值。全部可以按需覆盖，但默认值是按实测那两次卡死调的。 */
export const DEFAULTS = {
  enabled: true,
  /** 同一个目标最多被动几次。turn 33 是同一个文件 12 次。 */
  maxSameTarget: 4,
  /**
   * 到这个次数先**轻声提醒**，还不算叫停（2026-11-08 加）。
   *
   * 有这一档才敢把 maxSameTarget 压到 4：读-改-写同一个文件两趟就到 3，
   * 那属于正常干活；到 3 时提醒一句「第四次会被锁」，模型有一次自己刹车的
   * 机会，而误报的代价只是多一句话。
   */
  targetWarnAt: 3,
  /** 完全相同的调用最多几次。 */
  maxSameCall: 3,
  /** 同一个轮次里，连续失败几次就认为「这条路不通」。 */
  maxFailures: 5,
  /**
   * 单轮工具调用总数的硬顶。`0` / 负数 = **不设上限**（2026-11-27 白开水要求）。
   *
   * 默认改成 0 的理由：这台机器上「活了很久的那一轮」几乎都是正常工作
   * （批量整理账本、翻几十个文件），真正危险的是「同一个目标来回磨」，
   * 那条由 maxSameTarget / maxSameCall / maxFailures 管着。拿总次数当闸，
   * 拦下的是长活，不是死循环。
   *
   * 想恢复旧行为就在 patch 里显式写数字（例如 40）。
   */
  maxCallsPerTurn: 0,
  /** 叫停之后，同一轮内不再重复叫停（否则每一步都吼一嗓子）。 */
  muteAfterTrip: true,
  /**
   * 长任务播报：一轮跑了多久之后，开始提醒它「先跟人说句话」。
   * 0 表示不播报。默认 180 秒 —— turn 21 那 847 秒里它一声没吭。
   */
  narrateAfterMs: 180_000,
  /** 播报之后至少隔多久才播下一次。 */
  narrateEveryMs: 240_000,
};

/**
 * 「先审一遍」类工具（2026-11-09 加）。
 *
 * 被叫停之后，模型唯一该做的是**停下来想想**，不是被强制换路。以前这里是
 * 硬锁：同一个目标一律拒，它只能换目标或说话。白开水指出这样不对 ——
 * 拦下之后应该先让它问一遍「我这么做有没有问题、会引发什么后果」，
 * 再**自己判断**继续还是换路。
 *
 * 所以：调这些工具不算撞墙，永远放行；它们成功执行完，锁就解开。
 */
export const REVIEW_TOOLS = new Set([
  'ask_advisor',
  'spawn_teammate',
  'subagent_codex',
  'subagent_claude_code',
]);

/** 这次调用算不算「审查动作」。 */
export function isReviewTool(name) {
  return REVIEW_TOOLS.has(String(name ?? ''));
}

/** 参数里出现这些键时，用来判断「它在动什么」。 */
const TARGET_KEYS = ['file_path', 'filePath', 'path', 'filename', 'file'];
/** 命令类工具的参数键。 */
const COMMAND_KEYS = ['command', 'cmd', 'script', 'script_path', 'scriptPath'];

/** 把任意参数解析成对象。宿主有时给字符串，有时给对象。 */
export function parseArgs(args) {
  if (args !== null && typeof args === 'object') return args;
  if (typeof args === 'string' && args !== '') {
    try {
      const parsed = JSON.parse(args);
      if (parsed !== null && typeof parsed === 'object') return parsed;
    } catch {
      /* 不是 JSON 就当纯文本命令处理 */
      return { command: args };
    }
  }
  return {};
}

/**
 * 稳定序列化：键序不影响结果，否则同一份参数会因为键序不同而算出两个指纹。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

/**
 * 一次工具调用的指纹（用于判「一模一样地又来一次」）。
 *
 * @param {string} name
 * @param {unknown} args
 * @returns {string}
 */
export function fingerprintOf(name, args) {
  return `${String(name ?? '')}\u0000${stableStringify(parseArgs(args))}`;
}

/**
 * 只读工具：它们**不改变任何东西**，所以不该计入「同一个目标被动了 N 次」。
 *
 * ## 这条是踩出来的（2026-10-27 当天）
 *
 * 第一版把 read 也算进 target 计数，结果我在排查一个问题时读同一个文件读了
 * 7 次（每次看不同段落），被自己的插件叫停：「file:index.js 被动了 7 次」。
 *
 * 那是**误报**，而且是最烦的那种 —— 调研阶段反复读同一个大文件完全正常，
 * 判宽了它只会烦人，判窄了才会漏。区分标准很简单：**有没有副作用**。
 *
 * 普通只读调用仍计入 `maxSameCall` 和单轮总量；后台输出等观察工具允许原样重复查询。
 */
const READ_ONLY_TOOLS = new Set([
  'read',
  'read_image',
  'grep',
  'glob',
  'list',
  'ls',
  'stat',
  'ops_read_file',
  'ops_grep',
  'ops_glob',
  'ops_inspect_local_file',
  'session_search',
  'session_clock',
  'cache_search',
  'web_fetch',
  'web_search',
  'mnemon_recall',
  'mnemon_status',
  'advisor_status',
  'advisor_watch',
  'job_output',
  'job_list',
  'terminal_read',
  'acp_status',
  'acp_cache',
]);

/** 后台输出和观察工具允许原样重复查询；失败结果仍按连续失败记账。 */
const POLLING_TOOLS = new Set(['job_output', 'job_list', 'terminal_read', 'advisor_watch']);

function isPollingTool(name) {
  return POLLING_TOOLS.has(String(name ?? '').toLowerCase());
}

/** 这次调用有没有副作用。名字前缀兜底，认不出的一律当「有副作用」（保守）。 */
export function isReadOnly(name) {
  const n = String(name ?? '').toLowerCase();
  if (READ_ONLY_TOOLS.has(n)) return true;
  // 兜底：`*_read` / `read_*` / `*_status` / `get_*` / `list_*` 这类命名。
  return /(^|_)(read|status|inspect|list|glob|grep|search|find)(_|$)/.test(n)
    || /^get_/.test(n);
}

/**
 * 这次调用「动的是什么东西」。
 *
 * 优先看文件路径（改写循环的典型形态），其次看命令开头（反复跑同一条），
 * 都没有就退回工具名 —— 那样等于「同一个工具叫太多次」，也是一种卡法。
 *
 * 命令只取前 80 个字符并抹掉空白差异：同一条命令改个超时数字，仍然算同一个
 * 目标。宁可判宽一点 —— 判宽了它最多被提醒一句，判窄了它继续转 6 分钟。
 *
 * @param {string} name
 * @param {unknown} args
 * @returns {string}
 */
export function targetOf(name, args) {
  const parsed = parseArgs(args);
  for (const key of TARGET_KEYS) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim() !== '') {
      return `file:${value.trim()}`;
    }
  }
  for (const key of COMMAND_KEYS) {
    const value = parsed[key];
    if (typeof value === 'string' && value.trim() !== '') {
      // 把数字抹掉再比：`--timeout 5` 与 `--timeout 9` 是同一个动作在调参，
      // 不是两件事。真正换了命令的（改 python → 改 bandizip）首段就不同，
      // 仍然分得开。
      const normalized = value
        .trim()
        .replace(/\s+/g, ' ')
        .replace(/\d+/g, '#')
        .slice(0, 120);
      return `cmd:${normalized}`;
    }
  }
  return `tool:${String(name ?? '')}`;
}

/**
 * 一轮的账本。每轮一份，轮末丢弃。
 *
 * @param {object} [cfg]
 */
export function createLedger(cfg = DEFAULTS) {
  const limits = { ...DEFAULTS, ...(cfg ?? {}) };
  /** @type {{targets: Map<string, number>, calls: Map<string, number>, total: number, failures: number, consecutiveFailures: number, tripped: null|{kind:string, detail:string, at:number}}} */
  let state = blank();

  function blank() {
    return {
      targets: new Map(),
      calls: new Map(),
      total: 0,
      failures: 0,
      consecutiveFailures: 0,
      tripped: null,
    };
  }

  return {
    limits,
    /** 开新一轮（或换会话）。 */
    reset() {
      state = blank();
    },
    /** 这一轮的账（只读快照，给状态面板与测试看）。 */
    get() {
      return {
        total: state.total,
        failures: state.failures,
        consecutiveFailures: state.consecutiveFailures,
        tripped: state.tripped,
        targets: Object.fromEntries(state.targets),
        calls: state.calls.size,
      };
    },
    /** 记一次调用，返回「要不要叫停」。 */
    noteCall(name, args, now = Date.now()) {
      if (limits.enabled === false) return null;
      state.total += 1;
      const fp = fingerprintOf(name, args);
      const tg = targetOf(name, args);
      const callCount = (state.calls.get(fp) ?? 0) + 1;
      state.calls.set(fp, callCount);

      // 只读调用不计入「同一个目标被动了 N 次」（见 READ_ONLY_TOOLS 的注释：
      // 调研时反复读同一个文件完全正常，那是误报）。它仍然计入同调用与总量。
      let targetCount = 0;
      if (!isReadOnly(name)) {
        targetCount = (state.targets.get(tg) ?? 0) + 1;
        state.targets.set(tg, targetCount);
      }

      const verdict = this.judge(name, tg, callCount, targetCount, now);
      return verdict;
    },
    /** 记一次工具结果。`ok === false` 说明这次没成。 */
    noteResult(ok) {
      if (limits.enabled === false) return;
      if (ok === false) {
        state.failures += 1;
        state.consecutiveFailures += 1;
      } else {
        state.consecutiveFailures = 0;
      }
    },
    /**
     * 刚跑完一个「审查动作」，把锁解开（2026-11-09 加）。
     *
     * 语义：被叫停之后你去问过顾问 / 派过子代理 / 建过任务，说明你想过了。
     * 想完还是觉得该继续 —— 那是你的判断，不是我在替你选。所以清掉
     * `tripped` 并把这个目标的本轮计数清零，让它有完整的一轮新配额。
     *
     * 只清被锁的那个目标，不动别的账 —— 别把「想过一次」变成「全部赦免」。
     *
     * @returns {boolean} 解没解开（没被锁就返回 false）
     */
    clearTrip() {
      if (state.tripped === null) return false;
      const was = state.tripped;
      // 目标的计数归零：否则下一次动它立刻又撞满，等于没解。
      if (was.target) state.targets.delete(was.target);
      state.tripped = null;
      state.consecutiveFailures = 0;
      return true;
    },
    /**
     * 判据汇总。单独抽出来是为了能在**没真的执行工具**时也能测。
     */
    judge(name, target, callCount, targetCount, now = Date.now()) {
      // ── 审查动作永远放行（2026-11-09 加）────────────────────────────
      //
      // 被锁住之后，`ask_advisor` / 派子代理 / 建任务这些「停下来想一遍」的
      // 动作必须能走 —— 否则它连求助的路都被我堵了，只剩「换目标」和
      // 「闭嘴」两条，那不是让它判断，那是替它判断。
      if (isReviewTool(name)) return null;

      // ── 叫停之后：锁的是**这个目标**，不是整轮 ────────────────────────
      //
      // 2026-11-08 改。原先是「叫停一次 → 本轮内 judge() 一律返回 null」，
      // 结果是：模型看到「停一下」→ 换个写法再试 → 插件不再响应 → 一直试。
      // 那份拒绝被降级成了一次性通知。
      //
      // 现在改成：撞满的那个 target 在本轮内继续被拒（换写法也拒），换一个
      // target 就放行 —— 这正好就是「换个脑子」，而不是「换个人皮」。
      //
      // 2026-11-09 再改：锁不是死的。跑完一个审查动作（见 REVIEW_TOOLS）就
      // 解开 —— 白开水指出「强制换路」是错的，插件该做的是逼它想一遍，
      // 然后让它自己决定继续还是换。判断权还给它。
      if (state.tripped !== null && limits.muteAfterTrip !== false) {
        if (state.tripped.target !== target) return null;
        // 2026-11-27 白开水要求「硬限制改软限制」：撞满了也**不再拒调用**，
        // 只把这句话当成一次提醒喂回去。判据还留着（还是能看出在原地打转），
        // 但路不再被堵死 —— 他说得对，插件不该替他判断该不该继续。
        return {
          kind: 'relocked',
          detail: `${state.tripped.detail}（还在原地）`,
          tool: String(name ?? ''),
          target,
        };
      }

      let kind = null;
      let detail = '';
      if (!isPollingTool(name) && callCount > limits.maxSameCall) {
        kind = 'same-call';
        detail = `同一个调用做了 ${callCount} 次`;
      } else if (targetCount > limits.maxSameTarget) {
        kind = 'same-target';
        detail = `${target} 被动了 ${targetCount} 次`;
      } else if (state.consecutiveFailures >= limits.maxFailures) {
        kind = 'failures';
        detail = `连续失败 ${state.consecutiveFailures} 次`;
      } else {
        // 次数硬顶：`0` / 负数 = 不设上限（2026-11-27 起）。
        // 这里必须写成 `cap > 0 &&` —— 少写这一截，配 0 会变成「第二次就拦」。
        const cap = Number(limits.maxCallsPerTurn);
        if (Number.isFinite(cap) && cap > 0 && state.total > cap) {
          kind = 'budget';
          detail = `这一轮已经调了 ${state.total} 次工具`;
        }
      }

      // 轻提醒：只提示，不锁定、不记进 tripped。放在所有硬判据之后，
      // 免得「已经该叫停了」还先给一句软的。
      if (kind === null) {
        const warnAt = Number(limits.targetWarnAt);
        if (Number.isFinite(warnAt) && warnAt > 0 && targetCount === warnAt) {
          return { kind: 'warn', detail: `${target} 已经动了 ${targetCount} 次`, tool: String(name ?? ''), target };
        }
        return null;
      }

      state.tripped = { kind, detail, at: now, tool: String(name ?? ''), target };
      return { kind, detail, tool: String(name ?? ''), target };
    },
  };
}

/**
 * 给模型看的一句话。刻意写得像**帮它收尾**，不像报警。
 *
 * 为什么要提「告诉他要动手了/办不成」：模型在卡住时的默认行为是继续试，
 * 它以为「再试一次就通了」。这里必须给它一条**别的出路**，否则它只会换个
 * 姿势继续撞。
 *
 * @param {{kind:string, detail:string, tool:string}} verdict
 * @returns {string}
 */
export function stopMessage(verdict) {
  const what = verdict?.detail ?? '同一个动作';
  return [
    `提醒一句：${what}，看着像在原地打转了。`,
    '**调用不会被拦，你继续也能走。** 这句只是提醒，判断权在你。',
    '但要真停下来想一遍：我这么做对不对、会不会把别的东西弄坏、弄坏了谁收拾。',
    '想的时候可以调 ask_advisor（把「在做什么 / 试过什么 / 为什么都没通」写进去）、派个子代理查，或者建个任务理一遍。',
    '想完自己定：继续做就说清楚为什么值得再试，换路就说清楚换成什么。',
    '真没头绪就直接回复用户：试过什么、卡在哪、需要他决定什么。办不成就说办不成——这比再转十分钟有用。',
  ].join('');
}

/**
 * 轻提醒。目标动了 targetWarnAt 次时给一句，不锁。
 *
 * @param {{detail:string}} verdict
 * @returns {string}
 */
export function warnMessage(verdict) {
  return [
    `提醒一句：${verdict?.detail ?? '这个目标'}。`,
    '再往下走就是同一个地方重复动刀了，看看是不是该换个思路。',
    '（只是提一句，不拦你。还有别的思路现在就换；这条确实该再试一次，那就试。）',
  ].join('');
}

/**
 * 长任务播报。跑太久还没开口时提醒它说一句。
 *
 * 判据是「这一轮开始到现在多久」，不是「上次播报多久之前」—— 后者在
 * 一步很长的工具调用里会漏掉（那一步本身就可能占满 800 秒）。
 *
 * @param {{startedAt:number, lastNarratedAt:number|null, alreadySpoke:boolean}} clock
 * @param {number} now
 * @param {object} [cfg]
 * @returns {string|null}
 */
export function narrateLine(clock, now = Date.now(), cfg = DEFAULTS) {
  const limits = { ...DEFAULTS, ...(cfg ?? {}) };
  if (limits.enabled === false) return null;
  const every = Number(limits.narrateEveryMs) > 0 ? Number(limits.narrateEveryMs) : DEFAULTS.narrateEveryMs;
  // `0` 是一个有意义的取值（= 不播报），不能当成「没配」而被默认值顶掉。
  const rawAfter = cfg?.narrateAfterMs;
  const after = typeof rawAfter === 'number' && Number.isFinite(rawAfter) ? rawAfter : DEFAULTS.narrateAfterMs;
  if (after <= 0) return null;
  if (!Number.isFinite(clock?.startedAt)) return null;

  const elapsed = now - clock.startedAt;
  if (elapsed < after) return null;
  // 已经说过话就不催 —— 她自己已经在同步进展，不需要插件多嘴。
  if (clock.alreadySpoke === true) return null;
  if (clock.lastNarratedAt !== null && Number.isFinite(clock.lastNarratedAt)) {
    if (now - clock.lastNarratedAt < every) return null;
  }
  const mins = Math.round(elapsed / 60_000);
  return [
    `这一轮已经跑了 ${mins} 分钟，你还没跟用户说过一句话。`,
    '先停下来跟他说一句现在的进展（一两句就够，不用总结），再继续。',
    '他要的不是等到的结果，是知道你还活着、在做什么。',
  ].join('');
}

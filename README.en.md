# dsh-loop-guard

> Two brakes for a working agent loop: **stop when the same action keeps hitting the
> same wall**, and **narrate long-running work so the user knows it is still alive**.

## What it fixes

Two failure shapes that actually happened (measured, not imagined):

| Symptom | Measured |
|---|---|
| **Spinning in place**: `write script → run → tweak and write again → run`, a dozen times | 362 s, 16 tool calls, the user only saw "it is still thinking" |
| **Heads-down grind**: running tools back to back, never saying a word | 847 s, 59 tool calls, zero output in between |

Neither is a context-length problem. A context-compression plugin cannot fix this —
the loop stays in the same rut no matter how short the context is.

## What it does

### 1. Remind on repetition

Every tool call is booked before execution. If a limit is exceeded, a reminder is
queued for the next step. **The call still runs.** Each session has its own ledger,
pending reminder and notice throttle.

- the same **target** touched more than N times (default allows 4, reminds on 5) — the target is a file path or a
  command, **not** the full argument fingerprint. This matters: in a rewrite loop every
  version of the script has different content, so fingerprints never repeat, but the
  target does not change.
- an **identical** ordinary call repeated more than N times (default allows 3);
  repeated job output, job list, terminal output and advisor observation queries are exempt;
- N consecutive failures (default 5), even across different tools — that points at a
  dead end rather than a bad call;
- more than N tool calls in a single turn (disabled by default; still only a reminder).

The stop message deliberately offers a way out:

> Reminder: `file:D:/x.py` has been touched 12 times. Calls are not blocked.
> Review what happened and decide whether to continue, ask for a second opinion,
> change approach, or explain the concrete obstacle to the user.

That last line is deliberate: when stuck, a model's default is to keep trying,
assuming one more attempt will work. Without a "give up" option it just changes posture
and keeps hitting the wall.

### 2. Narrate long tasks

If a turn has been running longer than N seconds (default 180) without a single word of
visible text, a reminder is injected on the next step. The trigger is **time since the
turn started**, not "time since the last reminder" — the latter can be skipped entirely
by one very long tool call.

Once the agent has actually spoken, it is not nagged. Visible text is tracked from
committed `session/event` → `assistant/message` events in the current turn. Reasoning
and text from an earlier turn do not count. Inbox messages are not conversation history.

## Install

```bash
dsh plugin add dsh-loop-guard --profile <your profile>
```

Or manually: clone the repo anywhere, then in your profile's `package.json`:

```json
"dependencies": { "dsh-loop-guard": "link:D:/Plugins/dsh-loop-guard" }
```

and add `dsh-loop-guard` to `dsh.profile.bundles`.

Zero dependencies. It touches no QQ, persona, or channel-specific code — it hooks the
host's generic `agent/pre-step` and `ctx.tools.guard()`, so it applies to **every
session**: web, subagents, and any future channel.

## Configuration

All keys have defaults; nothing needs configuring.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | master switch |
| `maxSameTarget` | `4` | allowed touches; remind on the next one |
| `targetWarnAt` | `3` | early reminder, without blocking |
| `maxSameCall` | `3` | identical calls |
| `maxFailures` | `5` | consecutive failures |
| `maxCallsPerTurn` | `0` | optional count reminder; 0 disables |
| `muteAfterTrip` | `true` | subsequent notices follow the same target |
| `tripNoticeEveryMs` | `20000` | minimum gap between repetition notices per session |
| `narrateAfterMs` | `180000` | silence before a nudge (`0` disables) |
| `narrateEveryMs` | `240000` | minimum gap between nudges |

## Observability

Read-only `GET /loop-guard` returns counters, a compatibility `ledger`, and per-session
`sessions` with the turn, visible-text flag, pending-reminder flag and independent ledger. There is
deliberately **no** kill switch or restart button: the point is to stop leaving the user
hanging, not to hand them a remote control.

## Boundaries

- **Never rewrites the system prompt.** Injection appends a message via
  `agent/pre-step`, so prefix caching is unaffected.
- **No cross-turn grudges.** The ledger resets every turn.
- **Fails open.** If the guard itself throws, the call goes through — spinning a bit
  longer beats deadlocking the tool layer.
- **Does not judge whether the task is worth doing.** Only "you are going in circles"
  and "you have been silent too long".

## DSH compatibility

`>=0.2.1-rc.2`. The two hooks used (`agent/pre-step` waterfall with `{ global: true }`,
and `ctx.tools.guard()`) are both present in the 0.2.1 series.

## Development

```bash
node test/selftest.mjs
```

Tests cover pure judging logic plus actual hook wiring with two interleaved fake sessions,
visible-text events, polling and late results. The 2026-12-03 regression suite fails
17 assertions on the old implementation and passes all 105 on the fixed implementation. One group replays the real call sequence from
the 2026-10-26 turn 33, pinning down that such a loop is stopped within a dozen steps.

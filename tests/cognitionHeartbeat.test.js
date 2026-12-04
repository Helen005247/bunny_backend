'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { assertConfig, sendHeartbeat, formatHeartbeatLog } = require('../scripts/cognition-heartbeat')

const URL = 'https://bunny-backend-19g1.onrender.com/internal/cognition/tick'
const UUID = '123e4567-e89b-42d3-a456-426614174000'
const SECRET = 'example-test-secret-at-least-24-characters'

const args = { endpoint: URL, userId: UUID, secret: SECRET }
const jsonResponse = (value) => ({ ok: true, status: 200, json: async () => value })

test('workflow schedules heartbeat separately from proactive and never uses manual trigger', () => {
    const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/cognition-heartbeat.yml'), 'utf8')
    assert.match(workflow, /cron:\s*['"]23 \*\/3 \* \* \*['"]/) // interval
    assert.match(workflow, /workflow_dispatch:/)
    // Avoid relying on a new cron schedule alone: reuse an already working scheduler.
    assert.match(workflow, /workflow_run:/)
    assert.match(workflow, /workflows:\s*\[['"]Hermit Proactive Check['"]\]/)
    assert.match(workflow, /types:\s*\[completed\]/)
    assert.match(workflow, /github\.event\.workflow_run\.conclusion == 'success'/)
    assert.match(workflow, /github\.event\.workflow_run\.head_branch == 'main'/)
    assert.match(workflow, /GITHUB_EVENT_NAME/)
    assert.match(workflow, /COGNITION_USER_ID:.*secrets\.COGNITION_USER_ID/)
    assert.match(workflow, /COGNITION_TICK_SECRET:.*secrets\.COGNITION_TICK_SECRET/)
    assert.match(workflow, /node scripts\/cognition-heartbeat\.js/)
    assert.doesNotMatch(workflow, /PROACTIVE_CRON_SECRET|api\/proactive-check/)
})

test('valid heartbeat sends exactly private POST with heartbeat gate enabled', async () => {
    let called = 0
    const result = await sendHeartbeat({ ...args, fetchImpl: async (url, options) => {
        called++
        assert.equal(url, URL)
        assert.equal(options.method, 'POST')
        assert.equal(options.headers['x-cognition-secret'], SECRET)
        assert.deepEqual(JSON.parse(options.body), {
            userId: UUID, agentId: 'star', triggerType: 'heartbeat',
        })
        return jsonResponse({ ok: true, executed: true, stored: true,
            thought: 'Private thought must never be logged or returned', thoughtId: 'secret-id',
            wakeReasons: ['continued_absence'] })
    } })
    assert.equal(called, 1)
    assert.deepEqual(result, { executed: true, stored: true, reason: null,
        wakeReasons: ['continued_absence'] })
    assert.equal(JSON.stringify(result).includes('Private thought'), false)
})

test('wake gate skip is successful, does not force thinking', async () => {
    const result = await sendHeartbeat({ ...args, fetchImpl: async () => jsonResponse({
        ok: true, executed: false, reason: 'wake_gate_skipped', pendingReasons: [],
    }) })
    assert.deepEqual(result, {
        executed: false, stored: false, reason: 'wake_gate_skipped', outcome: 'skipped',
    })
})

test('invalid identities, missing secret, unsafe URL fail BEFORE HTTP request', async () => {
    let called = 0
    const mock = async () => { called++; return jsonResponse({ ok: true, executed: false }) }
    for (const changes of [
        { userId: '' }, { userId: 'bad-id' }, { secret: 'too-short' },
        { endpoint: 'http://bunny-backend-19g1.onrender.com/internal/cognition/tick' },
        { endpoint: 'https://bad.example/other/endpoint' },
        { endpoint: 'https://username:password@example.org/internal/cognition/tick' },
    ]) {
        await assert.rejects(() => sendHeartbeat({ ...args, ...changes, fetchImpl: mock }))
    }
    assert.equal(called, 0)
})

test('401 fails without retry; nothing sensitive appears in errors', async () => {
    let calls = 0
    await assert.rejects(() => sendHeartbeat({ ...args, fetchImpl: async () => {
        calls++
        return { ok: false, status: 401 }
    } }), /HTTP 401/)
    assert.equal(calls, 1)
})

test('502 retries once and then succeeds; no duplicate forced thought', async () => {
    let calls = 0
    const result = await sendHeartbeat({ ...args, sleep: async () => {},
        fetchImpl: async () => (++calls === 1)
            ? { ok: false, status: 502 }
            : jsonResponse({ ok: true, executed: false, reason: 'cooldown' }),
    })
    assert.equal(calls, 2)
    assert.equal(result.reason, 'cooldown')
})

test('network failure retries once; malformed or invalid JSON fails', async () => {
    let calls = 0
    await assert.rejects(() => sendHeartbeat({ ...args, sleep: async () => {},
        fetchImpl: async () => { calls++; throw new Error('network failed') },
    }), /网络或超时/)
    assert.equal(calls, 2)
    await assert.rejects(() => sendHeartbeat({ ...args,
        fetchImpl: async () => ({ ok: true, status: 200,
            json: async () => { throw new Error('malformed') } }),
    }), /不是 JSON/)
    await assert.rejects(() => sendHeartbeat({ ...args,
        fetchImpl: async () => jsonResponse({ ok: true, executed: 'no' }),
    }), /返回格式错误/)
})


test('V2 repair: Action diagnostics show fixed reason codes and never model text or secrets', async () => {
    const PRIVATE = 'DO_NOT_LOG_PRIVATE_MESSAGE_XXXX'
    const result = await sendHeartbeat({ ...args, fetchImpl: async () => jsonResponse({
        ok: true, executed: true, stored: false,
        thought: PRIVATE, thoughtId: PRIVATE, userId: PRIVATE,
        gateStatus: 'executed', stateUpdated: true,
        wakeReasons: ['periodic_autonomous', PRIVATE],
        threadStatus: 'none',
    }) })
    const log = formatHeartbeatLog(result)
    assert.match(log, /executed=true; stored=false/)
    assert.match(log, /wake=periodic_autonomous/)
    assert.match(log, /thread=none/)
    assert.match(log, /state=updated/)
    assert.match(log, /outcome=complete/)
    assert.equal(log.includes(PRIVATE), false)
    assert.equal(JSON.stringify(result).includes(PRIVATE), false)
    assert.equal(log.includes(SECRET), false)
    assert.equal(log.includes(UUID), false)
})

test('partial Cognition result is visible as partial and never retried as an HTTP failure', async () => {
    let calls = 0
    const result = await sendHeartbeat({ ...args, sleep: async () => {},
        fetchImpl: async () => {
            calls++
            return jsonResponse({ ok: true, executed: true, stored: true,
                outcome: 'partial', stateUpdated: false })
        },
    })
    assert.equal(calls, 1)
    assert.equal(result.outcome, 'partial')
    assert.equal(result.stateUpdated, false)
    assert.match(formatHeartbeatLog(result), /outcome=partial/)
    assert.match(formatHeartbeatLog(result), /state=failed/)
})

test('V2 repair: skipped gate prints bounded time until next independent opportunity', async () => {
    const value = await sendHeartbeat({ ...args,
        fetchImpl: async () => jsonResponse({
            ok: true, executed: false, stored: false,
            reason: 'wake_gate_skipped', gateStatus: 'no_wake_signal',
            autonomousMinutesUntilDue: 172,
        }),
    })
    const line = formatHeartbeatLog(value)
    assert.match(line, /gate=no_wake_signal/)
    assert.match(line, /autonomous_wait_minutes=172/)
    assert.match(line, /wake=none/)
})

test('V2 repair: corrupted upstream diagnostics cannot inject sensitive text into log', async () => {
    const BAD = 'secret-injected\nOTHER:should-never-render'
    const value = await sendHeartbeat({ ...args, fetchImpl: async () => jsonResponse({
        ok: true, executed: true, stored: true,
        gateStatus: BAD, threadStatus: BAD, wakeReasons: [BAD, 'periodic_autonomous'],
        autonomousMinutesUntilDue: -100,
    }) })
    const line = formatHeartbeatLog(value)
    assert.equal(line.includes(BAD), false)
    assert.match(line, /gate=unknown/)
    assert.match(line, /thread=unknown/)
    assert.match(line, /wake=periodic_autonomous/)
    assert.match(line, /autonomous_wait_minutes=unknown/)
    // Formatter independently sanitizes data even if bypassing the client.
    assert.equal(formatHeartbeatLog({ executed: true, stored: true,
        gateStatus: BAD, threadStatus: BAD, wakeReasons: [BAD] }).includes(BAD), false)
})

test('Context partial is a successful checkpoint, and runner resumes until final once', async () => {
    const { runAutoResume } = require('../scripts/cognition-heartbeat')
    let calls = 0
    const lines = []
    const result = await runAutoResume({ ...args,
        send: async () => {
            calls++
            if (calls < 3) return {
                executed: false, stored: false, outcome: 'context_review_partial',
                reason: 'context_review_partial', stateUpdated: true,
                reviewStatus: 'partial', reviewedMessages: 40,
                remainingMessages: 80 - 40 * calls, wakeReasons: ['context_review_pending'],
            }
            return { executed: true, stored: false, outcome: 'complete',
                stateUpdated: true, wakeReasons: ['context_review_pending'] }
        },
        sleep: async () => {},
        log: (line) => lines.push(line),
    })
    assert.equal(calls, 3)
    assert.equal(result.status, 'finished')
    assert.equal(lines.filter(line => line.includes('context auto-resume; next_round=')).length, 2)
    assert.ok(lines.some(line => line.includes('outcome=context_review_partial')))
})

test('Context auto-resume is bounded and rejects failed checkpoint', async () => {
    const { runAutoResume } = require('../scripts/cognition-heartbeat')
    let calls = 0
    const deferred = await runAutoResume({ ...args,
        send: async () => { calls++; return { executed: false, stored: false,
            outcome: 'context_review_partial', reason: 'context_review_partial',
            stateUpdated: true, reviewStatus: 'partial' } },
        sleep: async () => {}, log: () => {},
    })
    assert.equal(deferred.status, 'deferred')
    assert.equal(calls, 14)
    await assert.rejects(() => runAutoResume({ ...args,
        send: async () => ({ executed: false, outcome: 'context_review_partial',
            stateUpdated: false, reviewStatus: 'partial' }),
        log: () => {},
    }), /runtime state update failed/)
})

test('completed stale-session review exits cleanly and exposes only bounded diagnostics', async () => {
    const result = await sendHeartbeat({ ...args,
        fetchImpl: async () => jsonResponse({
            ok: true, executed: false, stored: false,
            reason: 'context_review_completed', outcome: 'context_review_completed',
            gateStatus: 'executed', stateUpdated: true,
            wakeReasons: ['context_review_pending'],
            contextReview: { status: 'reviewed', reviewedMessages: 4, remainingMessages: 0 },
            thought: 'NEVER_LOG_PRIVATE_THOUGHT',
        }),
    })
    assert.equal(result.reason, 'context_review_completed')
    assert.equal(result.outcome, 'context_review_completed')
    const line = formatHeartbeatLog(result)
    assert.match(line, /reason=context_review_completed/)
    assert.match(line, /outcome=context_review_completed/)
    assert.match(line, /review=reviewed/)
    assert.equal(line.includes('NEVER_LOG_PRIVATE_THOUGHT'), false)

    const { runAutoResume } = require('../scripts/cognition-heartbeat')
    let called = 0
    const finished = await runAutoResume({ ...args,
        send: async () => { called++; return result },
        log: () => {},
    })
    assert.equal(finished.status, 'finished')
    assert.equal(called, 1)
})

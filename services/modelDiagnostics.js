'use strict'
const crypto = require('node:crypto')
const chars = v => typeof v === 'string' ? v.length : 0
const safeId = v => typeof v === 'string' && /^[a-zA-Z0-9_.:/-]{1,120}$/.test(v) ? v : null
const count = v => Number.isSafeInteger(v) && v >= 0 ? v : null
const mode = env => ['summary','debug'].includes(env.MODEL_DIAGNOSTICS) ? env.MODEL_DIAGNOSTICS : 'off'
let windowStart = 0, used = 0
function beginChatDiagnostics({settings, memorySummary, history, characterLore, storyLore, cleanMessage, modelInput, sections}, env = process.env) {
    const level = mode(env)
    if (level === 'off') return null
    const now = Date.now()
    if (now - windowStart >= 60000) { windowStart = now; used = 0 }
    // Bound output per process; reserve up to two attempt records per chat.
    if (used >= (level === 'debug' ? 10 : 2)) return null
    used++
    const id = crypto.randomUUID()
    const context = {}
    for (const [key, value] of Object.entries({
        system: settings?.system_prompt, character: settings?.character_context,
        memory: memorySummary, characterLore, storyLore, currentMessage: cleanMessage
    })) {
        const text = typeof value === 'string' ? value.trim() : ''
        context[key] = { chars: chars(text), inInput: text.length > 0 && modelInput.includes(text) }
    }
    const rows = Array.isArray(history) ? history : []
    const historyText = rows.map(x => `${x.role === 'user' ? '用户' : '助手'}：${x.content}`).join('\n')
    context.history = { count: rows.length, chars: chars(historyText),
        inInput: !!historyText && modelInput.includes(historyText),
        lastRole: rows.at(-1)?.role === 'user' ? 'user' : rows.at(-1)?.role === 'assistant' ? 'assistant' : null,
        lastUserMatches: rows.filter(x => x.role === 'user').at(-1)?.content === cleanMessage }
    return { id, level, context, sectionChars: sections.map(chars) }
}
function requestSummary(request) {
    return { model: safeId(request.model), inputType: typeof request.input,
        inputChars: chars(request.input), inputBytes: typeof request.input === 'string' ? Buffer.byteLength(request.input) : null,
        reasoningEffort: safeId(request.reasoning?.effort), stream: request.stream === true }
}
function responseSummary(response) {
    const u = response?.usage
    return { model: safeId(response?.model), status: safeId(response?.status),
        inputTokens: count(u?.input_tokens), outputTokens: count(u?.output_tokens),
        cachedTokens: count(u?.input_tokens_details?.cached_tokens),
        reasoningTokens: count(u?.output_tokens_details?.reasoning_tokens),
        outputChars: chars(response?.output_text) }
}
function logAttempt(diag, request, response, error, attempt, elapsedMs, logger = console.info) {
    if (!diag) return
    try {
        const record = { id: diag.id, attempt, elapsedMs, outcome: error ? 'error' : 'ok',
            request: requestSummary(request), response: responseSummary(response),
            context: diag.context }
        if (error) record.error = { status: count(error.status), code: safeId(error.code), name: safeId(error.name) }
        if (diag.level === 'debug') {
            record.sectionChars = diag.sectionChars
            record.requestKeys = Object.keys(request).filter(k => ['model','input','reasoning','stream','max_output_tokens','temperature','top_p','store'].includes(k))
        }
        logger('[model-diagnostics] ' + JSON.stringify(record))
    } catch (_) { /* diagnostics must never break chat */ }
}
module.exports = { beginChatDiagnostics, logAttempt, requestSummary, responseSummary, safeId, count }

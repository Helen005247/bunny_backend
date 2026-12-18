'use strict'

const { getChatModel } = require('./modelConfig')
const { allowedModels } = require('./modelTrial')
const { safeId } = require('./modelDiagnostics')

const TABLE = 'formal_chat_model_preferences'
const candidatePattern = /^gpt-6\.1(?:[-.][a-zA-Z0-9]+)*$/
const fail = (status, code) => Object.assign(new Error(code), { status, code, isFormalModelError: true })

function createFormalChatModelService({ db, resolveIdentity, env = process.env, logger = console.info, storageTimeoutMs = 8000 }) {
    const enabled = () => env.FORMAL_CHAT_SWITCH_ENABLED === 'true'
    const base = () => getChatModel('text', env)
    const candidates = () => allowedModels(env).filter(model => candidatePattern.test(model) && model !== base())
    function isStar(userId) {
        try { return resolveIdentity(userId).agentId === 'star' } catch { return false }
    }
    function authorize(userId) {
        if (!isStar(userId)) throw fail(403, 'FORMAL_MODEL_FORBIDDEN')
    }
    function log(event, fields) {
        try { logger('[formal-chat-model] ' + JSON.stringify({ event, ...fields })) } catch {}
    }
    async function bounded(work) {
        const controller = new AbortController()
        let timer
        try {
            return await Promise.race([
                Promise.resolve().then(() => work(controller.signal)),
                new Promise((_, reject) => {
                    timer = setTimeout(() => {
                        reject(fail(503, 'FORMAL_MODEL_STORAGE_UNAVAILABLE'))
                        controller.abort()
                    }, storageTimeoutMs)
                }),
            ])
        } finally { clearTimeout(timer) }
    }
    const abortable = (query, signal) => query.abortSignal(signal)
    async function read(userId) {
        try {
            const { data, error } = await bounded(signal => abortable(db.from(TABLE).select('model,revision')
                .eq('user_id', userId), signal).maybeSingle())
            if (error) throw error
            if (!data) return { model:null, revision:0 }
            if (!Number.isSafeInteger(data.revision) || data.revision < 1 ||
                (data.model !== null && typeof data.model !== 'string')) throw new Error('invalid_preference')
            return data
        } catch {
            throw fail(503, 'FORMAL_MODEL_STORAGE_UNAVAILABLE')
        }
    }
    function view({model:choice, revision}) {
        const options = candidates()
        const blocked = choice !== null && !options.includes(choice)
        return { enabled: true, default_model: base(), candidate_models: options,
            selected_model: choice, revision, effective_model: blocked ? null : choice ?? base(),
            blocked }
    }
    async function status(userId) {
        authorize(userId)
        if (!enabled()) return { enabled: false, default_model: base(), effective_model: base(),
            candidate_models: [], selected_model: null, revision:0, blocked: false }
        return view(await read(userId))
    }
    async function update(userId, body) {
        authorize(userId)
        if (!enabled()) throw fail(409, 'FORMAL_MODEL_DISABLED')
        if (!body || !Object.hasOwn(body, 'model') || body.confirm !== true)
            throw fail(400, 'FORMAL_MODEL_CONFIRM_REQUIRED')
        const choice = body.model
        const expected = body.expected_revision
        if (!Number.isSafeInteger(expected) || expected < 0 || expected >= 2147483647)
            throw fail(400, 'FORMAL_MODEL_CONFIRM_REQUIRED')
        if (choice !== null && !candidates().includes(choice)) throw fail(400, 'FORMAL_MODEL_NOT_ALLOWED')
        const revision = expected + 1
        try {
            // Compare-and-set: a delayed/replayed request may never overwrite a
            // preference saved by a different device since confirmation.
            const result = await bounded(signal => {
                const table = db.from(TABLE)
                return expected === 0
                    ? abortable(table.insert({user_id:userId, model:choice, revision}).select('model,revision'), signal).single()
                    : abortable(table.update({model:choice, revision}).eq('user_id',userId).eq('revision',expected)
                        .select('model,revision'), signal).maybeSingle()
            })
            if (result.error?.code === '23505' || (!result.error && !result.data))
                throw fail(409, 'FORMAL_MODEL_CONFLICT')
            if (result.error || result.data.model !== choice || result.data.revision !== revision)
                throw new Error('write_not_confirmed')
        } catch (error) {
            if (error?.isFormalModelError) throw error
            throw fail(503, 'FORMAL_MODEL_STORAGE_UNAVAILABLE')
        }
        log('selection_saved', { model: safeId(choice ?? base()), mode: choice === null ? 'default' : 'candidate' })
        return view({model:choice, revision})
    }
    async function forChat(userId, channel) {
        // No new DB dependency for voice, other agents, or when explicitly disabled.
        if (channel !== 'text' || !enabled() || !isStar(userId)) return getChatModel(channel, env)
        const preference = await read(userId)
        const current = view(preference)
        // Never silently substitute a different model for a persisted selection.
        if (current.blocked) throw fail(409, 'FORMAL_MODEL_NOT_ALLOWED')
        log('request_selected', { model: safeId(current.effective_model), mode: preference.model === null ? 'default' : 'candidate' })
        return current.effective_model
    }
    function reportResponse(userId, channel, requested, response) {
        if (channel === 'text' && enabled() && isStar(userId))
            log('response_received', { requested_model: safeId(requested), reported_model: safeId(response?.model) })
    }
    return { status, update, forChat, reportResponse }
}

module.exports = { createFormalChatModelService, TABLE }

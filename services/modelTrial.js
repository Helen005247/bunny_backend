'use strict'
const { randomUUID } = require('node:crypto')
const { traceId, logTrial } = require('./modelTrialTrace')
const { safeId, requestSummary, responseSummary } = require('./modelDiagnostics')

const EFFORTS = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh']
const TABLES = new Set(['sessions','settings','messages','memories','character_lore','lore_chunks',
    'milestones','image_records','visual_identity','agent_thought_threads','agent_diary','user_diary','diary_annotations_v35'])
const READ_METHODS = ['eq','neq','in','order','limit','range','maybeSingle','single','gte','lte','gt','lt','not','is','ilike','contains']
// Expose only SELECT and read filters, never the original query builder,
// RPC, storage or mutations. Every private table is scoped before returning.
function createTrialReadOnlyDb(db, userId) {
    function wrap(query) {
        const result = { then: (resolve, reject) => Promise.resolve(query).then(resolve, reject) }
        for (const method of READ_METHODS) if (typeof query[method] === 'function') {
            result[method] = (...args) => wrap(query[method](...args))
        }
        return Object.freeze(result)
    }
    return Object.freeze({ from(table) {
        if (!TABLES.has(table)) throw new Error('trial_table_not_allowed')
        return Object.freeze({ select(fields) {
            let query = db.from(table).select(fields)
            if (table !== 'lore_chunks') query = query.eq('user_id',userId)
            if (table === 'agent_diary' || table === 'user_diary') query = query.eq('visibility','shared')
            return wrap(query)
        } })
    } })
}
function trialError(status, code) {
    return Object.assign(new Error(code), { status, code, isTrialError: true })
}
function allowedModels(env = process.env) {
    return [...new Set(String(env.MODEL_TRIAL_MODELS || '').split(',').map(x=>x.trim()).filter(x=>safeId(x)))]
}
function createModelTrialService({ resolveIdentity, loadBase, buildContext, callModel,
    env = process.env, now = Date.now, ttlMs = 2 * 60 * 60 * 1000,
    contextTimeoutMs = 45_000, modelTimeoutMs = 125_000, logger = console.info } = {}) {
    const trials = new Map(), busyOwners = new Set()
    const MAX_TRIALS = 20, MAX_OWNER = 8, MAX_TURNS = 100, MAX_CHARS = 8000
    const MAX_STORED_CHARS = 1_000_000, MAX_INPUT_CHARS = 2_000_000
    // A read-only context operation may continue in the background after its
    // deadline, but it cannot reach the model call or commit a trial message.
    async function bounded(work, ms, code) {
        const controller = new AbortController()
        let timer
        try {
            return await Promise.race([
                Promise.resolve().then(() => work(controller.signal)),
                new Promise((_,reject) => {
                    timer = setTimeout(() => {
                        reject(trialError(504,code))
                        controller.abort()
                    },ms)
                }),
            ])
        } finally { clearTimeout(timer) }
    }
    function sweep() {
        for (const [id,t] of trials) if (!t.busy && now() - t.touchedAt >= ttlMs) trials.delete(id)
    }
    // Purge expired branches even when no further requests arrive. Unref so
    // the process and offline tests can exit normally.
    const sweepTimer = setInterval(sweep, Math.min(ttlMs, 60_000))
    sweepTimer.unref()
    function authorize(userId) {
        const models = allowedModels(env)
        if (!models.length) throw trialError(503,'TRIAL_DISABLED')
        let identity
        try { identity = resolveIdentity(userId) } catch (_) { throw trialError(403,'TRIAL_FORBIDDEN') }
        if (identity.agentId !== 'star') throw trialError(403,'TRIAL_FORBIDDEN')
        return { identity, models }
    }
    function find(userId,id) {
        sweep()
        const t = trials.get(id)
        if (!t || t.userId !== userId) throw trialError(404,'TRIAL_NOT_FOUND')
        return t
    }
    function view(t) {
        return { id:t.id, session_id:t.sessionId, model:t.model, effort:t.effort,
            anchor:t.anchor, messages:t.messages.map(row=>({...row})),
            busy:t.busy, request_state:t.requestState || null,
            last_diagnostics:t.lastDiagnostics || null, expires_at:new Date(t.touchedAt+ttlMs).toISOString() }
    }
    function config(userId) {
        const {models} = authorize(userId)
        return {models, efforts:EFFORTS.slice(), ephemeral:true, ttl_ms:ttlMs}
    }
    async function start(userId,{session_id,model,effort=''} = {}, meta = {}) {
        const {models,identity} = authorize(userId)
        if (!Number.isSafeInteger(session_id) || session_id <= 0) throw trialError(400,'INVALID_SESSION')
        if (!models.includes(model)) throw trialError(400,'MODEL_NOT_ALLOWED')
        if (!EFFORTS.includes(effort)) throw trialError(400,'INVALID_EFFORT')
        sweep()
        if (busyOwners.has(userId)) throw trialError(409,'TRIAL_BUSY')
        if (trials.size >= MAX_TRIALS || [...trials.values()].filter(t=>t.userId===userId).length >= MAX_OWNER)
            throw trialError(409,'TRIAL_LIMIT')
        busyOwners.add(userId)
        try {
            const base = await bounded(() => loadBase({userId,sessionId:session_id,identity}), contextTimeoutMs, 'TRIAL_CONTEXT_TIMEOUT')
            if (!base) throw trialError(404,'SESSION_NOT_FOUND')
            if (!Number.isSafeInteger(base.historyLimit) || base.historyLimit < 2 || base.historyLimit > 2000)
                throw trialError(400,'TRIAL_HISTORY_LIMIT')
            const history = base.history.map(row=>({id:row.id,role:row.role,content:row.content,created_at:row.created_at}))
            if (history.reduce((n,row)=>n+String(row.content||'').length,0)>MAX_STORED_CHARS)
                throw trialError(400,'TRIAL_CONTEXT_TOO_LARGE')
            // Recheck global limit after asynchronous loads.
            if (trials.size >= MAX_TRIALS) throw trialError(409,'TRIAL_LIMIT')
            const t = {id:randomUUID(),userId,sessionId:session_id,identity,model,effort,
                anchor:{message_id:history.at(-1)?.id??null,created_at:history.at(-1)?.created_at??null},
                baseHistory:history,historyLimit:base.historyLimit,messages:[],busy:false,touchedAt:now(), abandoned:new Set()}
            trials.set(t.id,t)
            return view(t)
        } finally { busyOwners.delete(userId) }
    }
    function list(userId) {
        authorize(userId); sweep()
        return [...trials.values()].filter(t=>t.userId===userId).map(view)
    }
    function get(userId,id) { authorize(userId); return view(find(userId,id)) }
    function discard(userId,id) {
        authorize(userId); const t=find(userId,id)
        if(t.busy) throw trialError(409,'TRIAL_BUSY')
        trials.delete(id)
        return {discarded:true}
    }
    // Mark an unresolved, idle request as abandoned atomically. A delayed POST
    // carrying that ID cannot subsequently call the model; a completed pair stays.
    function abandon(userId,id,request_id) {
        authorize(userId); const t=find(userId,id)
        if(typeof request_id!=='string'||!/^[a-zA-Z0-9_-]{8,100}$/.test(request_id)) throw trialError(400,'INVALID_REQUEST_ID')
        if(t.messages.some(row=>row.role==='user'&&row.request_id===request_id))
            return {trial:view(t),committed:true}
        if(t.busy) throw trialError(409,'TRIAL_BUSY')
        if(!t.abandoned.has(request_id)&&t.abandoned.size>=MAX_TURNS*2) throw trialError(409,'TRIAL_TURN_LIMIT')
        t.abandoned.add(request_id)
        t.touchedAt=now()
        return {trial:view(t),committed:false}
    }
    async function chat(userId,id,{message,request_id} = {}, meta = {}) {
        const {models}=authorize(userId), t=find(userId,id)
        if (!models.includes(t.model)) throw trialError(400,'MODEL_NOT_ALLOWED')
        if(typeof message!=='string'||!message.trim()||message.length>MAX_CHARS) throw trialError(400,'INVALID_MESSAGE')
        if(typeof request_id!=='string'||!/^[a-zA-Z0-9_-]{8,100}$/.test(request_id)) throw trialError(400,'INVALID_REQUEST_ID')
        const clean=message.trim()
        const trace=traceId(meta.traceId)
        // A client can recover a lost HTTP response without a second paid call.
        const existing=t.messages.findIndex(row=>row.role==='user'&&row.request_id===request_id)
        if(existing>=0){
            if(t.messages[existing].content!==clean) throw trialError(409,'REQUEST_ID_CONFLICT')
            logTrial(trace,'recovered',{model:safeId(t.model)},logger)
            return {trial:view(t),user_message:{...t.messages[existing]},assistant_message:{...t.messages[existing+1]},recovered:true,
                ...(t.lastDiagnostics?.request_id===request_id?{diagnostics:t.lastDiagnostics.diagnostics}:{})}
        }
        if(t.abandoned.has(request_id)) throw trialError(409,'REQUEST_ABANDONED')
        if(t.busy||busyOwners.has(userId)) throw trialError(409,'TRIAL_BUSY')
        if(t.messages.length>=MAX_TURNS*2) throw trialError(409,'TRIAL_TURN_LIMIT')
        t.busy=true; busyOwners.add(userId)
        const startedOverall=now()
        let phase='context'
        const state=(status,code=null)=>{t.requestState={request_id,trace_id:trace,status,phase,code,elapsed_ms:Math.max(0,now()-startedOverall)}}
        state('running')
        logTrial(trace,'context_start',{model:safeId(t.model)},logger)
        try {
            const row={id:randomUUID(),role:'user',content:clean,created_at:new Date(now()).toISOString(),request_id}
            const history=[...t.baseHistory,...t.messages,row].slice(-t.historyLimit)
            const context=await bounded(() => buildContext({userId,sessionId:t.sessionId,identity:t.identity,history,userMessage:row}), contextTimeoutMs, 'TRIAL_CONTEXT_TIMEOUT')
            if(typeof context.modelInput!=='string'||!context.modelInput||context.modelInput.length>MAX_INPUT_CHARS)
                throw trialError(400,'TRIAL_CONTEXT_TOO_LARGE')
            const request={model:t.model,input:context.modelInput}
            if(t.effort) request.reasoning={effort:t.effort}
            const started=now()
            phase='model'; state('running')
            logTrial(trace,'model_start',{request:requestSummary(request),context_ms:Math.max(0,started-startedOverall)},logger)
            let response
            try { response=await bounded(signal => callModel(request,{signal}), modelTimeoutMs, 'MODEL_TIMEOUT') } catch(error) {
                if(error?.isTrialError) throw error
                if(error?.name==='APIConnectionTimeoutError') throw trialError(504,'MODEL_TIMEOUT')
                const status=Number(error?.status)
                throw trialError(status===429?429:status===503?503:502,status===429?'MODEL_RATE_LIMITED':status===503?'MODEL_UNAVAILABLE':'MODEL_CALL_FAILED')
            }
            const reply=typeof response?.output_text==='string'?response.output_text.trim():''
            if(!reply) throw trialError(502,'EMPTY_MODEL_REPLY')
            if(t.messages.reduce((n,r)=>n+r.content.length,0)+clean.length+reply.length>MAX_STORED_CHARS)
                throw trialError(409,'TRIAL_STORAGE_LIMIT')
            const assistant={id:randomUUID(),role:'assistant',content:reply,created_at:new Date(now()).toISOString()}
            // Commit a complete pair only after success. Never touch the formal DB.
            const diagnostics={request:requestSummary(request),response:responseSummary(response),elapsed_ms:now()-started,trace_id:trace}
            t.messages.push(row,assistant)
            t.lastDiagnostics={request_id,diagnostics}
            state('completed')
            logTrial(trace,'model_completed',{...diagnostics,total_ms:Math.max(0,now()-startedOverall)},logger)
            t.busy=false; t.touchedAt=now()
            return {trial:view(t),user_message:{...row},assistant_message:{...assistant},
                diagnostics}
        } catch(error) {
            const code=error?.isTrialError?error.code:'TRIAL_INTERNAL_ERROR'
            state('failed',code)
            logTrial(trace,'failed',{phase,code,elapsed_ms:Math.max(0,now()-startedOverall)},logger)
            throw error
        } finally { t.busy=false; busyOwners.delete(userId); t.touchedAt=now() }
    }
    return {config,start,list,get,discard,chat,abandon}
}
module.exports={createModelTrialService,createTrialReadOnlyDb,trialError,allowedModels}

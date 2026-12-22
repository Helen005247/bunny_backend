'use strict'
const {test} = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const {createFormalChatModelService,TABLE} = require('../services/formalChatModel')
const STAR = 'star-user', GUAI = 'guai-user'
const OLD = 'provider/old', NEW = 'gpt-6.1-sol'
function fixture() {
    const rows = new Map(), calls = [], logs = []
    let broken = false
    const env = {CHAT_MODEL:OLD, FORMAL_CHAT_SWITCH_ENABLED:'true', MODEL_TRIAL_MODELS:NEW+',gpt-6.1-sol-high,gpt-6.2-sol,custom', VOICE_CHAT_MODEL:'voice'}
    const db = {from(table) {
        assert.equal(table,TABLE)
        const filters = {}
        let operation = 'read', values
        const query = {
            select(fields) { assert.equal(fields,'model,revision'); return this },
            eq(key,val) { filters[key]=val; return this },
            abortSignal(signal) { assert.ok(signal instanceof AbortSignal); return this },
            insert(row) { operation='insert'; values=row; return this },
            update(row) { operation='update'; values=row; return this },
            single: async () => finish(),
            maybeSingle: async () => finish(),
        }
        function finish() {
            calls.push({operation,filters:{...filters},values})
            if (broken) return {error:{code:'XX000',message:'private data'}}
            const id = operation==='insert' ? values.user_id : filters.user_id
            assert.equal(typeof id,'string')
            const old = rows.get(id)
            if (operation==='read') return {data:old||null,error:null}
            if (operation==='insert' && old) return {error:{code:'23505'}}
            if (operation==='update' && (!old || filters.revision!==old.revision)) return {data:null,error:null}
            const row = {model:values.model,revision:values.revision}
            rows.set(id,row)
            return {data:row,error:null}
        }
        return query
    }}
    const service = () => createFormalChatModelService({db,env,resolveIdentity:id=>{
        if(id===STAR) return {agentId:'star'}
        if(id===GUAI) return {agentId:'guai'}
        throw Error('not mapped')
    }, logger:line=>logs.push(line)})
    return {service,env,rows,calls,logs,breakStorage:()=>broken=true}
}
const choose = (model, expected_revision=0) => ({model,expected_revision,confirm:true})
test('startup defaults to original, only 6.1 candidates from server trial allowlist; no database write',async()=>{
    const f=fixture(), s=f.service()
    const status=await s.status(STAR)
    assert.deepEqual(status,{enabled:true,default_model:OLD,candidate_models:[NEW,'gpt-6.1-sol-high'],selected_model:null,revision:0,effective_model:OLD,blocked:false})
    assert.equal(await s.forChat(STAR,'text'),OLD)
    assert.equal(f.rows.size,0)
    assert.ok(f.calls.every(c=>c.operation==='read'))
})
test('explicit confirmed switch persists across service restart and rollback restores original model',async()=>{
    const f=fixture(), s=f.service()
    assert.equal((await s.update(STAR,choose(NEW))).revision,1)
    const restarted=f.service()
    assert.equal(await restarted.forChat(STAR,'text'),NEW)
    assert.equal((await restarted.status(STAR)).effective_model,NEW)
    assert.equal((await restarted.update(STAR,choose(null,1))).effective_model,OLD)
    assert.equal(await f.service().forChat(STAR,'text'),OLD)
    assert.deepEqual(f.rows.get(STAR),{model:null,revision:2})
})
test('voice, other agents, disabled feature retain configured model with no new DB dependency',async()=>{
    const f=fixture(), s=f.service()
    await s.update(STAR,choose(NEW))
    f.calls.length=0; f.breakStorage()
    assert.equal(await s.forChat(STAR,'voice'),'voice')
    assert.equal(await s.forChat(GUAI,'text'),OLD)
    f.env.FORMAL_CHAT_SWITCH_ENABLED='false'
    assert.equal(await s.forChat(STAR,'text'),OLD)
    assert.equal((await s.status(STAR)).enabled,false)
    await assert.rejects(s.update(STAR,choose(null,1)),{code:'FORMAL_MODEL_DISABLED'})
    assert.equal(f.calls.length,0)
})
test('only authenticated star identity can manage its own setting; body user_id is ignored',async()=>{
    const f=fixture(), s=f.service()
    await assert.rejects(s.status(GUAI),{code:'FORMAL_MODEL_FORBIDDEN'})
    await assert.rejects(s.update(GUAI,choose(NEW)),{code:'FORMAL_MODEL_FORBIDDEN'})
    await assert.rejects(s.status('unknown'),{code:'FORMAL_MODEL_FORBIDDEN'})
    assert.equal(f.calls.length,0)
    await s.update(STAR,{...choose(NEW),user_id:GUAI})
    assert.equal(f.rows.has(GUAI),false)
})
test('invalid model, unconfirmed or malformed writes rejected before storage',async()=>{
    const f=fixture(), s=f.service()
    for(const model of ['gpt-6.2-sol','custom','gpt-6.1-unknown',{},'']) await assert.rejects(s.update(STAR,choose(model)),{code:'FORMAL_MODEL_NOT_ALLOWED'})
    for(const body of [{model:NEW},{model:NEW,confirm:true},{confirm:true,expected_revision:0},choose(NEW,-1)]) await assert.rejects(s.update(STAR,body),{code:'FORMAL_MODEL_CONFIRM_REQUIRED'})
    assert.equal(f.calls.length,0)
})
test('stale or replayed switching cannot overwrite a confirmed newer choice',async()=>{
    const f=fixture(), s=f.service()
    await s.update(STAR,choose(NEW))
    await assert.rejects(s.update(STAR,choose(null,0)),{code:'FORMAL_MODEL_CONFLICT'})
    await s.update(STAR,choose(null,1))
    await assert.rejects(s.update(STAR,choose(NEW,1)),{code:'FORMAL_MODEL_CONFLICT'})
    assert.equal(await s.forChat(STAR,'text'),OLD)
})
test('missing allowed model blocks selection without silent fallback; rollback always available',async()=>{
    const f=fixture(), s=f.service()
    await s.update(STAR,choose(NEW))
    f.env.MODEL_TRIAL_MODELS=''
    assert.equal((await s.status(STAR)).blocked,true)
    await assert.rejects(s.forChat(STAR,'text'),{code:'FORMAL_MODEL_NOT_ALLOWED'})
    await s.update(STAR,choose(null,1))
    assert.equal(await s.forChat(STAR,'text'),OLD)
})
test('storage failure is explicit and logs contain no account ID, private text or exception',async()=>{
    const f=fixture(), s=f.service()
    await s.update(STAR,choose(NEW))
    await s.forChat(STAR,'text')
    s.reportResponse(STAR,'text',NEW,{model:NEW,output_text:'private words'})
    f.breakStorage()
    await assert.rejects(s.status(STAR),{code:'FORMAL_MODEL_STORAGE_UNAVAILABLE'})
    await assert.rejects(s.update(STAR,choose(null,1)),{code:'FORMAL_MODEL_STORAGE_UNAVAILABLE'})
    await assert.rejects(s.forChat(STAR,'text'),{code:'FORMAL_MODEL_STORAGE_UNAVAILABLE'})
    const logs=f.logs.join('\n')
    assert.match(logs,/response_received/)
    for(const secret of [STAR,'private words','private data']) assert.ok(!logs.includes(secret))
})
test('configured original is honored and no new background configuration is needed',async()=>{
    const f=fixture(), s=f.service()
    f.env.CHAT_MODEL='provider/old'
    assert.equal(await s.forChat(STAR,'text'),'provider/old')
    await s.update(STAR,choose(NEW))
    await s.update(STAR,choose(null,1))
    assert.equal(await s.forChat(STAR,'text'),'provider/old')
})
test('production wiring pins before message writes, keeps retries on same model and isolates endpoint',()=>{
    const read = file=>fs.readFileSync(path.join(__dirname,'..',file),'utf8')
    const server=read('server.js'), route=read('routes/formalChatModel.js'), sql=read('sql/formal_chat_model_m3.sql')
    const chat=server.slice(server.indexOf("app.post(\n    '/api/chat'"))
    const pin = chat.indexOf('formalChatModelService.forChat(req.userId, messageChannel)')
    const firstWrite = chat.indexOf('.insert([')
    assert.ok(pin >= 0 && firstWrite > pin)
    assert.equal((chat.match(/model:\s*selectedChatModel/g)||[]).length,3)
    assert.match(server,/app.use\('\/api\/formal-chat-model', createFormalChatModelRouter\(\{ service: formalChatModelService, requireAuth \}\)\)/)
    assert.match(route,/router.use\(requireAuth\)/)
    assert.match(route,/service.update\(req.userId, req.body\)/)
    assert.match(route,/no-store/)
    assert.match(sql,/ENABLE ROW LEVEL SECURITY/)
    assert.match(sql,/REVOKE ALL.*FROM PUBLIC, anon, authenticated/)
    assert.ok(!/ALTER TABLE public\.(settings|messages|memories)\b/.test(sql))
})
test('HTTP route requires verified identity and returns sanitized status, conflict and no-store',async t=>{
    const express=require('express')
    const createRouter=require('../routes/formalChatModel')
    const f=fixture(), app=express()
    app.use(express.json())
    app.use('/api/formal-chat-model',createRouter({service:f.service(),requireAuth:(req,res,next)=>{
        const token=req.get('Authorization')
        if(!token) return res.status(401).json({ok:false})
        req.userId=token==='Bearer star' ? STAR : GUAI
        next()
    }}))
    const server=app.listen(0,'127.0.0.1')
    t.after(()=>new Promise(resolve=>server.close(resolve)))
    await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject)})
    const url='http://127.0.0.1:'+server.address().port+'/api/formal-chat-model'
    const send=(method,token,body)=>fetch(url,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})})
    assert.equal((await send('GET')).status,401)
    assert.equal((await send('GET','guai')).status,403)
    const read=await send('GET','star')
    assert.equal(read.headers.get('cache-control'),'no-store')
    assert.equal((await read.json()).effective_model,OLD)
    const switched=await send('PUT','star',choose(NEW))
    assert.equal(switched.status,200)
    assert.equal((await switched.json()).effective_model,NEW)
    const conflict=await send('PUT','star',choose(null))
    assert.equal(conflict.status,409)
    assert.deepEqual(await conflict.json(),{ok:false,code:'FORMAL_MODEL_CONFLICT'})
    f.breakStorage()
    const storage=await send('GET','star')
    assert.equal(storage.status,503)
    assert.deepEqual(await storage.json(),{ok:false,code:'FORMAL_MODEL_STORAGE_UNAVAILABLE'})
})

test('storage deadline releases formal text request instead of waiting indefinitely',async()=>{
    let signal
    const q={select(){return this},eq(){return this},abortSignal(s){signal=s;return this},maybeSingle(){return new Promise(()=>{})}}
    const service=createFormalChatModelService({db:{from:()=>q},env:{FORMAL_CHAT_SWITCH_ENABLED:'true'},
        resolveIdentity:()=>({agentId:'star'}),storageTimeoutMs:5})
    await assert.rejects(service.forChat(STAR,'text'),{code:'FORMAL_MODEL_STORAGE_UNAVAILABLE'})
    assert.equal(signal.aborted,true)
})

test('6.1 default with switch disabled bypasses a previously stored candidate without DB reads', async()=>{
    const f=fixture(), s=f.service()
    await s.update(STAR,choose(NEW))
    f.env.CHAT_MODEL=NEW
    f.env.FORMAL_CHAT_SWITCH_ENABLED='false'
    f.calls.length=0
    f.breakStorage()
    assert.equal(await s.forChat(STAR,'text'),NEW)
    const status=await s.status(STAR)
    assert.equal(status.default_model,NEW)
    assert.equal(status.effective_model,NEW)
    assert.equal(status.enabled,false)
    assert.equal(f.calls.length,0)
})

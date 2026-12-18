'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const {createModelTrialService,createTrialReadOnlyDb}=require('../services/modelTrial')
const Module=require('node:module')
const originalLoad=Module._load
let createChatVisualRecallService
try {
    Module._load=function(request,...args){if(request==='openai')return class FakeOpenAI{};return originalLoad.call(this,request,...args)}
    ;({createChatVisualRecallService}=require('../services/images/chatVisualRecallService'))
} finally {Module._load=originalLoad}
const source=fs.readFileSync(path.join(__dirname,'../server.js'),'utf8')
const USER='user-a', OTHER='user-b'
function fixture(overrides={}){
    const calls=[], contexts=[]
    let time=Date.parse('2026-12-17T12:00:00Z')
    const base=[{id:10,role:'user',content:'正式历史',created_at:new Date(time-1000).toISOString()}]
    const env={MODEL_TRIAL_MODELS:'old,provider/new-xhigh'}
    const service=createModelTrialService({
        env,now:()=>time,ttlMs:10000,logger:()=>{},
        resolveIdentity:userId=>({agentId:'star',agentKey:'xingxing',userId}),
        loadBase:async({userId,sessionId})=>userId===USER&&sessionId===7?{history:base,historyLimit:4}:null,
        buildContext:async input=>{contexts.push(input);return {modelInput:input.history.map(r=>r.role+':'+r.content).join('\n')}},
        callModel:async request=>{calls.push(request);return {model:request.model,output_text:'候选回复',usage:{input_tokens:100}}},
        ...overrides,
    })
    const start=options=>service.start(USER,{session_id:7,model:'old',...options})
    const send=(id,message,request_id='request_01')=>service.chat(USER,id,{message,request_id})
    return {service,start,send,calls,contexts,env,base,advance:ms=>time+=ms}
}
test('disabled by default and restricted to server-resolved Star; invalid model/effort/session rejected',async()=>{
    let f=fixture({env:{}})
    assert.throws(()=>f.service.config(USER),{code:'TRIAL_DISABLED'})
    f=fixture({resolveIdentity:()=>({agentId:'guai'})})
    assert.throws(()=>f.service.config(USER),{code:'TRIAL_FORBIDDEN'})
    f=fixture()
    await assert.rejects(f.start({model:'not-approved'}),{code:'MODEL_NOT_ALLOWED'})
    await assert.rejects(f.start({effort:'nonsense'}),{code:'INVALID_EFFORT'})
    await assert.rejects(f.start({session_id:8}),{code:'SESSION_NOT_FOUND'})
    await assert.rejects(f.start({session_id:'7'}),{code:'INVALID_SESSION'})
})
test('fixed formal anchor, exact model IDs, per-model independent evolving conversation; defaults omit reasoning',async()=>{
    const f=fixture()
    const a=await f.start(), b=await f.start({model:'provider/new-xhigh',effort:'high'})
    assert.equal(a.anchor.message_id,10)
    f.base[0].content='正式聊天随后变化'
    let result=await f.send(a.id,'狐狸第一句')
    assert.equal(result.trial.busy,false)
    assert.equal(result.diagnostics.response.inputTokens,100)
    await f.send(a.id,'狐狸第二句','request_02')
    await f.send(b.id,'另一条分支')
    assert.match(f.calls[0].input,/正式历史/)
    assert.doesNotMatch(f.calls[0].input,/随后变化/)
    assert.match(f.calls[1].input,/user:狐狸第一句\nassistant:候选回复\nuser:狐狸第二句/)
    assert.doesNotMatch(f.calls[2].input,/狐狸第一句/)
    assert.equal(f.calls[0].model,'old')
    assert.equal(Object.hasOwn(f.calls[0],'reasoning'),false)
    assert.equal(f.calls[2].model,'provider/new-xhigh')
    assert.deepEqual(f.calls[2].reasoning,{effort:'high'})
    await f.send(a.id,'第三句','request_03')
    assert.equal(f.contexts[3].history.length,4)
    assert.equal(f.contexts[3].history.at(-1).role,'user')
    assert.equal(f.service.get(USER,a.id).messages.length,6)
})
test('cross-user read/send/delete rejected, no raw base history in response',async()=>{
    const f=fixture(), a=await f.start()
    assert.equal(Object.hasOwn(a,'baseHistory'),false)
    assert.deepEqual(f.service.list(OTHER),[])
    assert.throws(()=>f.service.get(OTHER,a.id),{code:'TRIAL_NOT_FOUND'})
    assert.throws(()=>f.service.discard(OTHER,a.id),{code:'TRIAL_NOT_FOUND'})
    await assert.rejects(f.service.chat(OTHER,a.id,{message:'x',request_id:'request_01'}),{code:'TRIAL_NOT_FOUND'})
    assert.equal(f.calls.length,0)
})
test('idempotent successful retry; failure leaves no partial record and no automatic retry',async()=>{
    const f=fixture(), a=await f.start()
    await f.send(a.id,'same')
    assert.equal((await f.send(a.id,'same')).recovered,true)
    assert.equal(f.calls.length,1)
    await assert.rejects(f.send(a.id,'different'),{code:'REQUEST_ID_CONFLICT'})
    let count=0
    const x=fixture({callModel:async()=>{count++;if(count===1)throw {status:429,message:'PRIVATE'};return {output_text:'ok'}}})
    const b=await x.start()
    await assert.rejects(x.send(b.id,'retry'),{code:'MODEL_RATE_LIMITED'})
    assert.equal(x.service.get(USER,b.id).messages.length,0)
    assert.equal(count,1)
    await x.send(b.id,'retry')
    assert.equal(count,2)
})
test('in-flight send cannot overlap or discard; expiry/discard remove sessions',async()=>{
    let release
    const f=fixture({callModel:()=>new Promise(resolve=>{release=resolve})})
    const a=await f.start()
    const pending=f.send(a.id,'one')
    await new Promise(resolve=>setImmediate(resolve))
    await assert.rejects(f.send(a.id,'two','request_02'),{code:'TRIAL_BUSY'})
    assert.throws(()=>f.service.discard(USER,a.id),{code:'TRIAL_BUSY'})
    release({output_text:'ok'});await pending
    f.advance(10001)
    assert.throws(()=>f.service.get(USER,a.id),{code:'TRIAL_NOT_FOUND'})
    const b=await f.start()
    f.service.discard(USER,b.id)
    assert.throws(()=>f.service.get(USER,b.id),{code:'TRIAL_NOT_FOUND'})
})
test('read-only facade scopes each private SELECT incl diary; never exposes writes/RPC/storage',async()=>{
    const calls=[]
    const db={from(table){calls.push(['from',table]);return {select(fields){calls.push(['select',fields]);const q={
        eq(...args){calls.push(['eq',...args]);return q},
        order(){return q},limit(){return q},then(resolve){resolve({data:[],error:null})},
        insert(){throw new Error('write called')},update(){throw new Error('write called')},
    };return q},delete(){throw new Error('write called')}}}}
    const ro=createTrialReadOnlyDb(db,USER)
    const query=ro.from('agent_diary').select('id').order('id').limit(1)
    assert.deepEqual(await query,{data:[],error:null})
    assert.deepEqual(calls,[['from','agent_diary'],['select','id'],['eq','user_id',USER],['eq','visibility','shared']])
    assert.equal(query.insert,undefined);assert.equal(query.update,undefined)
    assert.equal(ro.from('messages').delete,undefined)
    assert.equal(ro.rpc,undefined);assert.equal(ro.storage,undefined)
    assert.throws(()=>ro.from('reminders'),/trial_table_not_allowed/)
})
test('historical image detail trial uses existing summary, never vision or shared limiter',async()=>{
    let inspections=0
    const service=createChatVisualRecallService({allowReinspection:false,
        search:async()=>({images:[{id:'image',created_at:'2026-12-17',summary:'已保存摘要'}]}),
        inspect:async()=>{inspections++;throw new Error('vision forbidden')},
        limiter:{acquire(){throw new Error('limiter forbidden')}},
    })
    const result=await service.buildContext({supabase:{},userId:USER,message:'重新看一下之前那张照片'})
    assert.equal(result.status,'summary')
    assert.match(result.context,/已保存摘要/)
    assert.equal(inspections,0)
})
test('actual shared assembly: normal and trial core section order equal, side effects disabled only in trial',async()=>{
    const begin=source.indexOf('async function buildSharedChatContext(')
    const end=source.indexOf("\napp.post(\n    '/api/chat'",begin)
    assert.ok(begin>0&&end>begin)
    const calls=[], db={}
    const noop=()=>'', context=text=>({context:text})
    const sandbox={
        supabase:db, process:{env:{}}, console:{warn(){},error(){},info(){}},
        getCharacterLoreContext:async()=>context('LORE'),getLoreChunksContext:async()=>context('STORY'),
        userHasLumiereLore:()=>true, buildModelContext:({memorySummary,messages,characterLoreContext,storyLoreContext})=>[memorySummary,messages.map(r=>r.role+':'+r.content).join(','),characterLoreContext,storyLoreContext].join('|'),
        buildReminderReplyContext:noop,buildGameReplyContext:()=> 'GAME',
        getWebSearchContext:async()=>{calls.push('WEB');return ''},hasExplicitWebSearchCommand:()=>false,hasGameGuideSearchIntent:()=>false,
        buildIntimacyReplyContext:()=> 'INTIMACY',milestoneService:{},milestoneMemoryBridge:{},
        getMilestoneContext:async()=>({hasUpcomingMilestones:true,text:'MILESTONE'}),
        buildTimeContext:()=>({text:'TIME'}),findPreviousUserMessageAt:noop,
        chatVisualRecall:{buildContext:async()=>{calls.push('PROD_IMAGE');return context('IMAGE')}},
        trialChatVisualRecall:{buildContext:async()=>{calls.push('TRIAL_IMAGE');return context('IMAGE')}},
        detectVisualRecallIntent:()=>false,detectVisualIdentityIntent:()=>true,buildVisualIdentityChatContext:async()=>context('IDENTITY'),
        buildThoughtThreadChatContext:async()=>context('THREAD'),buildDiaryChatContext:async()=>context('DIARY'),
        shouldAnalyzeReminderIntent:()=>false,isPrivateGameAliasMessage:()=>false,
        buildVoiceStyleReplyContext:noop,getCallAgentKey:()=> 'xingxing',loadVoicePresets:async()=>{throw Error('voice forbidden')},
        estimateTokens:x=>x.length,
    }
    const build=vm.runInNewContext(source.slice(begin,end)+'\nbuildSharedChatContext',sandbox)
    const row={id:'a',role:'user',content:'hello',created_at:'2026-12-17T00:00:00Z'}
    const args={req:{userId:USER},settings:{},memorySummary:'MEMORY',history:[row],cleanMessage:'hello',userMessage:row,agentIdentity:{agentId:'star'},callAgentKey:'xingxing',messageChannel:'text',db}
    const production=await build(args)
    const trial=await build({...args,trial:true})
    assert.equal(trial.modelInput,production.modelInput)
    assert.deepEqual(calls,['WEB','PROD_IMAGE','TRIAL_IMAGE'])
    for(const section of ['MEMORY','LORE','STORY','IMAGE','IDENTITY','THREAD','DIARY','GAME','INTIMACY','MILESTONE','TIME']) assert.ok(trial.modelInput.includes(section))
    sandbox.hasExplicitWebSearchCommand=()=>true;sandbox.shouldAnalyzeReminderIntent=()=>true
    const restricted=await build({...args,trial:true})
    assert.match(restricted.modelInput,/未进行联网检索/)
    assert.match(restricted.modelInput,/未创建提醒/)
    assert.equal(calls.filter(x=>x==='WEB').length,1)
})
test('real wiring uses separate authenticated route and read-only helpers; normal chat still uses shared builder',()=>{
    assert.match(source,/app\.use\('\/api\/model-trial', createModelTrialRouter\(\{service:modelTrialService, requireAuth\}\)\)/)
    const wiring=source.slice(source.indexOf('const modelTrialService ='),source.indexOf("app.use('/api/model-trial'"))
    assert.match(wiring,/createTrialReadOnlyDb\(supabase, userId\)/)
    assert.match(wiring,/getGlobalSettings\(userId, \{db, readOnly:true\}\)/)
    assert.match(wiring,/getLatestMemory\(userId, db\)/)
    assert.match(wiring,/db, trial:true/)
    assert.doesNotMatch(wiring,/\.insert\(|\.update\(|\.upsert\(|scheduleMemoryCompression|recordUserMessage|registerPrivateGameWatch|analyzeAndCreateReminder/)
    assert.match(source.slice(source.indexOf("app.post(\n    '/api/chat'")),/await buildSharedChatContext\(\{/)
})

test('real settings reader cannot auto-create missing settings during trial',async()=>{
    const begin=source.indexOf('async function getGlobalSettings(')
    const end=source.indexOf('async function getLatestMemory(',begin)
    const calls=[]
    const db={from(table){calls.push(table);return {select(){const q={eq(){return q},maybeSingle(){return Promise.resolve({data:null,error:null})}};return q},insert(){throw Error('write forbidden')}}}}
    const read=vm.runInNewContext(source.slice(begin,end)+'\ngetGlobalSettings',{supabase:db,trialError:require('../services/modelTrial').trialError})
    await assert.rejects(read(USER,{db:createTrialReadOnlyDb(db,USER),readOnly:true}),{code:'TRIAL_SETTINGS_MISSING'})
    assert.deepEqual(calls,['settings'])
})
test('router derives owner from auth, rejects upstream details and disables HTTP caching',async()=>{
    const handlers={}, middleware=[]
    const old=Module._load
    let createRouter
    try{
        Module._load=function(request,...args){
            if(request==='express') return {Router:()=>({
                use(fn){middleware.push(fn)},get(p,fn){handlers['GET '+p]=fn},
                post(p,fn){handlers['POST '+p]=fn},delete(p,fn){handlers['DELETE '+p]=fn},
            })}
            return old.call(this,request,...args)
        }
        createRouter=require('../routes/modelTrial')
    }finally{Module._load=old}
    const auth=()=>{}, seen=[], logs=[]
    createRouter({requireAuth:auth,logger:line=>logs.push(line),service:{
        start:async(owner,body)=>{seen.push(owner);return {id:'trial'}},
        chat:async()=>{throw Error('PRIVATE_PROMPT_OR_KEY')},
    }})
    assert.equal(middleware[1],auth)
    const res={headers:{},statusCode:200,set(k,v){this.headers[k]=v},status(n){this.statusCode=n;return this},json(x){this.body=x;return this}}
    const req={method:'POST',path:'/sessions/abc/chat',get:()=>undefined}
    middleware[0](req,res,()=>{})
    assert.equal(res.headers['Cache-Control'],'no-store')
    await handlers['POST /sessions']({userId:USER,body:{userId:OTHER,session_id:7}},res)
    assert.deepEqual(seen,[USER])
    await handlers['POST /sessions/:id/chat']({userId:USER,params:{id:'trial'},body:{}},res)
    assert.equal(res.statusCode,500);assert.equal(res.body.ok,false);assert.equal(res.body.code,'TRIAL_INTERNAL_ERROR');assert.ok(res.body.trace_id)
    assert.doesNotMatch(logs.join(' '),/PRIVATE_PROMPT_OR_KEY|user-a|user-b/)
})

test('context timeout unlocks owner and prevents late model invocation; successful retry is retained',async()=>{
    let resolveLate, builds=0
    const f=fixture({contextTimeoutMs:15,buildContext:()=>++builds===1?new Promise(r=>resolveLate=r):Promise.resolve({modelInput:'safe text'})})
    const branch=await f.start()
    await assert.rejects(f.send(branch.id,'hello'),{code:'TRIAL_CONTEXT_TIMEOUT'})
    assert.equal(f.service.get(USER,branch.id).busy,false)
    assert.equal(f.service.get(USER,branch.id).request_state.phase,'context')
    resolveLate({modelInput:'late'})
    await new Promise(r=>setImmediate(r))
    assert.equal(f.calls.length,0)
    await f.send(branch.id,'hello')
    assert.equal(f.calls.length,1)
    assert.equal(f.service.get(USER,branch.id).last_diagnostics.diagnostics.response.inputTokens,100)
})
test('model deadline aborts the trial signal and late reply never commits',async()=>{
    let release,signal
    const f=fixture({modelTimeoutMs:15,callModel:(_request,options)=>{signal=options.signal;return new Promise(r=>release=r)}})
    const branch=await f.start()
    await assert.rejects(f.send(branch.id,'private'),{code:'MODEL_TIMEOUT'})
    assert.equal(signal.aborted,true)
    assert.equal(f.service.get(USER,branch.id).busy,false)
    release({output_text:'late'})
    await new Promise(r=>setImmediate(r))
    assert.equal(f.service.get(USER,branch.id).messages.length,0)
})
test('end waiting tombstones an idle request; completed pair is recovered and busy cannot be canceled',async()=>{
    const f=fixture(), branch=await f.start()
    assert.equal(f.service.abandon(USER,branch.id,'request_01').committed,false)
    await assert.rejects(f.send(branch.id,'private'),{code:'REQUEST_ABANDONED'})
    assert.equal(f.calls.length,0)
    await f.send(branch.id,'ok','request_02')
    assert.equal(f.service.abandon(USER,branch.id,'request_02').committed,true)
    assert.equal(f.service.get(USER,branch.id).messages.length,2)
    let release
    const x=fixture({callModel:()=>new Promise(r=>release=r)}), b=await x.start()
    const work=x.send(b.id,'busy')
    await new Promise(r=>setImmediate(r))
    assert.throws(()=>x.service.abandon(USER,b.id,'request_01'),{code:'TRIAL_BUSY'})
    release({output_text:'done'});await work
    assert.equal(x.service.abandon(USER,b.id,'request_01').committed,true)
    assert.throws(()=>f.service.abandon(OTHER,branch.id,'request_03'),{code:'TRIAL_NOT_FOUND'})
})
test('last successful diagnostics survive failure; logs contain stages but never private input or errors',async()=>{
    const lines=[];let count=0
    const f=fixture({logger:line=>lines.push(line),callModel:async()=>{if(++count===2)throw Error('SECRET_API_KEY');return {model:'old',output_text:'PRIVATE_REPLY'}}})
    const branch=await f.start()
    const ok=await f.send(branch.id,'PRIVATE_USER_TEXT')
    await assert.rejects(f.send(branch.id,'PRIVATE_SECOND','request_02'),{code:'MODEL_CALL_FAILED'})
    const view=f.service.get(USER,branch.id)
    assert.deepEqual(view.last_diagnostics.diagnostics,ok.diagnostics)
    assert.equal(view.request_state.status,'failed')
    assert.match(lines.join(' '),/context_start.*model_start.*model_completed.*failed/)
    assert.doesNotMatch(lines.join(' '),/PRIVATE_USER_TEXT|PRIVATE_REPLY|PRIVATE_SECOND|SECRET_API_KEY/)
    assert.equal(view.messages.length,2)
})

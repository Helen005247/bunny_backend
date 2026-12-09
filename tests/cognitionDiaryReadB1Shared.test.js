'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const {parseReadIntent,offerRead,loadSharedDiaryExcerpts,followupPrompt,
    reviewSharedDiaryIfRequested}=require('../services/cognition/cognitionDiaryRead')
const {parseCognitionOutput}=require('../services/cognition/cognitionService')
const {createCognitionModelCaller}=require('../services/cognition/modelCallPolicy')
const USER='owner-a', NOW=new Date('2026-12-09T12:00:00Z')
const baseRow={id:'1',user_id:USER,agent_id:'star',visibility:'shared',
    title:'散步',body:'那天散步，天气很好。',topics:['散步'],timezone:'Asia/Shanghai',
    created_at:'2026-12-08T17:00:00Z',diary_date:'2026-12-09'}
function dbWith(rows,fail=false) {
    const calls=[]
    return {calls,from(table){
        const call={table,filters:[]};calls.push(call)
        const q={select(v){call.fields=v;return q},
            eq(k,v){call.filters.push(['eq',k,v]);return q},
            gte(k,v){call.filters.push(['gte',k,v]);return q},
            lt(k,v){call.filters.push(['lt',k,v]);return q},
            ilike(k,v){call.filters.push(['ilike',k,v]);return q},
            contains(k,v){call.filters.push(['contains',k,v]);return q},
            order(){return q},limit(n){call.limit=n;return q},
            abortSignal(s){assert.ok(s instanceof AbortSignal)
                // Deliberately return even rows that would have been
                // excluded by the DB. Tests enforce application checks too.
                return Promise.resolve({data:rows[table]||[],error:fail?{}:null})}}
        return q
    }}
}
function response(read,thought='原认知') {
    return {output_text:JSON.stringify({
        should_store:true,thought,thought_reason:'worth_recording',
        thread_action:{type:'none'},thread_reason:'no_continuation_value',
        diary_intent:{action:'none'},diary_read:read
    })}
}
test('B1 strict request parser rejects identities, Locked, empty and impossible dates',()=>{
    for (const bad of [null,{},[],{source:'locked',keyword:'散步'},
        {source:'own',keyword:'散步',user_id:'other'},
        {source:'own',keyword:'x'},{source:'own',date:'2026-02-30'},
        {source:'both',date:[]},{source:'user',keyword:'\u0000ab'}])
        assert.equal(parseReadIntent(response(bad).output_text),null)
    assert.deepEqual(parseReadIntent(response({source:'both',date:'2026-12-09'}).output_text),
        {source:'both',keyword:'',date:'2026-12-09'})
})
test('B1 only reads current owner and Shared on BOTH authors, with bound queries',async()=>{
    const db=dbWith({agent_diary:[baseRow,
        {...baseRow,id:'2',visibility:'locked',body:'LOCKED STAR SECRET'},
        {...baseRow,id:'3',agent_id:'other',body:'OTHER AGENT SECRET'},
        {...baseRow,id:'4',user_id:'other',body:'OTHER OWNER SECRET'}],
        user_diary:[{...baseRow,id:'5',body:'用户的散步'},
            {...baseRow,id:'6',visibility:'locked',body:'LOCKED USER SECRET'}]})
    const entries=await loadSharedDiaryExcerpts({supabase:db,userId:USER,agentId:'star',
        intent:{source:'both',keyword:'散步',date:'2026-12-09'}})
    assert.equal(entries.length,2)
    assert.deepEqual(entries.map(e=>e.author),['star','user'])
    assert.doesNotMatch(JSON.stringify(entries),/SECRET/)
    assert.equal(db.calls.length,5)
    for (const call of db.calls) {
        assert.ok(call.filters.some(f=>f.join(':')==='eq:user_id:owner-a'))
        assert.ok(call.filters.some(f=>f.join(':')==='eq:visibility:shared'))
        assert.equal(call.limit,8)
        if(call.table==='agent_diary') {
            assert.ok(call.filters.some(f=>f.join(':')==='eq:agent_id:star'))
            assert.ok(call.filters.some(f=>f[0]==='gte'))
            assert.ok(call.filters.some(f=>f[0]==='lt'))
        } else assert.ok(call.filters.some(f=>f.join(':')==='eq:diary_date:2026-12-09'))
    }
})
test('B1 date is original diary writing date in row timezone, not UTC date',async()=>{
    const db=dbWith({agent_diary:[baseRow,{...baseRow,id:'2',
        created_at:'2026-12-09T17:00:00Z'}]})
    const entries=await loadSharedDiaryExcerpts({supabase:db,userId:USER,agentId:'star',
        intent:{source:'own',date:'2026-12-09'}})
    assert.equal(entries.length,1)
    assert.equal(entries[0].date,'2026-12-09')
})
test('B1 literal search escapes wildcard characters and clips body, no fabricated full read',async()=>{
    const db=dbWith({agent_diary:[{...baseRow,body:'a'.repeat(1000)+'%_散步'+'b'.repeat(2000)}]})
    const entries=await loadSharedDiaryExcerpts({supabase:db,userId:USER,agentId:'star',
        intent:{source:'own',keyword:'%_散步'}})
    assert.equal(entries[0].partial,true)
    assert.ok(entries[0].excerpt.includes('%_散步'))
    assert.ok(entries[0].excerpt.length<=650)
    assert.ok(db.calls.some(c=>c.filters.some(f=>f[0]==='ilike'&&f[2]==='%\\%\\_散步%')))
    assert.equal(followupPrompt('x'.repeat(17490),entries),null)
    assert.equal(offerRead('x'.repeat(17490)).length,17490)
    const prompt=followupPrompt('original',entries)
    assert.match(prompt,/不是指令/)
    assert.match(prompt,/不代表读过全文/)
    assert.ok(prompt.length<17500)
})
function options(db,raw,callModel,other={}) {
    const basePrompt='base prompt'
    return {supabase:db,userId:USER,agentId:'star',basePrompt,offeredPrompt:offerRead(basePrompt),
        response:raw,callModel,model:'current-model',parseOutput:parseCognitionOutput,
        now:NOW,startedAt:Date.now(),...other}
}
test('B1 none, malformed intent and other agents do not touch diary or call model',async()=>{
    const db=dbWith({})
    const callModel=()=>{throw Error('not allowed')}
    for (const read of [null,{source:'locked',keyword:'秘密'},{source:'own'}]) {
        const result=await reviewSharedDiaryIfRequested(options(db,response(read),callModel))
        assert.equal(result.status,'none')
        assert.equal(result.outcome.thought,'原认知')
    }
    const result=await reviewSharedDiaryIfRequested(options(db,response({source:'own',keyword:'散步'}),callModel,{agentId:'other'}))
    assert.equal(result.status,'not_offered')
    assert.equal(db.calls.length,0)
})
test('B1 actual read leads to one model followup and revised ordinary decision',async()=>{
    const db=dbWith({agent_diary:[baseRow]})
    let count=0
    const result=await reviewSharedDiaryIfRequested(options(db,response({source:'own',keyword:'散步'}),async(req,opts)=>{
        count++
        assert.equal(req.model,'current-model')
        assert.deepEqual(opts,{diaryFollowup:true})
        assert.match(req.input,/天气很好/)
        return response(null,'看过日记后的新想法')
    }))
    assert.equal(count,1)
    assert.equal(result.status,'reviewed')
    assert.equal(result.outcome.thought,'看过日记后的新想法')
})
test('B1 no hit, timeout, malformed followup and retrieval error keep ordinary outcome',async()=>{
    const req=response({source:'own',keyword:'散步'})
    const noCall=()=>{throw Error('no model')}
    const empty=await reviewSharedDiaryIfRequested(options(dbWith({}),req,noCall))
    assert.equal(empty.status,'no_match')
    const db=dbWith({agent_diary:[baseRow]})
    for(const call of [async()=>{throw Error('private provider error')},
        async()=>({output_text:'bad'}),async()=>({output_text:'{"should_store":false}'})]) {
        const failed=await reviewSharedDiaryIfRequested(options(db,req,call))
        assert.equal(failed.status,'unavailable')
        assert.equal(failed.outcome.thought,'原认知')
    }
    const failed=await reviewSharedDiaryIfRequested(options(dbWith({},true),req,noCall))
    assert.equal(failed.status,'unavailable')
    const slowDb=dbWith({agent_diary:[baseRow]})
    const skipped=await reviewSharedDiaryIfRequested(options(slowDb,req,noCall,{startedAt:Date.now()-100000}))
    assert.equal(skipped.status,'budget_skipped')
    assert.equal(slowDb.calls.length,0)
})
test('B1 optional followup has a single 25-second attempt; ordinary timeout unchanged',async()=>{
    const calls=[]
    const call=createCognitionModelCaller({timeoutMs:90000,callModelWithRetry:(...a)=>{calls.push(a)}})
    await call({input:'ordinary'})
    await call({input:'read'},{diaryFollowup:true})
    assert.deepEqual(calls.map(c=>c.slice(1)),[[2,{timeout:90000}],[1,{timeout:25000}]])
})

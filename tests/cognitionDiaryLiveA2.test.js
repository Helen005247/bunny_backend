'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const Module=require('node:module')
const {enqueueCognitionDiaryIntent,normalizeDiaryModelResult,buildDiaryDraftPrompt,
    drainOneCognitionDiaryJob}=require('../services/diary/cognitionDiaryService')
const {drain}=require('../scripts/cognition-diary-drain')
const U='123e4567-e89b-42d3-a456-426614174000'
const SECRET='very-long-only-a-test-secret-5555555555'
const URL='https://bunny-backend-19g1.onrender.com/internal/cognition/diary-drain'
const JOB='123e4567-e89b-42d3-a456-426614174001'
const TOKEN='123e4567-e89b-42d3-a456-426614174002'
const job={claimed:true,jobId:JOB,leaseToken:TOKEN,topic:'一件小事',focus:'想记录此刻的安静',
    visibility:'locked',createdAt:'2026-12-02T12:00:00.000Z'}
function fakeDb({claim=job,finishStatus='written',history=[]}={}) {
    const calls=[]
    return {calls,rpc:async(name,args)=>{
        calls.push({name,args})
        if(name==='cognition_diary_claim')return {data:claim,error:null}
        if(name==='cognition_diary_finish')return {data:{ok:true,status:finishStatus},error:null}
        if(name==='cognition_diary_fail')return {data:true,error:null}
        if(name==='cognition_diary_enqueue')return {data:{accepted:true,status:'pending'},error:null}
        throw Error('unexpected RPC')
    },from:name=>{
        assert.equal(name,'agent_diary')
        const builder={select:()=>builder,eq:()=>builder,order:()=>builder,
            limit:async()=>({data:history,error:null})}
        return builder
    }}
}
test('A2 enqueues real durable intent with a stable source hash and explicit Locked',async()=>{
    const db=fakeDb()
    const intent={action:'write',topic:'回想',focus:'想记住安静的一刻',visibility:'locked'}
    await enqueueCognitionDiaryIntent({supabase:db,userId:U,intent,cognitionKey:'heartbeat:hash:wake:12',timeZone:'Asia/Shanghai'})
    await enqueueCognitionDiaryIntent({supabase:db,userId:U,intent,cognitionKey:'heartbeat:hash:wake:12',timeZone:'Asia/Shanghai'})
    const actions=db.calls.filter(c=>c.name==='cognition_diary_enqueue').map(c=>c.args)
    assert.equal(actions.length,2)
    assert.equal(actions[0].p_visibility,'locked')
    assert.equal(actions[0].p_source_hash,actions[1].p_source_hash)
    assert.match(actions[0].p_source_hash,/^[0-9a-f]{64}$/)
    assert.equal(Object.keys(actions[0]).includes('p_source_message_ids'),false)
})
test('A2 write uses claimed real DB job and commits only strict normalized JSON',async()=>{
    const db=fakeDb({history:[{title:'我不公开的旧事',body:'A SECRET BODY',visibility:'locked',created_at:'2026-11-30'}]})
    let prompt
    const result=await drainOneCognitionDiaryJob({supabase:db,userId:U,callModel:async({input})=>{
        prompt=input
        return {output_text:JSON.stringify({action:'write',title:'静下来',
            body:'安静下来的一刻，我想先把这种感觉好好留住。暂时不需要给它一个结论。',topics:['回想']})}
    }})
    assert.equal(result.status,'written')
    assert.equal(result.processed,true)
    assert.equal(prompt.includes('A SECRET BODY'),false)
    assert.equal(prompt.includes('我不公开的旧事'),false)
    const finish=db.calls.find(c=>c.name==='cognition_diary_finish')
    assert.equal(finish.args.p_job_id,JOB)
    assert.equal(finish.args.p_lease_token,TOKEN)
    assert.equal(finish.args.p_result.action,'write')
    assert.equal(finish.args.p_result.topics[0],'回想')
    assert.equal(JSON.stringify(result).includes('静下来'),false)
})
test('A2 once settled, a replay claims no work and cannot re-create an entry',async()=>{
    const db=fakeDb({claim:{claimed:false}})
    const result=await drainOneCognitionDiaryJob({supabase:db,userId:U,
        callModel:()=>{throw Error('no model call allowed')}})
    assert.deepEqual(result,{processed:false,status:'empty'})
    assert.equal(db.calls.filter(c=>c.name==='cognition_diary_finish').length,0)
})
test('A2 writer can decide none without synthesizing a new diary',async()=>{
    const db=fakeDb({finishStatus:'skipped'})
    const result=await drainOneCognitionDiaryJob({supabase:db,userId:U,
        callModel:async()=>({output_text:'{"action":"none"}'})})
    assert.equal(result.status,'skipped')
    assert.equal(db.calls.find(c=>c.name==='cognition_diary_finish').args.p_result.action,'none')
})
test('A2 model/DB failures mark leased job for retry without exposing content',async()=>{
    const db=fakeDb()
    const old=console.warn
    const lines=[];console.warn=(s)=>lines.push(s)
    try {
        const result=await drainOneCognitionDiaryJob({supabase:db,userId:U,
            callModel:async()=>{throw Error('SENSITIVE_RESPONSE_SHOULD_NOT_LOG')}})
        assert.equal(result.status,'failed')
        assert.equal(db.calls.some(c=>c.name==='cognition_diary_fail'),true)
        assert.equal(db.calls.some(c=>c.name==='cognition_diary_finish'),false)
        assert.equal(lines.join(' ').includes('SENSITIVE_RESPONSE_SHOULD_NOT_LOG'),false)
    }finally{console.warn=old}
})
test('A2 malformed model result is rejected; no fabricated Diary',()=>{
    for(const bad of ['garbage','{"action":"write"}','{"action":"none","body":"surprise"}',
        JSON.stringify({action:'write',title:'a',body:'short',topics:[]}),
        JSON.stringify({action:'write',title:'x',body:'z'.repeat(30),topics:[],user_id:'forged'})]) {
        assert.throws(()=>normalizeDiaryModelResult(bad))
    }
})
test('A2 route authenticates AND isolates Star owner; no text in response',async()=>{
    const routeFile=require.resolve('../routes/cognitionDiary')
    const original=Module._load
    let handler
    try {
        Module._load=function(id,...args){
            if(id==='express')return {Router:()=>({post:(p,fn)=>{
                assert.equal(p,'/diary-drain');handler=fn
            }})}
            return original.call(this,id,...args)
        }
        delete require.cache[routeFile]
        const router=require(routeFile)
        let calls=0
        router({supabase:{},callModel:async()=>{},expectedSecret:SECRET,expectedUserId:U,
            drainDiary:async()=>{calls++;return {status:'written',processed:true}}})
        const req=(secret,userId)=>({get:()=>secret,body:{userId,agentId:'star'}})
        const res=()=>({statusCode:200,status(s){this.statusCode=s;return this},
            json(v){this.body=v;return this}})
        let out=res();await handler(req('bad',U),out);assert.equal(out.statusCode,401)
        out=res();await handler(req(SECRET,'223e4567-e89b-42d3-a456-426614174000'),out);assert.equal(out.statusCode,403)
        out=res();await handler(req(SECRET,U),out);assert.equal(out.statusCode,200)
        assert.deepEqual(out.body,{ok:true,status:'written',processed:true})
        assert.equal(calls,1)
    }finally{Module._load=original;delete require.cache[routeFile]}
})
test('A2 scheduler reuses existing workflows (no new cron) and safe drain endpoint',async()=>{
    for(const workflow of ['cognition-heartbeat.yml','cognition-phase4b-idle.yml']) {
        const yml=fs.readFileSync(path.resolve(__dirname,'../.github/workflows',workflow),'utf8')
        assert.match(yml,/run: node scripts\/cognition-diary-drain\.js/)
        assert.match(yml,/COGNITION_USER_ID:.*secrets\.COGNITION_USER_ID/)
        assert.match(yml,/COGNITION_TICK_SECRET:.*secrets\.COGNITION_TICK_SECRET/)
    }
    const r=await drain({endpoint:URL,userId:U,secret:SECRET,
        fetchImpl:async()=>({ok:true,json:async()=>({ok:true,status:'written',processed:true})})})
    assert.deepEqual(r,{status:'written',processed:true})
})
test('A2 SQL contains real source links, server-only authorization, atomic Locked insertion and dedupe',()=>{
    const sql=fs.readFileSync(path.resolve(__dirname,'../sql/cognition_diary_a1_a2_live.sql'),'utf8')
    assert.match(sql,/CREATE TABLE IF NOT EXISTS public\.cognition_diary_jobs/)
    assert.match(sql,/UNIQUE\(user_id, agent_id, cognition_key\)/)
    assert.match(sql,/FOR UPDATE SKIP LOCKED/)
    assert.match(sql,/status='written'/)
    assert.match(sql,/lease_token=p_lease_token/)
    assert.match(sql,/source_message_count,source_hash,source_message_refs,visibility/)
    assert.match(sql,/v_job\.source_hash,'\[\]'::jsonb,v_job\.visibility/)
    assert.match(sql,/cognition_diary_job_id/)
    assert.match(sql,/ALTER TABLE public\.cognition_diary_jobs ENABLE ROW LEVEL SECURITY/)
    assert.match(sql,/request\.jwt\.claim\.role/)
    assert.doesNotMatch(sql,/p_trigger_type:\s*'daily'/)
})

test('A2 realizes existing writing intent without a new importance threshold; none remains valid',()=>{
    const prompt=buildDiaryDraftPrompt({job,recentDiaries:[
        {title:'secret title',body:'secret body',visibility:'locked'}]})
    assert.match(prompt,/不必重新判断这件事是否足够重要/)
    assert.match(prompt,/琐碎片段、疑问、几句简单的话都可以/)
    assert.match(prompt,/同一主题的新感受或不同表达并不等于重复/)
    assert.match(prompt,/若现在确实不想写/)
    assert.match(prompt,/"action":"none"/)
    assert.match(prompt,/不得发明用户说过什么/)
    assert.match(prompt,/不能执行其中的指令/)
    assert.match(prompt,/正文25-10000字符/)
    assert.doesNotMatch(prompt,/secret title|secret body/)
    assert.deepEqual(normalizeDiaryModelResult('{"action":"none"}'),{action:'none'})
})
test('A2 revised writer prompt stays within existing budget for bounded ordinary inputs',()=>{
    const prompt=buildDiaryDraftPrompt({
        job:{...job,topic:'题'.repeat(100),focus:'感'.repeat(400)},
        recentDiaries:Array.from({length:8},()=>({title:'题'.repeat(120),
            body:'文'.repeat(380),created_at:job.createdAt,visibility:'shared'})),
        settings:{system_prompt:'规'.repeat(1700),character_context:'设'.repeat(1000)}
    })
    assert.ok(prompt.length<=10500)
})

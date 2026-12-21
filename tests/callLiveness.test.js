'use strict'
const {test}=require('node:test')
const assert=require('node:assert/strict')
const fs=require('node:fs')
const path=require('node:path')
const {negotiatedLiveness,callLiveness,touchManagedCall,recoverStaleCalls}=require('../services/callLiveness')
const {scanIdle}=require('../services/cognition/phase4bIdleService')
const STAR='11111111-1111-4111-8111-111111111111'
const GUAI='22222222-2222-4222-8222-222222222222'
const read=rel=>fs.readFileSync(path.join(__dirname,'..',rel),'utf8')
test('only upgraded Star clients opt in; old clients/Guai unchanged',()=>{
    assert.equal(negotiatedLiveness('xingxing',{liveness_version:1}),true)
    for(const body of [{},{liveness_version:'1'},{liveness_version:2},null])
        assert.equal(negotiatedLiveness('xingxing',body),false)
    assert.equal(negotiatedLiveness('guai',{liveness_version:1}),false)
})
test('heartbeat and release are scoped to authenticated user and ID, invalid values fail closed',async()=>{
    const received=[]
    const db={rpc:async(name,args)=>{received.push([name,args]);return {data:{status:args.p_action==='heartbeat'?'active':'ended'}}}}
    assert.equal(await callLiveness({db,userId:STAR,callId:42}),'active')
    assert.equal(await callLiveness({db,userId:STAR,callId:42,action:'release'}),'ended')
    assert.deepEqual(received,[
        ['hermit_call_liveness',{p_user_id:STAR,p_call_id:42,p_action:'heartbeat'}],
        ['hermit_call_liveness',{p_user_id:STAR,p_call_id:42,p_action:'release'}]
    ])
    await assert.rejects(callLiveness({db,userId:STAR,callId:0}),/INVALID/)
    await assert.rejects(callLiveness({db,userId:STAR,callId:42,action:'other'}),/INVALID/)
    assert.equal(received.length,2)
})
test('authenticated voice activity touches only managed calls, closed calls cannot continue',async()=>{
    let calls=0,status='active'
    const db={rpc:async()=>{calls++;return {data:{status}}}}
    const params={db,userId:STAR,callId:42}
    assert.equal(await touchManagedCall({...params,call:{}}),true)
    assert.equal(calls,0)
    assert.equal(await touchManagedCall({...params,call:{liveness_last_seen_at:'date'}}),true)
    status='ended'
    assert.equal(await touchManagedCall({...params,call:{liveness_last_seen_at:'date'}}),false)
    assert.equal(calls,2)
})
test('recovery precedes existing scan, logs count only, existing active guard remains authoritative',async()=>{
    let calls=[],logs=[]
    const db={rpc:async(name,args)=>{calls.push([name,args]);return name==='hermit_reap_stale_calls'?
        {data:{status:'ok',recovered:1}}:{data:{status:'voice_active'}}}}
    assert.equal(await recoverStaleCalls({db,userId:STAR,logger:v=>logs.push(v)}),1)
    assert.deepEqual(logs,['[call-liveness] recovered=1'])
    calls=[]
    assert.equal((await scanIdle({supabase:db,userId:STAR})).status,'voice_active')
    assert.deepEqual(calls.map(c=>c[0]),['hermit_reap_stale_calls','cognition_phase4b_scan_idle'])
})
test('failed recovery does not bypass active-call guard or expose private error',async()=>{
    const db={rpc:async(name)=>name==='hermit_reap_stale_calls'?{error:{message:'private'}}:{data:{status:'voice_active'}}}
    assert.equal((await scanIdle({supabase:db,userId:STAR})).status,'voice_active')
    await assert.rejects(recoverStaleCalls({db,userId:STAR}),{message:'CALL_LIVENESS_RECOVERY_FAILED'})
})
test('migration is additive; only managed Star calls expire, normal endings and legacy excluded',()=>{
    const sql=read('sql/call_liveness_phase4b.sql')
    assert.match(sql,/ADD COLUMN IF NOT EXISTS liveness_last_seen_at/)
    assert.match(sql,/ended_at IS NULL AND liveness_last_seen_at IS NOT NULL/)
    assert.match(sql,/liveness_last_seen_at <= v_now - interval '10 minutes'/)
    assert.match(sql,/ended_at=greatest\(started_at,liveness_last_seen_at\)/)
    assert.match(sql,/user_id=p_user_id AND agent_key='xingxing'/)
    assert.match(sql,/FOR UPDATE/)
    assert.match(sql,/TO service_role/)
    assert.doesNotMatch(sql,/CREATE OR REPLACE FUNCTION public.cognition_phase4b_/)
    assert.doesNotMatch(sql,/\bDELETE FROM|\bTRUNCATE\b/i)
})
test('server negotiates liveness atomically with call creation; voice paths touch before paid calls',()=>{
    const server=read('server.js')
    assert.match(server,/negotiatedLiveness\(agentKey, req.body\)/)
    assert.match(server,/livenessEnabled \? \{ liveness_last_seen_at: new Date\(\).toISOString\(\) \}/)
    assert.match(server,/liveness_enabled: livenessEnabled/)
    assert.equal((server.match(/await touchManagedCall\(/g)||[]).length,3)
    assert.match(server,/createCallLivenessRouter\(\{ db: supabase, resolveIdentity: resolveAgentIdentity, requireAuth \}\)/)
    const route=read('routes/callLiveness.js')
    assert.match(route,/router.post\('\/:id\/heartbeat',noStore,requireAuth/)
    assert.match(route,/router.post\('\/:id\/release',noStore,requireAuth/)
})
test('real HTTP route isolates owner, avoids touching other endpoints, sanitizes errors',async t=>{
    const express=require('express'), app=express()
    const calls=[]
    const db={rpc:async(name,args)=>{
        calls.push(args)
        if(args.p_call_id===99)return {error:{message:'raw private'}}
        if(args.p_call_id===2)return {data:{status:'missing'}}
        return {data:{status:args.p_action==='release'?'ended':'active'}}
    }}
    let authCount=0
    const requireAuth=(req,res,next)=>{
        authCount++
        const token=req.get('Authorization')
        if(!token)return res.status(401).end()
        req.userId=token==='Bearer star'?STAR:GUAI;next()
    }
    app.use('/api/calls',require('../routes/callLiveness')({db,requireAuth,resolveIdentity:id=>({agentId:id===STAR?'star':'guai'})}))
    app.post('/api/calls/start',requireAuth,(req,res)=>res.json({ok:true}))
    const server=app.listen(0,'127.0.0.1')
    t.after(()=>new Promise(resolve=>server.close(resolve)))
    await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject)})
    const base='http://127.0.0.1:'+server.address().port+'/api/calls/'
    const send=(url,token)=>fetch(base+url,{method:'POST',headers:token?{Authorization:'Bearer '+token}:{}})
    assert.equal((await send('start','star')).status,200)
    assert.equal(authCount,1)
    assert.equal((await send('42/heartbeat')).status,401)
    assert.equal((await send('42/heartbeat','guai')).status,403)
    assert.equal((await send('2/heartbeat','star')).status,404)
    const active=await send('42/heartbeat','star')
    assert.equal(active.headers.get('cache-control'),'no-store')
    assert.deepEqual(await active.json(),{ok:true,status:'active'})
    assert.deepEqual(await (await send('42/release','star')).json(),{ok:true,status:'ended'})
    const bad=await send('99/heartbeat','star')
    assert.equal(bad.status,503)
    assert.deepEqual(await bad.json(),{ok:false,code:'CALL_LIVENESS_UNAVAILABLE'})
    assert.ok(calls.every(c=>c.p_user_id===STAR))
})

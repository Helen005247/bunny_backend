'use strict'
// Extra STEP of the existing Github workflow, NOT a new cron/wake source.
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_STATUSES=new Set(['written','skipped','empty','failed'])
async function drain({endpoint,userId,secret,fetchImpl=globalThis.fetch}={}) {
    if (!UUID_RE.test(userId||'') || typeof secret!=='string' || secret.length<24) {
        throw new Error('cognition_diary_drain_configuration')
    }
    const url=new URL(endpoint)
    if (url.protocol!=='https:' || url.username || url.password || url.search || url.hash ||
        url.pathname!=='/internal/cognition/diary-drain') {
        throw new Error('cognition_diary_drain_endpoint')
    }
    const response=await fetchImpl(url.toString(),{
        method:'POST',headers:{'content-type':'application/json','x-cognition-secret':secret},
        body:JSON.stringify({userId,agentId:'star'}),signal:AbortSignal.timeout(170000),
    })
    if (!response.ok) throw new Error(`cognition_diary_drain_http_${response.status}`)
    const body=await response.json()
    if (!body || body.ok!==true || !SAFE_STATUSES.has(body.status) ||
        typeof body.processed!=='boolean') throw new Error('cognition_diary_drain_response')
    return {status:body.status,processed:body.processed}
}
if (require.main===module) {
    drain({
        endpoint:process.env.COGNITION_DIARY_ENDPOINT,
        userId:process.env.COGNITION_USER_ID,
        secret:process.env.COGNITION_TICK_SECRET,
    }).then(result=>{
        console.log(`[cognition-diary] status=${result.status}; processed=${result.processed}`)
        if(result.status==='failed')process.exitCode=1
    }).catch(()=>{
        console.error('[cognition-diary] status=request_failed')
        process.exitCode=1
    })
}
module.exports={drain}

'use strict'
const statuses = new Set(['active','ended','unmanaged','missing'])
function negotiatedLiveness(agentKey, body) {
    return agentKey === 'xingxing' && body?.liveness_version === 1
}
async function callLiveness({db,userId,callId,action='heartbeat'}) {
    if (typeof userId !== 'string' || !userId || !Number.isSafeInteger(callId) || callId <= 0 ||
        !['heartbeat','release'].includes(action)) throw new Error('CALL_LIVENESS_INVALID')
    const result=await db.rpc('hermit_call_liveness',{p_user_id:userId,p_call_id:callId,p_action:action})
    if (result?.error || !statuses.has(result?.data?.status)) throw new Error('CALL_LIVENESS_UNAVAILABLE')
    return result.data.status
}
// Voice requests themselves count as activity even if mobile timers are slow.
// The old calls and other agent keep their original path without new RPCs.
async function touchManagedCall({db,userId,callId,call}) {
    if (!call?.liveness_last_seen_at) return true
    const status=await callLiveness({db,userId,callId})
    return status==='active'
}
async function recoverStaleCalls({db,userId,logger=console.info}) {
    const result=await db.rpc('hermit_reap_stale_calls',{p_user_id:userId})
    const count=result?.data?.recovered
    if(result?.error || result?.data?.status!=='ok' || !Number.isSafeInteger(count) || count<0)
        throw new Error('CALL_LIVENESS_RECOVERY_FAILED')
    if(count>0) { try { logger('[call-liveness] recovered='+count) } catch {} }
    return count
}
module.exports={negotiatedLiveness,callLiveness,touchManagedCall,recoverStaleCalls}

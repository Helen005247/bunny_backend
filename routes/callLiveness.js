'use strict'
const express=require('express')
const {callLiveness}=require('../services/callLiveness')
function createCallLivenessRouter({db,resolveIdentity,requireAuth}) {
    const router=express.Router()
    const noStore=(req,res,next)=>{res.set('Cache-Control','no-store');next()}
    const handle=action=>async(req,res)=>{
        let identity
        try { identity=resolveIdentity(req.userId) } catch {}
        if(identity?.agentId!=='star') return res.status(403).json({ok:false,code:'CALL_LIVENESS_FORBIDDEN'})
        const raw=req.params.id, callId=Number(raw)
        if(!/^\d+$/.test(raw)||!Number.isSafeInteger(callId)||callId<=0)
            return res.status(400).json({ok:false,code:'CALL_LIVENESS_INVALID'})
        try {
            const status=await callLiveness({db,userId:req.userId,callId,action})
            if(status==='missing') return res.status(404).json({ok:false,code:'CALL_LIVENESS_NOT_FOUND'})
            if(status==='unmanaged') return res.status(409).json({ok:false,code:'CALL_LIVENESS_UNMANAGED'})
            return res.json({ok:true,status})
        } catch {
            console.warn('[call-liveness] operation_failed='+action)
            return res.status(503).json({ok:false,code:'CALL_LIVENESS_UNAVAILABLE'})
        }
    }
    router.post('/:id/heartbeat',noStore,requireAuth,handle('heartbeat'))
    router.post('/:id/release',noStore,requireAuth,handle('release'))
    return router
}
module.exports=createCallLivenessRouter

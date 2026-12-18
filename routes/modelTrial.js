'use strict'
const express = require('express')
const {traceId,logTrial} = require('../services/modelTrialTrace')
function createModelTrialRouter({service,requireAuth,logger=console.info}) {
    const router=express.Router()
    // Log before auth so a 401 or disconnect is visible as well. Do not log URLs,
    // request bodies, tokens, private user identifiers or raw exception messages.
    router.use((req,res,next)=>{
        const trace=traceId(req.get?.('X-Hermit-Trial-Trace'))
        req.trialTraceId=trace
        const method=['GET','POST','DELETE'].includes(req.method)?req.method:'OTHER'
        const path=req.path||''
        const operation=path==='/config'?'config':path==='/sessions'?'sessions':
            /^\/sessions\/[^/]+\/chat$/.test(path)?'chat':
            /^\/sessions\/[^/]+\/abandon$/.test(path)?'abandon':
            /^\/sessions\/[^/]+$/.test(path)?'branch':'other'
        const start=Date.now()
        logTrial(trace,'http_received',{method,operation},logger)
        let finished=false
        res.once?.('finish',()=>{finished=true;logTrial(trace,'http_finished',{operation,status:res.statusCode,elapsed_ms:Date.now()-start},logger)})
        res.once?.('close',()=>{if(!finished)logTrial(trace,'http_disconnected',{operation,elapsed_ms:Date.now()-start},logger)})
        res.set('Cache-Control','no-store')
        next()
    })
    router.use(requireAuth)
    const handler=fn=>async(req,res)=>{
        const trace=req.trialTraceId||traceId()
        try { res.json({ok:true,...await fn(req),trace_id:trace}) }
        catch(error){
            // Never send errors from the database/upstream (may contain private text).
            const status=error?.isTrialError?error.status:500
            const code=error?.isTrialError?error.code:'TRIAL_INTERNAL_ERROR'
            logTrial(trace,'http_error',{status,code},logger)
            return res.status(status).json({ok:false,code,trace_id:trace})
        }
    }
    router.get('/config',handler(req=>service.config(req.userId)))
    router.get('/sessions',handler(req=>({trials:service.list(req.userId)})))
    router.post('/sessions',handler(async req=>({trial:await service.start(req.userId,req.body||{},{traceId:req.trialTraceId})})))
    router.get('/sessions/:id',handler(req=>({trial:service.get(req.userId,req.params.id)})))
    router.delete('/sessions/:id',handler(req=>service.discard(req.userId,req.params.id)))
    router.post('/sessions/:id/chat',handler(req=>service.chat(req.userId,req.params.id,req.body||{},{traceId:req.trialTraceId})))
    router.post('/sessions/:id/abandon',handler(req=>service.abandon(req.userId,req.params.id,req.body?.request_id)))
    return router
}
module.exports=createModelTrialRouter

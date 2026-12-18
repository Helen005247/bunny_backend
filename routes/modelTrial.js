'use strict'
const express = require('express')
function createModelTrialRouter({service,requireAuth}) {
    const router=express.Router()
    router.use(requireAuth)
    router.use((req,res,next)=>{res.set('Cache-Control','no-store');next()})
    const handler=fn=>async(req,res)=>{
        try { res.json({ok:true,...await fn(req)}) }
        catch(error){
            // Never send errors from the database/upstream (may contain private text).
            if(error?.isTrialError) return res.status(error.status).json({ok:false,code:error.code})
            return res.status(500).json({ok:false,code:'TRIAL_INTERNAL_ERROR'})
        }
    }
    router.get('/config',handler(req=>service.config(req.userId)))
    router.get('/sessions',handler(req=>({trials:service.list(req.userId)})))
    router.post('/sessions',handler(async req=>({trial:await service.start(req.userId,req.body||{})})))
    router.get('/sessions/:id',handler(req=>({trial:service.get(req.userId,req.params.id)})))
    router.delete('/sessions/:id',handler(req=>service.discard(req.userId,req.params.id)))
    router.post('/sessions/:id/chat',handler(req=>service.chat(req.userId,req.params.id,req.body||{})))
    return router
}
module.exports=createModelTrialRouter

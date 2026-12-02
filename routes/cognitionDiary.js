'use strict'
const crypto = require('node:crypto')
const express = require('express')
const { matchesExpectedUserId } = require('../services/agentIdentity')
const { drainOneCognitionDiaryJob } = require('../services/diary/cognitionDiaryService')
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
function equalToken(a,b) {
    if(typeof a!=='string'||typeof b!=='string'||!a||!b)return false
    const x=Buffer.from(a),y=Buffer.from(b)
    return x.length===y.length&&crypto.timingSafeEqual(x,y)
}
function createCognitionDiaryRouter({supabase,callModel,getSettings,
    drainDiary=drainOneCognitionDiaryJob,
    expectedSecret=process.env.COGNITION_TICK_SECRET,
    expectedUserId=process.env.HERMIT_STAR_USER_ID}={}) {
    const router=express.Router()
    router.post('/diary-drain',async(req,res)=>{
        if (!expectedSecret || expectedSecret.length<24 ||
            !equalToken(req.get('x-cognition-secret'),expectedSecret)) {
            return res.status(401).json({ok:false,error:'Unauthorized'})
        }
        if(!supabase || typeof callModel!=='function' || !UUID_RE.test(expectedUserId||'')) {
            return res.status(503).json({ok:false,error:'DIARY_DRAIN_UNAVAILABLE'})
        }
        const input=req.body||{}
        if(!UUID_RE.test(input.userId||'') || !matchesExpectedUserId(input.userId,expectedUserId) ||
           (input.agentId!=null&&input.agentId!=='star')) {
            return res.status(403).json({ok:false,error:'DIARY_DRAIN_FORBIDDEN'})
        }
        try {
            const result=await drainDiary({
                supabase,userId:input.userId,agentId:'star',callModel,getSettings,
            })
            return res.json({ok:true,status:result.status,processed:result.processed===true})
        } catch (_) {
            console.warn('[cognition-diary] stage=drain; status=failed')
            return res.status(500).json({ok:false,error:'DIARY_DRAIN_FAILED'})
        }
    })
    return router
}
module.exports=createCognitionDiaryRouter

'use strict'
const express = require('express')

function createFormalChatModelRouter({ service, requireAuth }) {
    const router = express.Router()
    router.use((req,res,next) => { res.set('Cache-Control','no-store'); next() })
    router.use(requireAuth)
    const handle = fn => async (req,res) => {
        try { res.json({ ok:true, ...await fn(req) }) }
        catch (error) {
            const status = error?.isFormalModelError ? error.status : 500
            res.status(status).json({ ok:false, code: error?.isFormalModelError ? error.code : 'FORMAL_MODEL_INTERNAL_ERROR' })
        }
    }
    router.get('/', handle(req => service.status(req.userId)))
    router.put('/', handle(req => service.update(req.userId, req.body)))
    return router
}
module.exports = createFormalChatModelRouter

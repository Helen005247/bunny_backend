'use strict'
// Read-only model directory discovery. One request, no database, no inference.
function safeId(value) {
    return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,255}$/.test(value)
        ? value : null
}
async function discover(client, logger = console.log) {
    const start = Date.now()
    try {
        const page = await client.models.list()
        if (!Array.isArray(page?.data)) {
            logger('[model-discovery] '+JSON.stringify({outcome:'unexpected_response',elapsedMs:Date.now()-start}))
            return false
        }
        const ids = [...new Set(page.data.map(item => safeId(item?.id)).filter(Boolean))].sort()
        const result = {
            outcome: 'listed',
            elapsedMs: Date.now()-start,
            returnedCount: page.data.length,
            uniqueModelCount: ids.length,
            omittedInvalidIds: page.data.filter(item => !safeId(item?.id)).length,
            hasMore: typeof page.hasNextPage === 'function' ? page.hasNextPage() : null
        }
        logger('[model-discovery] '+JSON.stringify(result))
        for (const id of ids) logger('[model-id] '+JSON.stringify(id))
        return true
    } catch (error) {
        logger('[model-discovery] '+JSON.stringify({
            outcome:'error', elapsedMs:Date.now()-start,
            error:{status:Number.isInteger(error?.status)?error.status:null,
                code:safeId(error?.code),name:safeId(error?.name)}
        }))
        return false
    }
}
async function main() {
    require('dotenv').config({quiet:true})
    if (process.argv.length !== 2) throw new Error('unexpected_arguments')
    const { AI_API_KEY, AI_BASE_URL } = process.env
    if (!AI_API_KEY || !AI_BASE_URL) throw new Error('missing_api_config')
    const url = new URL(AI_BASE_URL)
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid_base_url')
    const OpenAI = require('openai')
    const client = new OpenAI({apiKey:AI_API_KEY,baseURL:AI_BASE_URL,maxRetries:0,timeout:45000})
    if (!await discover(client)) process.exitCode=1
}
if (require.main === module) main().catch(() => {
    console.error('[model-discovery] configuration_or_setup_error')
    process.exitCode=1
})
module.exports = { discover }

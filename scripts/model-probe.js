'use strict'
// One explicitly selected model, one synthetic request, no database or retries.
const { requestSummary, responseSummary, safeId, count } = require('../services/modelDiagnostics')
function buildRequest(model, effort = '') {
    if (!safeId(model)) throw new Error('invalid_model')
    if (!['','none','minimal','low','medium','high','xhigh'].includes(effort)) throw new Error('invalid_effort')
    const request = { model, input: '请只回复 HERMIT_PROBE_OK，不需要解释。' }
    if (effort) request.reasoning = { effort }
    return request
}
async function probe(client, request, logger = console.log) {
    const start = Date.now()
    try {
        const response = await client.responses.create(request)
        const output = typeof response?.output_text === 'string' ? response.output_text.trim() : ''
        const result = { outcome: output ? 'text_returned' : 'empty_text',
            exactEcho: output === 'HERMIT_PROBE_OK', elapsedMs: Date.now()-start,
            request: requestSummary(request), response: responseSummary(response) }
        logger('[model-probe] '+JSON.stringify(result))
        return !!output
    } catch (error) {
        logger('[model-probe] '+JSON.stringify({outcome:'error', elapsedMs:Date.now()-start,
            request:requestSummary(request), error:{status:count(error.status),code:safeId(error.code),name:safeId(error.name)}}))
        return false
    }
}
async function main() {
    require('dotenv').config({quiet:true})
    const request = buildRequest(process.argv[2], process.argv[3] || '')
    if (process.argv.length > 4) throw new Error('too_many_arguments')
    const { AI_API_KEY, AI_BASE_URL } = process.env
    if (!AI_API_KEY || !AI_BASE_URL) throw new Error('missing_api_config')
    const url = new URL(AI_BASE_URL)
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('invalid_base_url')
    const OpenAI = require('openai')
    const client = new OpenAI({apiKey:AI_API_KEY,baseURL:AI_BASE_URL,maxRetries:0,timeout:45000})
    if (!await probe(client,request)) process.exitCode=1
}
if (require.main === module) main().catch(() => { console.error('[model-probe] configuration_or_setup_error'); process.exitCode=1 })
module.exports = { buildRequest, probe }

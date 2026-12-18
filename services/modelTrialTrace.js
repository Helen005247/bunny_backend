'use strict'
const {randomUUID} = require('node:crypto')
// Client-generated correlation IDs must be UUIDs, not arbitrary strings.
const traceId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value) ? value : randomUUID()
function logTrial(id, event, fields = {}, logger = console.info) {
    // Only call with explicitly constructed metadata. Never pass request/error objects.
    try { logger('[model-trial] ' + JSON.stringify({trace_id:id,event,...fields})) } catch (_) {}
}
module.exports = {traceId,logTrial}

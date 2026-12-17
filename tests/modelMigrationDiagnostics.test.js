'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const {beginChatDiagnostics,logAttempt} = require('../services/modelDiagnostics')
const {buildRequest,probe} = require('../scripts/model-probe')
test('off by default; debug contains metadata but no private text',()=>{
    const data={settings:{system_prompt:'PRIVATE_SYSTEM',character_context:'PRIVATE_CHARACTER'},
        memorySummary:'PRIVATE_MEMORY',history:[{role:'user',content:'PRIVATE_MESSAGE'}],
        cleanMessage:'PRIVATE_MESSAGE',characterLore:'PRIVATE_LORE',storyLore:'',
        modelInput:'PRIVATE_SYSTEM PRIVATE_CHARACTER PRIVATE_MEMORY PRIVATE_LORE 用户：PRIVATE_MESSAGE',
        sections:['PRIVATE_SYSTEM','PRIVATE_MESSAGE']}
    assert.equal(beginChatDiagnostics(data,{}),null)
    const diag=beginChatDiagnostics(data,{MODEL_DIAGNOSTICS:'debug'})
    assert.equal(diag.context.memory.inInput,true)
    assert.equal(diag.context.history.inInput,true)
    assert.equal(diag.context.storyLore.inInput,false)
    const logs=[]
    logAttempt(diag,{model:'example',input:data.modelInput},{model:'example',output_text:'PRIVATE_REPLY',usage:{input_tokens:30}},null,1,5,x=>logs.push(x))
    assert.equal(logs.length,1)
    assert.ok(!logs[0].includes('PRIVATE_'))
    assert.ok(logs[0].includes('"inputTokens":30'))
    logAttempt(diag,{model:'example',input:data.modelInput},null,{status:503,message:'PRIVATE_ERROR'},2,8,x=>logs.push(x))
    assert.ok(!logs[1].includes('PRIVATE_'))
    assert.ok(logs[1].includes('"status":503'))
})
test('probe omits effort by default and does not rewrite IDs',()=>{
    assert.equal(buildRequest('provider/model-xhigh').model,'provider/model-xhigh')
    assert.equal(Object.hasOwn(buildRequest('example'),'reasoning'),false)
    assert.deepEqual(buildRequest('example','high').reasoning,{effort:'high'})
    assert.throws(()=>buildRequest('example','bad'))
})
test('probe sends exactly once on success and failure',async()=>{
    let n=0
    const logs=[]
    const request=buildRequest('example')
    const client={responses:{create:async r=>{n++;assert.equal(r,request);return {output_text:'HERMIT_PROBE_OK'}}}}
    assert.equal(await probe(client,request,x=>logs.push(x)),true)
    assert.equal(n,1)
    client.responses.create=async()=>{n++;throw {status:429,message:'secret'}}
    assert.equal(await probe(client,request,x=>logs.push(x)),false)
    assert.equal(n,2)
    assert.ok(!logs.join('').includes('secret'))
})
test('summary mode limits chat records per process',()=>{
    const data={modelInput:'',sections:[],history:[]}
    // One debug admission was consumed by the first test.
    assert.ok(beginChatDiagnostics(data,{MODEL_DIAGNOSTICS:'summary'}))
    assert.equal(beginChatDiagnostics(data,{MODEL_DIAGNOSTICS:'summary'}),null)
})

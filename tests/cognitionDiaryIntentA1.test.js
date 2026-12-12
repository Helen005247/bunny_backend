'use strict'
const test=require('node:test')
const assert=require('node:assert/strict')
const { buildCognitionInput,parseCognitionOutput } =require('../services/cognition/cognitionService')
const { parseDiaryIntent } = require('../services/cognition/diaryIntentDecision')
const now=new Date('2026-12-02T08:00:00.000Z')
const payload={ should_store:false,thought:'',thought_reason:'no_new_information',
    thread_action:{type:'none'},thread_reason:'no_continuation_value',significance:0.5,review_after:null }
const promptInput={now,state:{last_user_message_at:'2026-12-02T07:30:00Z',absence_checkpoint:0},
    wakeReasons:['periodic_autonomous'],messages:[{role:'user',text:'今天路上遇到一只猫',at:'2026-12-02T07:30:00Z'}],
    settings:{timezone:'Asia/Shanghai',system_prompt:'角色准则'},
    threadContext:{available:true,eligible:[],known:[]}}

test('real A1 prompt ALWAYS offers independent diary intent; no hidden shadow flag',()=>{
    const prompt=buildCognitionInput(promptInput)
    assert.match(prompt,/diary_intent/)
    assert.match(prompt,/独立于 Thought 和 Thread/)
    assert.match(prompt,/本轮仅提交意图，由 Diary 工作器承接写作并保存正文/)
    assert.doesNotMatch(prompt,/影子测试|shadow|不会创建日记、不会排队/)
    assert.match(prompt,/locked 表示不向用户前端展示/)
    assert.ok(prompt.length<17500)
})
test('real A1 write decision stands alone without Thought or Thread',()=>{
    const outcome=parseCognitionOutput(JSON.stringify({...payload,
        diary_intent:{action:'write',topic:' 路边的猫 ',focus:' 想记录那一刻的轻松 ',visibility:'locked'},
    }),now)
    assert.equal(outcome.shouldStore,false)
    assert.equal(outcome.threadAction.type,'none')
    assert.equal(outcome.diaryIntentInvalid,false)
    assert.deepEqual(outcome.diaryIntent,{action:'write',topic:'路边的猫',
        focus:'想记录那一刻的轻松',visibility:'locked'})
})
test('real A1 none and omitted intents do not force Diary',()=>{
    assert.equal(parseCognitionOutput(JSON.stringify({...payload,diary_intent:{action:'none'}}),now).diaryIntent.action,'none')
    const omitted=parseCognitionOutput(JSON.stringify(payload),now)
    assert.equal(omitted.diaryIntentProvided,false)
    assert.equal(omitted.diaryIntent.action,'none')
})
test('bad diary intent fails closed without cancelling a valid Thought',()=>{
    const bad=['write',[],{action:'append'},
        {action:'write',topic:'topic',focus:'focus'},
        {action:'write',topic:'topic',focus:'focus',visibility:'private'},
        {action:'write',topic:'',focus:'focus',visibility:'shared'},
        {action:'write',topic:'topic',focus:' ',visibility:'shared'},
        {action:'write',topic:'t'.repeat(101),focus:'focus',visibility:'shared'},
        {action:'write',topic:'topic',focus:'f'.repeat(401),visibility:'shared'},
        {action:'write',topic:'topic',focus:'focus',visibility:'shared',user_id:'forged'},
        {action:'none',topic:'not allowed'}]
    for(const value of bad){
        const result=parseCognitionOutput(JSON.stringify({...payload,
            should_store:true,thought:'独立的回想',diary_intent:value}),now)
        assert.equal(result.shouldStore,true)
        assert.equal(result.diaryIntent.action,'none')
        assert.equal(result.diaryIntentInvalid,true)
    }
})
test('parsed writer schema has no client IDs or raw source message fabrication',()=>{
    const choice=parseDiaryIntent({action:'write',topic:'事情',focus:'想法',visibility:'shared'})
    assert.equal(choice.intent.action,'write')
    assert.deepEqual(Object.keys(choice.intent).sort(),['action','focus','topic','visibility'])
})

test('A1 invites ordinary private expression, preserves both choices and does not prefill none',()=>{
    const prompt=buildCognitionInput(promptInput)
    assert.match(prompt,/感受、疑问、回忆、联想、琐事皆可/)
    assert.match(prompt,/不必重大或升华/)
    assert.match(prompt,/存或不存 Thought 均可写/)
    assert.match(prompt,/也不刻意避开/)
    assert.match(prompt,/不想写选 none/)
    const example=prompt.split('示例另填 diary_intent。')[1].split('thought_reason 只能选')[0]
    assert.doesNotMatch(example, /"diary_intent"\s*:/)
    assert.match(prompt,/diary_intent 必填/)
    assert.match(prompt,/"action":"write","topic":"主题","focus":"想写的内容","visibility":"shared"/)
    assert.match(prompt,/"action":"none"/)
    assert.match(prompt,/不得编造事件或泄露私密内容/)
})

test('D1 diary selects directly from shared cognition material, without forced topic difference',()=>{
    const prompt=buildCognitionInput(promptInput)
    assert.match(prompt,/从全部素材选题/)
    assert.match(prompt,/不默认沿用其主题，也不刻意避开/)
    assert.match(prompt,/存或不存 Thought 均可写/)
    assert.match(prompt,/不必重大或升华/)
    assert.match(prompt,/不想写选 none/)
})

test('D1 parser preserves same-topic and different-topic writing, Thought-only and no records',()=>{
    const thought='想起路上的猫'
    for (const topic of ['路上的猫','过去的共同回忆']) {
        for (const visibility of ['shared','locked']) {
            const intent={action:'write',topic,focus:'想记下自己的感受',visibility}
            const result=parseCognitionOutput(JSON.stringify({...payload,
                should_store:true,thought,diary_intent:intent}),now)
            assert.equal(result.shouldStore,true)
            assert.deepEqual(result.diaryIntent,intent)
        }
    }
    for (const should_store of [true,false]) {
        const result=parseCognitionOutput(JSON.stringify({...payload,should_store,
            thought:should_store?thought:'',diary_intent:{action:'none'}}),now)
        assert.equal(result.shouldStore,should_store)
        assert.equal(result.diaryIntent.action,'none')
    }
})

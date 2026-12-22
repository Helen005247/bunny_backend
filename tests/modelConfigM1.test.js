'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { getModel, getChatModel, getModelConfig, MODULE_MODEL_KEYS } = require('../services/modelConfig')
const { generateReaction } = require('../services/glance/reactionGenerator')

test('all language modules default to 6.1 when no overrides are set', () => {
    for (const key of MODULE_MODEL_KEYS) assert.equal(getModel(key, {}), 'gpt-6.1-sol')
})
test('global model reaches every module', () => {
    const env = { AI_MODEL: 'gpt-6.2-sol' }
    for (const key of MODULE_MODEL_KEYS) assert.equal(getModel(key, env), 'gpt-6.2-sol')
})
test('module override wins without changing other modules', () => {
    for (const key of MODULE_MODEL_KEYS) {
        const env = { AI_MODEL: 'provider/base', [key]: 'gpt-6.2-sol' }
        for (const other of MODULE_MODEL_KEYS) {
            assert.equal(getModel(other, env), other === key ? 'gpt-6.2-sol' : 'provider/base')
        }
    }
})
test('blank values inherit; model identifiers are not rewritten', () => {
    assert.equal(getModel('CHAT_MODEL', { AI_MODEL: '  gpt-6.2-sol ', CHAT_MODEL: ' ' }), 'gpt-6.2-sol')
    assert.equal(getModel('CHAT_MODEL', { AI_MODEL: ' ', CHAT_MODEL: ' ' }), 'gpt-6.1-sol')
    assert.equal(getModel('CHAT_MODEL', { CHAT_MODEL: 'provider/custom-model' }), 'provider/custom-model')
    assert.throws(() => getModel('AI_API_KEY', {}), /unknown_model_config_key/)
})
test('text and voice are independent, both inherit the global default', () => {
    const env = { AI_MODEL: 'old', CHAT_MODEL: 'text', VOICE_CHAT_MODEL: 'voice' }
    assert.equal(getChatModel('text', env), 'text')
    assert.equal(getChatModel('voice', env), 'voice')
    assert.equal(getChatModel('voice', { AI_MODEL: 'old', CHAT_MODEL: 'text' }), 'old')
})
test('effective configuration lists only model keys, never API credentials', () => {
    const cfg = getModelConfig({ AI_MODEL: 'old', DIARY_MODEL: 'new', AI_API_KEY: 'secret' })
    assert.equal(cfg.AI_MODEL, 'old')
    assert.equal(cfg.DIARY_MODEL, 'new')
    assert.equal(cfg.COGNITION_MODEL, 'old')
    assert.equal(Object.hasOwn(cfg, 'AI_API_KEY'), false)
    assert.equal(Object.keys(cfg).length, MODULE_MODEL_KEYS.length + 1)
})
test('Glance reaction passes module override into the existing request', async () => {
    const prior = process.env.GLANCE_REACTION_MODEL
    try {
        process.env.GLANCE_REACTION_MODEL = 'test-reaction-model'
        const result = await generateReaction({
            reactionInput: 'test input',
            callModelWithRetry: async (req, attempts) => {
                assert.deepEqual(req, { model: 'test-reaction-model', input: 'test input' })
                assert.equal(attempts, 2)
                return { output_text: 'test result' }
            }
        })
        assert.equal(result, 'test result')
    } finally {
        if (prior === undefined) delete process.env.GLANCE_REACTION_MODEL
        else process.env.GLANCE_REACTION_MODEL = prior
    }
})
test('active runtime language calls use the shared config; voice fallbacks agree', () => {
    const root = path.join(__dirname, '..')
    const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')
    const server = read('server.js')
    assert.equal((server.match(/model:\s*selectedChatModel/g) || []).length, 3)
    assert.ok(server.includes('formalChatModelService.forChat(req.userId, messageChannel)'))
    assert.ok(read('services/formalChatModel.js').includes('getChatModel(channel, env)'))
    assert.equal((server.match(/getModel\('GAME_MODEL'\)/g) || []).length, 2)
    assert.equal((server.match(/getModel\('REMINDER_MODEL'\)/g) || []).length, 2)
    for (const key of ['MEMORY_MODEL', 'PROACTIVE_MODEL']) assert.ok(server.includes(`getModel('${key}')`))
    const expected = {
        'services/cognition/cognitionService.js': ['COGNITION_MODEL', 2],
        'services/cognition/thoughtThreadDiscoveryP0.js': ['THREAD_MODEL', 1],
        'services/diary/cognitionDiaryService.js': ['DIARY_MODEL', 1],
        'services/diary/diaryWriter.js': ['DIARY_MODEL', 3],
        'services/diary/diaryPrivacy.js': ['DIARY_MODEL', 1],
        'services/diary/diaryAnnotationsAutonomy.js': ['DIARY_MODEL', 1],
        'services/glanceSemanticService.js': ['GLANCE_SEMANTIC_MODEL', 2],
        'services/glance/reactionGenerator.js': ['GLANCE_REACTION_MODEL', 1],
    }
    for (const [rel, [key, count]] of Object.entries(expected)) {
        const body = read(rel)
        assert.equal(body.split(`getModel('${key}')`).length - 1, count, rel)
        assert.equal(body.includes('gpt-5.6-sol'), false, rel)
    }
    assert.equal(server.includes('gpt-5.6-sol'), false)
})

test('6.1 global default does not override a separately pinned idle game model', () => {
    const cfg = getModelConfig({GAME_MODEL:'provider/legacy-game'})
    assert.equal(cfg.AI_MODEL, 'gpt-6.1-sol')
    assert.equal(cfg.CHAT_MODEL, 'gpt-6.1-sol')
    assert.equal(cfg.GAME_MODEL, 'provider/legacy-game')
    assert.equal(cfg.DIARY_MODEL, 'gpt-6.1-sol')
})

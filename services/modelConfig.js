'use strict'

// The global default applies only to the existing general-language model routes.
// A module override wins. Specialized vision, speech and embedding routes are
// intentionally outside this configuration. Read env at call time.
const DEFAULT_MODEL = 'gpt-5.6-sol'
const MODULE_MODEL_KEYS = Object.freeze([
    'CHAT_MODEL',
    'VOICE_CHAT_MODEL',
    'COGNITION_MODEL',
    'THREAD_MODEL',
    'DIARY_MODEL',
    'MEMORY_MODEL',
    'PROACTIVE_MODEL',
    'GLANCE_SEMANTIC_MODEL',
    'GLANCE_REACTION_MODEL',
    'REMINDER_MODEL',
    'GAME_MODEL',
])

function configuredValue(value) {
    return typeof value === 'string' ? value.trim() : ''
}

function getModel(key, env = process.env) {
    if (!MODULE_MODEL_KEYS.includes(key)) {
        throw new Error('unknown_model_config_key')
    }
    return configuredValue(env[key]) || configuredValue(env.AI_MODEL) || DEFAULT_MODEL
}

function getChatModel(channel, env = process.env) {
    return getModel(channel === 'voice' ? 'VOICE_CHAT_MODEL' : 'CHAT_MODEL', env)
}

function getModelConfig(env = process.env) {
    return Object.fromEntries([
        ['AI_MODEL', configuredValue(env.AI_MODEL) || DEFAULT_MODEL],
        ...MODULE_MODEL_KEYS.map(key => [key, getModel(key, env)]),
    ])
}

module.exports = { DEFAULT_MODEL, MODULE_MODEL_KEYS, getModel, getChatModel, getModelConfig }

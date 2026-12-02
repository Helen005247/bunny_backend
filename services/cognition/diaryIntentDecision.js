'use strict'

// Cognition × Diary A1/A2: permanently available, independent diary decision.
// No shadow mode, no forced diary, and malformed optional diary actions fail closed.
const MAX_TOPIC_LENGTH = 100
const MAX_FOCUS_LENGTH = 400
const INTENT_ACTIONS = new Set(['none', 'write'])
const VISIBILITIES = new Set(['shared', 'locked'])

function parseDiaryIntent(value) {
    const fallback = { action: 'none' }
    if (value === undefined || value === null) {
        return { intent: fallback, provided: false, invalid: false }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        !INTENT_ACTIONS.has(value.action)) {
        return { intent: fallback, provided: true, invalid: true }
    }
    if (value.action === 'none') {
        return Object.keys(value).every((key) => key === 'action')
            ? { intent: fallback, provided: true, invalid: false }
            : { intent: fallback, provided: true, invalid: true }
    }
    const keys = Object.keys(value)
    if (keys.length !== 4 ||
        !keys.every((key) => ['action', 'topic', 'focus', 'visibility'].includes(key)) ||
        typeof value.topic !== 'string' || typeof value.focus !== 'string' ||
        !VISIBILITIES.has(value.visibility)) {
        return { intent: fallback, provided: true, invalid: true }
    }
    const topic = value.topic.trim()
    const focus = value.focus.trim()
    if (!topic || !focus || topic.length > MAX_TOPIC_LENGTH ||
        focus.length > MAX_FOCUS_LENGTH) {
        return { intent: fallback, provided: true, invalid: true }
    }
    return {
        intent: { action: 'write', topic, focus, visibility: value.visibility },
        provided: true, invalid: false,
    }
}

module.exports = { parseDiaryIntent }

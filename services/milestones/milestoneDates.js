'use strict'

const MS_PER_DAY = 86400000
function validCalendarZone(value) {
    if (typeof value !== 'string' || !value.trim()) return null
    const zone = value.trim()
    try { new Intl.DateTimeFormat('en-US', {timeZone:zone}); return zone } catch { return null }
}
function localCalendarDate(value, timeZone) {
    if (value == null || value === '') return null
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return null
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
        timeZone, year:'numeric', month:'2-digit', day:'2-digit',
    }).formatToParts(date).map(p => [p.type,p.value]))
    return `${parts.year.padStart(4,'0')}-${parts.month}-${parts.day}`
}
function dayNumber(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
    const ms = Date.parse(`${value}T00:00:00.000Z`)
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10)===value ? ms/MS_PER_DAY : null
}
function readMetadata(value) {
    if (typeof value === 'string') { try { value=JSON.parse(value) } catch { return {} } }
    return value && typeof value==='object' && !Array.isArray(value) ? value : {}
}
function annualDate(anchor, year) {
    const prefix = String(year).padStart(4,'0')
    const candidate = `${prefix}${anchor.slice(4)}`
    // Feb 29 anniversaries are observed Feb 28 in non-leap years.
    if (anchor.endsWith('-02-29') && dayNumber(candidate)===null) return `${prefix}-02-28`
    return candidate
}
function projectMilestone(row, {today, timeZone, days}) {
    const metadata = readMetadata(row.metadata)
    const yearly = metadata.recurrence === 'yearly'
    // The explicit civil anchor preserves the intended date if the user's
    // time zone changes. Old one-off records keep their stored instant.
    const anchor = yearly && metadata.recurrence_date != null
        ? metadata.recurrence_date : localCalendarDate(row.event_date,timeZone)
    const anchorDay = dayNumber(anchor), todayDay = dayNumber(today)
    if (anchorDay===null || todayDay===null) return null
    let occurrence = anchor
    if (yearly) {
        let year = Math.max(Number(today.slice(0,4)), Number(anchor.slice(0,4)))
        occurrence = annualDate(anchor,year)
        if (occurrence < today) occurrence = annualDate(anchor,year+1)
    }
    const occurrenceDay = dayNumber(occurrence)
    if (occurrenceDay === null) return null
    const remaining = occurrenceDay - todayDay
    if (remaining < 0 || remaining > days || !Number.isFinite(remaining)) return null
    return {...row, metadata, recurrence:yearly?'yearly':'once', original_date:anchor,
        occurrence_date:occurrence, days_remaining:remaining,
        anniversary_years:yearly && metadata.category!=='birthday' && metadata.anniversary_count!==false
            ? Number(occurrence.slice(0,4))-Number(anchor.slice(0,4)) : null}
}
module.exports = {validCalendarZone,localCalendarDate,dayNumber,projectMilestone}

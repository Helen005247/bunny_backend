const { projectMilestone, localCalendarDate, validCalendarZone } = require('./milestoneDates')

function normalizeMilestoneInput({
    userId,
    agentId = 'star',
    title,
    description = null,
    eventDate,
    metadata = {},
}) {
    const normalizedUserId =
        typeof userId === 'string' ? userId.trim() : userId
    const normalizedAgentId =
        typeof agentId === 'string' ? agentId.trim() : agentId
    const normalizedTitle =
        typeof title === 'string' ? title.trim() : title

    if (!normalizedUserId) {
        throw new Error('创建 milestone 时缺少 user_id')
    }
    if (!normalizedAgentId) {
        throw new Error('创建 milestone 时缺少 agent_id')
    }
    if (!normalizedTitle) {
        throw new Error('创建 milestone 时缺少 title')
    }
    if (!eventDate) {
        throw new Error('创建 milestone 时缺少 event_date')
    }

    const parsedEventDate = new Date(eventDate)
    if (Number.isNaN(parsedEventDate.getTime())) {
        throw new Error('创建 milestone 时 event_date 无效')
    }
    if (
        metadata === null ||
        Array.isArray(metadata) ||
        typeof metadata !== 'object'
    ) {
        throw new Error('创建 milestone 时 metadata 必须是对象')
    }

    return {
        user_id: normalizedUserId,
        agent_id: normalizedAgentId,
        title: normalizedTitle,
        description:
            typeof description === 'string'
                ? description.trim() || null
                : description ?? null,
        event_date: parsedEventDate.toISOString(),
        metadata,
    }
}

async function createMilestone({
    supabase,
    userId,
    agentId = 'star',
    title,
    description = null,
    eventDate,
    metadata = {},
}) {
    if (!supabase) {
        throw new Error('创建 milestone 时缺少 supabase')
    }

    const milestone = normalizeMilestoneInput({
        userId,
        agentId,
        title,
        description,
        eventDate,
        metadata,
    })

    const { data, error } = await supabase
        .from('milestones')
        .insert(milestone)
        .select(
            'id, user_id, agent_id, title, description, event_date, metadata'
        )
        .single()

    if (error) {
        throw error
    }

    return data
}

async function getUpcomingMilestones({
    supabase,
    userId,
    agentId = 'star',
    days = 30,
    timeZone,
    now = new Date(),
}) {
    if (!supabase) throw new Error('读取 milestones 时缺少 supabase')
    if (!userId) throw new Error('读取 milestones 时缺少 user_id')
    if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error('invalid_milestone_days')
    // Other read-only consumers (including debug) can resolve the same stored
    // timezone without creating settings. Chat and cognition pass it directly.
    if (timeZone === undefined) {
        const {data, error} = await supabase.from('settings').select('timezone')
            .eq('user_id', userId).eq('session_id', 'global').maybeSingle()
        if (error) throw error
        timeZone = data?.timezone
    }
    const zone = validCalendarZone(timeZone) || 'UTC'
    const today = localCalendarDate(now, zone)
    if (!today) throw new Error('invalid_milestone_now')
    // Past anchor dates must remain eligible. Scope each read by owner/agent;
    // paginate to avoid silently missing older annual milestones.
    const results = [], pageSize = 200
    for (let offset = 0;; offset += pageSize) {
        const {data, error} = await supabase.from('milestones')
            .select('id, user_id, agent_id, title, description, event_date, metadata')
            .eq('user_id', userId).eq('agent_id', agentId)
            .order('id', {ascending: true}).range(offset, offset + pageSize - 1)
        if (error) throw error
        const rows = data || []
        for (const row of rows) {
            const occurrence = projectMilestone(row, {today, timeZone: zone, days})
            if (occurrence) results.push(occurrence)
        }
        if (rows.length < pageSize) break
    }
    return results.sort((a, b) => a.days_remaining - b.days_remaining || String(a.id).localeCompare(String(b.id)))
}

module.exports = {
    createMilestone,
    getUpcomingMilestones,
}

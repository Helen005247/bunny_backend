'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { projectMilestone } = require('../services/milestones/milestoneDates')
const { getUpcomingMilestones } = require('../services/milestones/milestoneService')
const { buildMilestoneContext, getMilestoneContext } = require('../services/milestones/milestoneContext')
const zone='Asia/Shanghai'
const row=(id,event_date,metadata={},title='Test',user_id='u',agent_id='star')=>({id,user_id,agent_id,event_date,metadata,title})
const engagement=row(1,'2025-12-31T16:00:00Z',{recurrence:'yearly',recurrence_date:'2026-01-01',category:'anniversary',relationship_type:'shared',importance:'high'}, '订婚戒指纪念日')
const projection=(r,today,days=365, timeZone=zone)=>projectMilestone(r,{today,days,timeZone})
test('new year eve, anniversary all day, next annual occurrence and original timestamp',()=>{
  for(const [today,date,n,years] of [['2026-12-31','2027-01-01',1,1],['2027-01-01','2027-01-01',0,1],['2027-01-02','2028-01-01',364,2]]){
    const r=projection(engagement,today); assert.equal(r.occurrence_date,date); assert.equal(r.days_remaining,n); assert.equal(r.anniversary_years,years); assert.equal(r.event_date,engagement.event_date)
  }
})
test('explicit calendar anchor survives timezone change; birthday never misstates age',()=>{
  const birthday=row(2,'2026-10-15T16:00:00Z',{recurrence:'yearly',recurrence_date:'2026-10-16',category:'birthday'})
  for(const tz of [zone,'America/Los_Angeles','UTC']){
    const r=projection(birthday,'2027-10-16',30,tz); assert.equal(r.occurrence_date,'2027-10-16'); assert.equal(r.anniversary_years,null)
  }
})
test('one-off remains nonrecurring and is available all local date; no implicit recurrence',()=>{
  const r=row(3,'2026-10-15T16:00:00Z',{category:'birthday'})
  assert.equal(projection(r,'2026-10-16',1).days_remaining,0)
  assert.equal(projection(r,'2026-10-17'),null)
  assert.equal(projection(r,'2027-10-16'),null)
})
test('future anchor not projected backwards; leap-day clamp; invalid date and range',()=>{
  const leap=row(4,'2024-02-29T12:00:00Z',{recurrence:'yearly',recurrence_date:'2024-02-29'})
  assert.equal(projection(leap,'2027-02-28',1).occurrence_date,'2027-02-28')
  assert.equal(projection(leap,'2028-02-28',1).occurrence_date,'2028-02-29')
  assert.equal(projection(leap,'2023-02-28',30),null)
  assert.equal(projection({...leap,metadata:{recurrence:'yearly',recurrence_date:'2024-02-30'}},'2027-02-28'),null)
  assert.equal(projection(engagement,'2026-12-01',30),null)
})
function db(rows){
  const seen=[];return {seen,from(table){
    const filters={};let start=0,end=199; const q={select(){return q},eq(k,v){filters[k]=v;return q},order(){return q},range(a,b){start=a;end=b;return q},maybeSingle(){seen.push({table,filters:{...filters}});return Promise.resolve({data:{timezone:zone}})},then(resolve,reject){seen.push({table,filters:{...filters}});return Promise.resolve({data:rows.filter(r=>Object.entries(filters).every(([k,v])=>r[k]===v)).slice(start,end+1)}).then(resolve,reject)}};return q
  }}
}
test('DB scoping, pagination and saved timezone; no old date cutoff',async()=>{
  const rows=[...Array.from({length:200},(_,i)=>row(i+5,'2020-01-01T00:00:00Z')),engagement,{...engagement,id:999,user_id:'else'},{...engagement,id:998,agent_id:'guai'}]
  const supabase=db(rows)
  const r=await getUpcomingMilestones({supabase,userId:'u',agentId:'star',days:30,now:new Date('2027-01-01T15:59:59Z')})
  assert.equal(r.length,1);assert.equal(r[0].days_remaining,0)
  assert.equal(supabase.seen.filter(x=>x.table==='milestones').length,2)
  for(const q of supabase.seen.filter(x=>x.table==='milestones'))assert.deepEqual(q.filters,{user_id:'u',agent_id:'star'})
  const next=await getUpcomingMilestones({supabase,userId:'u',agentId:'star',days:365,now:new Date('2027-01-01T16:00:00Z')})
  assert.equal(next[0].occurrence_date,'2028-01-01')
})
test('chat and compact cognition context both contain actual anniversary and original date',async()=>{
  const context=await getMilestoneContext({milestoneService:{getUpcomingMilestones},supabase:db([engagement]),userId:'u',agentId:'star',timeZone:zone,now:new Date('2027-01-01T05:00:00Z')})
  assert.match(context.text,/订婚戒指纪念日: today/);assert.match(context.text,/date: 2027-01-01/);assert.match(context.text,/original date: 2026-01-01/);assert.match(context.text,/years since original event: 1/)
  assert.match(context.cognitionText.slice(0,220),/今天 2027-01-01 订婚戒指纪念日，1周年/)
  assert.equal(context.surfacedMilestones[0].decision.attention,'high')
  assert.equal(buildMilestoneContext([]).hasUpcomingMilestones,false)
})

import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createHmac, randomBytes } from 'node:crypto'
import { createParser } from '../hooks/history.ts'
import { MAX_EXAMPLES, bump, tokenize, thresholdsFrom, levelFromWork, CORRECTION_RE } from '../hooks/learn.ts'

export const key = (salt,value) => createHmac('sha256',salt).update(value).digest('hex').slice(0,24)
export const signature = (text,salt) => tokenize(text).map(w=>key(salt,w))
const itemText = item => Array.isArray(item.content) ? item.content.map(part=>part?.text ?? '').join(' ') : ''

// Gli export di Codex usano sia eventi diretti sia item_completed.
// Dove mancano i contatori, i messaggi danno solo una stima del lavoro.
export async function parseCodex(rows) {
  const turns = []
  let cur, counters, fallback, messages, lastUsage, lastTotal, usageRecords
  for await (const row of rows) {
    let d = row
    if (typeof row === 'string') {
      try { d = JSON.parse(row) } catch { continue }
    }
    const p = d?.payload
    if (!p) continue
    if (d.type === 'session_meta' && (p.source?.subagent || p.forked_from_id)) return []
    const event = d.type === 'event_msg' ? p.type : ''
    if (event === 'task_started') {
      cur = {started:Date.parse(d.timestamp)||0,text:'',tools:0,edits:0,corrected:false,at:Date.parse(d.timestamp)||0}
      usageRecords = []
      counters = {reqs:0,out:0}
      fallback = {reqs:0,out:0}
      messages = {reqs:0,out:0}
      lastUsage = undefined
      lastTotal = undefined
    }
    if (!cur) continue
    const item = event === 'item_completed' ? p.item : null
    if (event === 'user_message' || item?.type === 'UserMessage') {
      const text = (item ? itemText(item) : p.message ?? '').trim()
      if (text && !cur.text) {
        cur.text = text
        if (turns.length && CORRECTION_RE.test(text)) turns.at(-1).corrected = true
      }
    }
    if (d.type === 'turn_context' || event === 'thread_settings_applied') {
      const settings = p.thread_settings ?? p
      cur.model = settings.model
      cur.effort = settings.effort ?? settings.reasoning_effort
    }
    if (event === 'agent_message' || item?.type === 'AgentMessage') {
      messages.reqs++
      messages.out += Math.ceil((item ? itemText(item) : p.message ?? '').length/4)
    }
    if (['FileChange','CommandExecution','McpToolCall','ImageView','WebSearch'].includes(item?.type)) {
      cur.tools++
      if (item.type === 'FileChange') cur.edits += item.changes?.length || 1
    }
    if (d.type === 'token_usage_record' && p.usage) {
      usageRecords.push({model:p.model,usage:p.usage})
      counters.reqs++
      counters.out += p.usage.output_tokens ?? 0
      cur.model = p.model ?? cur.model
      lastUsage = p.usage
    }
    if (event === 'token_count' && p.info?.last_token_usage?.output_tokens) {
      const total = p.info.total_token_usage?.total_tokens
      if (total && total === lastTotal) continue
      lastTotal = total
      fallback.reqs++
      fallback.out += p.info.last_token_usage.output_tokens
      if (!counters.reqs) lastUsage = p.info.last_token_usage
    }
    if (event === 'turn_aborted') cur = undefined
    if (event === 'task_complete') {
      const usage = counters.reqs ? counters : fallback.reqs ? fallback : messages
      if (cur.text && usage.reqs) turns.push({...cur,...usage,usageRecords,estimated:usage===messages,
        ctx:lastUsage?.input_tokens || 0, cached:lastUsage?.cached_input_tokens || 0,
        at: Date.parse(d.timestamp)||cur.at})
      cur = undefined
    }
  }
  return turns
}

export function* files(dir, depth) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir,{withFileTypes:true})) {
    const file = join(dir,entry.name)
    if (entry.isDirectory() && depth && !entry.name.includes('mem-observer')) yield* files(file,depth-1)
    if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file
  }
}

async function parseFile(path, claude) {
  const lines = createInterface({input:createReadStream(path),crlfDelay:Infinity})
  if (!claude) return parseCodex(lines)
  const parser = createParser()
  for await (const line of lines) parser.feed(line)
  return parser.finish()
}

export function readProfile(state) {
  const path = join(state,'profile.json')
  return existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) :
    {salt:randomBytes(32).toString('hex'),examples:[],sessions:{},thresholds:[6,20]}
}

export function save(state,name,value) {
  mkdirSync(state,{recursive:true,mode:0o700})
  const tmp = join(state,name+'.'+randomBytes(8).toString('hex'))
  writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flag:'wx'})
  renameSync(tmp,join(state,name))
}

export async function study(home,state,{claudeDir,force=false}={}) {
  const old = readProfile(state)
  const salt = old.salt
  const sessions = {}
  const reused = new Set()
  let examples = []
  let changed = force
  let skipped = 0
  const roots = [[join(home,'sessions'),3],[join(home,'archived_sessions'),3]]
  if (claudeDir) roots.push([join(claudeDir,'projects'),1,true])
  for (const [dir,depth,claude] of roots) {
    for (const path of files(dir,depth)) {
      const id = key(salt,path)
      const previous = old.sessions[id]
      let turns, mtimeMs
      try {
        const stat = statSync(path)
        mtimeMs = stat.mtimeMs
        const version = [mtimeMs,stat.size].join('-')
        if (!force && previous?.version===version) {
          sessions[id] = previous
          reused.add(id)
          continue
        }
        changed = true
        turns = await parseFile(path,claude)
        sessions[id] = {version,count:turns.length,claude:Boolean(claude)}
      } catch {
        skipped++
        if (previous) { sessions[id]=previous; reused.add(id) }
        continue
      }
      for (const turn of turns) {
        const {text,reqs,out,tools,edits,corrected,estimated,at} = turn
        const words = signature(text.slice(0,1500),salt)
        if (!words.length) continue
        examples.push({id,words,reqs,out,tools,edits,corrected,estimated,at:at||mtimeMs})
      }
    }
  }
  if (!changed && skipped===(old.skipped||0) && Object.keys(old.sessions).length===reused.size && !!old.claude===!!claudeDir) return old
  examples.push(...old.examples.filter(e=>reused.has(e.id)))
  examples = examples.sort((a,b)=>a.at-b.at).slice(-MAX_EXAMPLES)
  const thresholds = thresholdsFrom(examples)
  for (const ex of examples) {
    const base = levelFromWork(ex,thresholds)
    ex.level = ex.corrected ? bump(base) : base
  }
  const profile = {salt,examples,sessions,skipped,thresholds,claude:Boolean(claudeDir)}
  save(state,'profile.json',profile)
  return profile
}

export async function recent(home,session) {
  if (!session) return {}
  const path = [...files(join(home,'sessions'),3)].find(p=>p.endsWith('-'+session+'.jsonl'))
  if (!path) return {}
  const turns = await parseFile(path,false)
  const last = turns.at(-1)
  if (!last) return {}
  // La presenza del prefisso nel turno seguente non è garantita.
  const warm = Date.now()-last.at < 5*60_000 ? last.cached : 0
  return {current:last.model,ctx:last.ctx,warm,effort:last.effort}
}

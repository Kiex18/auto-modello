import { join } from 'node:path'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { files, key, parseCodex } from './history.mjs'
import { qualityChoice, reference } from './quality.mjs'
import { rates } from './router.mjs'
import { bump, levelFromWork, thresholdsFrom } from '../hooks/learn.ts'
import { LEVEL_NAMES } from '../hooks/tiers.ts'

export function cost(model,usage,cold=false) {
  const [input,read,out] = rates[model]
  const cached = cold ? 0 : usage.cached_input_tokens || 0
  return ((usage.input_tokens-cached)*input + cached*read + usage.output_tokens*out)/1e6
}

// Riproduzione locale a parità di lavoro. Nessuna chiamata a Codex o salvataggio dei prompt.
export async function simulate(home,profile,pool) {
  const baseModel=reference(pool).model
  const result = {chats:0,turns:0,calls:0,input:0,cached:0,output:0,reasoning:0,base:0,projected:0,under:0,choices:{}}
  for (const root of ['sessions','archived_sessions']) {
    for (const path of files(join(home,root),3)) {
      const turns = await parseCodex(createInterface({input:createReadStream(path),crlfDelay:Infinity}))
      if (!turns.some(t=>t.usageRecords.length)) continue
      const id = key(profile.salt,path)
      const other = profile.examples.filter(e=>e.id!==id)
      const thresholds = thresholdsFrom(other)
      const examples = other.map(e=>{
        const level=levelFromWork(e,thresholds)
        return {...e,level:e.corrected ? bump(level) : level}
      })
      let previous, lastWork, last, counted=false
      for (const turn of turns) {
        const records=turn.usageRecords
        if (!records.length || records.some(r=>!Object.hasOwn(rates,r.model))) {
          previous=lastWork=last=undefined
          continue
        }
        const ctx = {previous,lastWork,current:previous?.model,ctx:last?.ctx||0,
          warm:last && turn.started-last.at < 300000 ? last.cached : 0}
        const d=await qualityChoice(turn.text,pool,{examples,salt:profile.salt},ctx)
        if (!counted) result.chats++
        counted=true
        result.turns++
        result.choices[d.model]=(result.choices[d.model]||0)+1
        const work=levelFromWork(turn,thresholds)
        if (d.check && LEVEL_NAMES.indexOf(work)-LEVEL_NAMES.indexOf(d.level)>=2) result.under++
        for (const [i,{model,usage}] of records.entries()) {
          result.calls++
          result.input+=usage.input_tokens
          result.cached+=usage.cached_input_tokens||0
          result.output+=usage.output_tokens
          result.reasoning+=usage.reasoning_output_tokens||0
          result.base+=cost(baseModel,usage)
          result.projected+=cost(d.model,usage,i===0 && (previous ? previous.model!==d.model : d.model!==baseModel))
        }
        previous=d
        last=turn
        if (d.level!=='veloce') lastWork=d
      }
    }
  }
  return result
}

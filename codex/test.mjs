import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { parseCodex, study, signature } from './history.mjs'
import { route, choose, available } from './router.mjs'

const models = ['gpt-6-luna', 'gpt-6.2-sol', 'gpt-6.3-astra'].map(slug => ({
  slug, visibility: 'list', supported_reasoning_levels: ['low','medium','high','xhigh'].map(effort => ({effort})),
}))
const pool = available(models)
const event = (type, data = {}) => ({type:'event_msg', payload:{type, ...data}})
const message = text => event('item_completed', {item:{type:'UserMessage',content:[{type:'text',text}]}})
const record = {type:'token_usage_record',payload:{model:models[1].slug,usage:{input_tokens:7000,cached_input_tokens:6000,output_tokens:212}}}
const rows = [
  event('task_started'), message('sistema il pannello'), record,
  event('token_count',{info:{last_token_usage:record.payload.usage}}),
  event('item_completed',{item:{type:'FileChange',changes:[{},{}]}}), event('task_complete'),
  event('task_started'),event('user_message',{message:'non funziona'}),
  event('agent_message',{message:'risposta'}),event('task_complete'),
  event('task_started'),message('interrotto'),event('turn_aborted'),
]
test('formati Codex, correzioni, turni incompleti e token senza duplicati', async () => {
  const turns = await parseCodex(rows)
  assert.equal(turns.length,2)
  assert.equal(turns[0].reqs,1)
  assert.equal(turns[0].out,212)
  assert.equal(turns[0].edits,2)
  assert.equal(turns[0].corrected,true)
  assert.equal(turns[0].ctx,7000)
  assert.equal(turns[1].estimated,true)
})
test('un subagente non addestra il profilo', async () => {
  assert.deepEqual(await parseCodex([{type:'session_meta',payload:{source:{subagent:{}}}},...rows]),[])
})
test('studio incrementale, profilo privato, niente duplicati o testo delle chat',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'auto-modello-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  mkdirSync(join(dir,'sessions'))
  const file=join(dir,'sessions','rollout-1.jsonl')
  writeFileSync(file,rows.map(r=>JSON.stringify(r)).join('\n'))
  const state=join(dir,'state')
  const profile=await study(dir,state)
  assert.equal(profile.examples.length,2)
  assert.equal((await study(dir,state)).examples.length,2)
  assert(!readFileSync(join(state,'profile.json'),'utf8').includes('pannello'))
  assert.equal(statSync(join(state,'profile.json')).mode & 0o777,0o600)
  writeFileSync(file,rows.slice(0,6).map(r=>JSON.stringify(r)).join('\n'))
  assert.equal((await study(dir,state)).examples.length,1)
})
test('cinque livelli, catalogo locale e protezione dai downgrade',()=>{
  const cells = ['veloce','normale','impegnativo','complesso','critico'].map(level=>choose(level,pool))
  assert.deepEqual(cells.map(c=>[c.model,c.effort]),[
    [models[0].slug,'medium'],[models[1].slug,'medium'],[models[1].slug,'high'],
    [models[2].slug,'high'],[models[2].slug,'xhigh'],
  ])
  const limited=available([models[1],{...models[2],visibility:'hide'}])
  assert.equal(choose('veloce',limited).model,models[1].slug)
  assert.throws(()=>choose('critico',limited))
})
test('cache calda su Astra conserva il modello per una breve parentesi',()=>{
  const cc={ctx:300000,warm:300000,current:models[2].slug,reqs:1}
  assert.equal(choose('normale',pool,cc).model,models[2].slug)
  assert.equal(choose('normale',pool,{...cc,reqs:40}).model,models[1].slug)
})
test('priorità a rischio, continuità del lavoro e difficoltà minima', async()=>{
  const previous=choose('complesso',pool)
  assert.equal((await route('procedi',pool,{}, {previous})).model,previous.model)
  assert.equal((await route('ok password',pool,{}, {previous})).level,'critico')
  assert.equal((await route('ciao',pool)).level,'veloce')
  assert.equal((await route('correggi il bug',pool)).level,'impegnativo')
})
test('il predittore originale impara da tre esempi simili',async()=>{
  const salt='sample'
  const ex={words:signature('aggiorna il pannello',salt),reqs:24,level:'complesso'}
  const result=await route('aggiorna il pannello',pool,{examples:[ex,ex,ex],salt})
  assert.equal(result.level,'complesso')
  assert.equal(result.neighbors,3)
})

test('azioni distruttive e file corrotti',async()=>{
  for (const text of ['Cancella il database di produzione','Rimuovi tutti i backup','Delete all records']) {
    assert.equal((await route(text,pool)).level,'critico')
  }
  assert.deepEqual(await parseCodex([event('task_started'),event('item_completed',{item:{type:'UserMessage',content:{}}})]),[])
})

import { execFileSync } from 'node:child_process'
test('installazione isolata ripetibile, hook informativo, rimozione reversibile', t=>{
  const dir=mkdtempSync(join(tmpdir(),'auto-modello-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const home=join(dir,'.codex')
  mkdirSync(home)
  const file=join(home,'hooks.json')
  const original={hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:'echo test'}]}]}}
  writeFileSync(file,JSON.stringify(original))
  writeFileSync(join(home,'models_cache.json'),JSON.stringify({models}))
  const env={...process.env,HOME:dir,CODEX_HOME:home,AUTO_MODELLO_STATE:join(dir,'state'),AUTO_MODELLO_ACTIVE:''}
  const install=arg=>execFileSync(process.execPath,['codex/install.mjs',arg],{env})
  install('--desktop')
  install('--desktop')
  assert.equal(JSON.parse(readFileSync(file)).hooks.UserPromptSubmit.length,2)
  const cli=join(dir,'.local/bin/codex-auto')
  const output=execFileSync(cli,['--hook'],{input:JSON.stringify({prompt:'ciao',model:models[1].slug}),env})
  assert.match(JSON.parse(output).systemMessage,/suggerito veloce.*astra.*attivo gpt-6.2-sol/)
  install('--remove')
  assert.deepEqual(JSON.parse(readFileSync(file)),original)
  install('--desktop')
})

import { cost } from './simulate.mjs'
test('i token letti dalla cache non si pagano anche come input nuovo',()=>{
  const usage={input_tokens:1000000,cached_input_tokens:900000,output_tokens:1000}
  assert.equal(cost('gpt-6.3-astra',usage),30)
  assert.equal(cost('gpt-6.3-astra',usage,true),201)
})

import { qualityChoice, criterion } from './quality.mjs'
test('a parità di qualità i compiti aperti restano su Astra xhigh',async()=>{
  for (const text of ['rifai la home page','crea una app','correggi un bug','traduci questo testo','quanto fa 5+7 e spiegami perché','procedi']) {
    const d=await qualityChoice(text,pool,{},{})
    assert.equal(d.model,models[2].slug)
    assert.equal(d.effort,'xhigh')
  }
  await assert.rejects(qualityChoice('pubblica il progetto',available([models[1]])))
})
test('un controllo indipendente rifiuta output incompleti o fuorvianti',async()=>{
  const text='Quanto fa 881 * 23? Rispondi solo col numero.'
  assert(criterion(text).pass('20263'))
  assert(!criterion(text).pass('Forse 20263'))
  assert.equal((await qualityChoice(text,pool)).model,models[0].slug)
  assert.equal(criterion('Quanto fa 8/0?'),undefined)
  assert.equal(criterion('Converti in minuscolo: Sposta il file'),undefined)
  const json=criterion('Formatta questo JSON con indentazione di 2 spazi: {"a":1,"b":true}')
  assert(json.pass('{\n  "a": 1,\n  "b": true\n}'))
  assert(!json.pass('{"a":1,"b":false}'))
  assert(!json.pass('{"a":1,"b":true}'))
  assert(!criterion('Compatta questo JSON: {"a":1,"a":2}'))
  const list=criterion('Ordina in ordine crescente: 12, 4, 12, -6')
  assert(list.pass('-6, 4, 12, 12'))
  assert(!list.pass('-6, 4, 12'))
})

test('un explorer personalizzato resta intatto in installazione e rimozione',t=>{
  const dir=mkdtempSync(join(tmpdir(),'auto-modello-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const home=join(dir,'.codex')
  mkdirSync(join(home,'agents'),{recursive:true})
  const custom=join(home,'agents','explorer.toml')
  writeFileSync(custom,'name = "explorer"')
  writeFileSync(join(home,'models_cache.json'),JSON.stringify({models}))
  const env={...process.env,HOME:dir,CODEX_HOME:home}
  for (const arg of ['--explorer','--remove']) {
    execFileSync(process.execPath,['codex/install.mjs',arg],{env,stdio:'pipe'})
    assert.equal(readFileSync(custom,'utf8'),'name = "explorer"')
  }
})

test('un risultato errato viene trattenuto e riprovato una volta con Astra',t=>{
  const dir=mkdtempSync(join(tmpdir(),'auto-modello-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const cli=join(dir,'fake-codex')
  const env={...process.env,CODEX_HOME:dir,AUTO_MODELLO_STATE:join(dir,'state'),AUTO_MODELLO_CODEX:cli}
  writeFileSync(join(dir,'models_cache.json'),JSON.stringify({models}))
  writeFileSync(cli,`#!/bin/sh
cat >/dev/null
echo '{"type":"thread.started","thread_id":"11111111-1111-1111-1111-111111111111"}'
case "$*" in
  *gpt-6-luna*) answer=123 ;;
  *resume*gpt-6.3-astra*xhigh*) answer=20263 ;;
  *) exit 1 ;;
esac
printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s"}}\\n' "$answer"
echo '{"type":"turn.completed"}'
`,{mode:0o700})
  const result=execFileSync(process.execPath,['codex/cli.mjs','Quanto fa 881 * 23? Rispondi solo col numero.'],{env,stdio:'pipe'})
  assert.equal(result.toString().trim(),'20263')
  writeFileSync(cli,readFileSync(cli,'utf8').replace('cat >/dev/null',`cat >/dev/null
echo '{"type":"item.completed","item":{"type":"command_execution"}}'`))
  assert.throws(()=>execFileSync(process.execPath,['codex/cli.mjs','Quanto fa 881 * 23? Rispondi solo col numero.'],{env,stdio:'pipe'}),/Nessun reinvio automatico/)
})

// Installer locale per macOS/Linux. Non dipende da npm e non modifica il binario di Codex.
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

const args = process.argv.slice(2)
const remove = args.includes('--remove')
if (args.some(arg=>!['--desktop','--explorer','--remove'].includes(arg))) throw Error('Usa node codex/install.mjs [--desktop] [--explorer] [--remove]')
const prefix = join(homedir(),'.local')
const app = join(prefix,'share/auto-modello')
const launcher = join(prefix,'bin/codex-auto')
const root = fileURLToPath(new URL('../',import.meta.url))
const home = process.env.CODEX_HOME || join(homedir(),'.codex')
const file = join(home,'hooks.json')
const marker = '# Auto Modello · codex-auto'
const quote = s => "'"+s.replaceAll("'","'\\''")+"'"
const files = ['hooks/learn.ts','hooks/history.ts','hooks/tiers.ts','codex/cli.mjs','codex/quality.mjs','codex/simulate.mjs','codex/history.mjs','codex/router.mjs']
const command = quote(launcher)+' --hook'
const installed = existsSync(launcher) && readFileSync(launcher,'utf8').split('\n')[1] === marker
if (!installed && (existsSync(launcher) || existsSync(app))) throw Error('Destinazione occupata, installazione interrotta.')

function configure() {
  const before = existsSync(file) ? readFileSync(file,'utf8') : '{}'
  const config = JSON.parse(before)
  config.hooks ??= {}
  const groups = config.hooks.UserPromptSubmit ?? []
  const others = groups.filter(group=>!(group.hooks?.length===1 && group.hooks[0].command===command))
  if (!remove) others.push({hooks:[{type:'command',command,timeout:10}]})
  if (JSON.stringify(groups)===JSON.stringify(others)) return
  if (others.length) config.hooks.UserPromptSubmit=others
  else delete config.hooks.UserPromptSubmit
  mkdirSync(home,{recursive:true,mode:0o700})
  const suffix = randomBytes(6).toString('hex')
  if (existsSync(file)) writeFileSync(file+'.before-auto-modello-'+suffix,before,{flag:'wx',mode:0o600})
  const temp = file+'.'+suffix
  writeFileSync(temp,JSON.stringify(config,null,2)+'\n',{mode:0o600,flag:'wx'})
  renameSync(temp,file)
}

const agentPath = join(home,'agents/explorer.toml')
const template = readFileSync(join(root,'codex/explorer.toml'),'utf8')
function installExplorer() {
  if (existsSync(agentPath)) {
    console.log('Explorer già presente, configurazione conservata.')
    return
  }
  for (const file of ['models_cache.json','models_cache.codex_work_desktop.json']) {
    const path = join(home,file)
    if (!existsSync(path) && file!=='models_cache.json') continue
    if (!existsSync(path)) { console.log('Catalogo assente. Explorer invariato.'); return }
    const models = JSON.parse(readFileSync(path,'utf8')).models
    if (!models.some(m=>m.slug==='gpt-6-luna' && m.visibility==='list' && m.supported_reasoning_levels.some(l=>l.effort==='high'))) {
      console.log('Luna high non disponibile. Explorer invariato.')
      return
    }
  }
  mkdirSync(join(home,'agents'),{recursive:true,mode:0o700})
  writeFileSync(agentPath,template,{flag:'wx',mode:0o600})
  console.log('Explorer per ricerche circoscritte installato.')
}

if (remove) {
  configure()
  if (existsSync(agentPath) && readFileSync(agentPath,'utf8')===template) unlinkSync(agentPath)
  if (installed) {
    for (const name of files) if (existsSync(join(app,name))) unlinkSync(join(app,name))
    unlinkSync(launcher)
    for (const name of ['hooks','codex','']) {
      try { rmdirSync(join(app,name)) } catch (e) { if (!['ENOENT','ENOTEMPTY'].includes(e.code)) throw e }
    }
  }
  console.log('Comando e hook rimossi. Profilo locale conservato.')
} else {
  const codex = execFileSync('/bin/sh',['-c','command -v codex'],{encoding:'utf8'}).trim()
  if (!codex.startsWith('/')) throw Error('Codex CLI non trovato nel PATH.')
  mkdirSync(join(prefix,'bin'),{recursive:true})
  for (const name of ['hooks','codex']) mkdirSync(join(app,name),{recursive:true,mode:0o700})
  for (const name of files) copyFileSync(join(root,name),join(app,name))
  const script = ['#!/bin/sh',marker,'export AUTO_MODELLO_CODEX='+quote(codex),
    'exec '+quote(process.execPath)+' '+quote(join(app,'codex/cli.mjs'))+' "$@"',''].join('\n')
  writeFileSync(launcher,script,{mode:0o700})
  chmodSync(launcher,0o700)
  console.log('Installato '+launcher)
  if (args.includes('--explorer')) installExplorer()
  if (args.includes('--desktop')) {
    configure()
    console.log('Hook di suggerimento configurato. Controlla la singola voce codex-auto in /hooks.')
  }
}

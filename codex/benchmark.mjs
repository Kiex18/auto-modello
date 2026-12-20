// Confronto esplicito, non eseguito dall'installer. Consuma quota per tre turni.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { cost } from './simulate.mjs'

const project = {
  'invoice.mjs': "import { net } from './prices.mjs'\nimport { encode } from './export.mjs'\nexport function invoice(rows) {\n  const due = rows.map(r => net(r.price, r.code))\n  return encode(due)\n}\n",
  'old.mjs': "export function net(price) { return price * 0.90 }\nexport function encode(values) { return values.join(',') }\n",
  'prices.mjs': "import { rate } from './rates.mjs'\nexport function net(value, code) {\n  const percent = rate(code)\n  return Math.round(value * (100 - percent) / 100)\n}\n",
  'rates.mjs': "const discounts = { start: 5, plus: 20, vip: 30 }\nexport function rate(code) {\n  return discounts[code] ?? 0\n}\n",
  'export.mjs': "export function encode(values) {\n  const cleaned = values.filter(v => v > 0)\n  return cleaned.join(';')\n}\n",
}
const prompt = 'Esplora soltanto i file .mjs nella cartella corrente, senza modificarli né eseguirli. Parti da invoice.mjs. Rispondi solo con un oggetto JSON senza Markdown. Campi: files (array di tutti i nomi file raggiungibili tramite import, incluso quello iniziale, in ordine alfabetico), unused (nome file non raggiungibile), round (file:riga dove si arrotonda, righe da 1), fallback (file:riga che gestisce codici sconosciuti), filter (file:riga che scarta gli importi nulli), output (stringa restituita da invoice con le righe [{"price":101,"code":"plus"},{"price":0,"code":"vip"},{"price":77,"code":"other"}]).'
const expected = {
  files:['export.mjs','invoice.mjs','prices.mjs','rates.mjs'],unused:'old.mjs',
  round:'prices.mjs:4',fallback:'rates.mjs:3',filter:'export.mjs:2',output:'81;77',
}
const runs=[['gpt-6.3-astra','xhigh'],['gpt-6.2-sol','high'],['gpt-6-luna','high']]
const cwd=mkdtempSync(join(tmpdir(),'auto-modello-benchmark-'))
try {
  for (const [file,source] of Object.entries(project)) writeFileSync(join(cwd,file),source)
  for (const [model,effort] of runs) {
    const run=spawnSync('codex',['exec','--json','--ephemeral','--ignore-user-config','--no-subagents',
      '--skip-git-repo-check','--sandbox','read-only','-m',model,'-c','model_reasoning_effort='+JSON.stringify(effort),
      '-c','skills.include_instructions=false','-c','web_search="disabled"','-'],
      {cwd,input:prompt,encoding:'utf8',timeout:120000,env:{...process.env,RUST_LOG:'off',AUTO_MODELLO_ACTIVE:'1'}})
    if (run.status!==0) throw Error(run.error?.message || run.stderr.slice(-400) || 'Turno non riuscito')
    const events=run.stdout.trim().split('\n').map(line=>JSON.parse(line))
    const answer=events.filter(e=>e.type==='item.completed' && e.item.type==='agent_message').at(-1)?.item.text
    const usage=events.find(e=>e.type==='turn.completed')?.usage
    let data
    try { data=JSON.parse(answer) } catch { data={} }
    const failed=Object.keys(expected).filter(k=>JSON.stringify(data?.[k])!==JSON.stringify(expected[k]))
    const pass=failed.length===0 && Object.keys(data||{}).length===6
    console.log(JSON.stringify({model,effort,pass,failed,usage,credits:usage ? cost(model,usage) : null}))
  }
} finally {
  rmSync(cwd,{recursive:true,force:true})
}

import { buildIndex, predict, CORRECTION_RE } from '../hooks/learn.ts'
import { DEFAULT_REQS, LEVELS, LEVEL_NAMES, pickDecision } from '../hooks/tiers.ts'
import { signature } from './history.mjs'

// Crediti per milione di token a velocità Standard. Le soglie di qualità sono euristiche.
// https://learn.chatgpt.com/docs/pricing
export const rates = {
  'gpt-6-luna':    [2.5, 0.25, 12.5],
  'gpt-5.6-luna':  [5, 0.5, 30],
  'gpt-6.2-sol':   [50, 2.5, 250],
  'gpt-6.1-sol':   [50, 2.5, 250],
  'gpt-6-sol':     [50, 5, 250],
  'gpt-6.3-astra': [200, 10, 1000],
  'gpt-6.2-astra': [200, 10, 1000],
  'gpt-6-astra':   [250, 25, 1250],
}
const efforts = ['low','medium','high','xhigh']
const power = { luna: [0,1,1,1], sol: [1,2,3,3], astra: [2,3,4,5] }
const outputFactor = [0.6,1,1.65,2.4]

export function available(models) {
  return Object.keys(rates).flatMap(model => {
    const row = models.find(m => m.slug === model && m.visibility === 'list')
    if (!row) return []
    return efforts.flatMap((effort,i) =>
      row.supported_reasoning_levels?.some(e => e.effort === effort)
        ? [{model, effort, power:power[model.split('-').at(-1)][i], window:row.context_window}]
        : [])
  })
}

export function choose(level, pool, context = {}) {
  const { ctx = 0, warm = 0, current, reqs = DEFAULT_REQS[level] } = context
  const need = LEVELS[level].difficulty
  const candidates = pool.filter(c => c.power >= need && (!c.window || ctx + 2000 < c.window))
  if (!candidates.length) throw Error('Nessuna combinazione adatta nel catalogo Codex. Controlla /model o avvia una nuova chat.')
  const score = cell => {
    const [input, cached, output] = rates[cell.model]
    const cold = Math.max(0, ctx - (cell.model === current ? warm : 0))
    const out = 1100 * outputFactor[efforts.indexOf(cell.effort)]
    const n = Math.max(1, reqs)
    // Il primo prefisso freddo costa input normale, i riusi successivi costano cache.
    return (n * (4000 * input + ctx * cached + out * output) + cold * (input - cached)) / 1e6
  }
  const {model, effort} = candidates.sort((a,b) => score(a)-score(b))[0]
  return {level,model,effort}
}

function localLevel(text) {
  if (/\b(cancell\w*|elimin\w*|rimuov\w*|svuot\w*|distrugg\w*|delete|drop|erase|wipe|remove|truncate)\b.{0,80}\b(db|database|dati|data|tabelle?|backup|produzione|production|records?|tables?)\b/is.test(text)) return 'critico'
  if (/\b(delete all|drop database|private key|sicurezza|security|pagament|pagare|carta di credito|dati sensibili|irreversible|production deployment)/i.test(text)) return 'critico'
  if (text.length > 1500 || /\b(architettur|architect|refactor|migra|multi[- ]?file|debug complesso|sistema distribuito|progetto completo|app completa|full.stack)/i.test(text)) return 'complesso'
  if (CORRECTION_RE.test(text) || text.length > 450 || /\b(bug|debug|implement|svilupp|codice|script|algoritm|crea|genera|analizza|integra|install|deploy|test|build|fix|github|modifica.*file)/i.test(text)) return 'impegnativo'
  if (/^(ciao( come stai)?|salve|buon(giorno|asera)|grazie( mille)?|hello|hi|thanks|ok)[!?.\s]*$/i.test(text)) return 'veloce'
  return 'normale'
}

export async function route(text, pool, profile = {}, context = {}) {
  text = text.trim()
  if (!text) throw Error('Richiesta vuota')
  const learned = profile.examples?.length
    ? predict(buildIndex(profile.examples), signature(text,profile.salt).join(' ')) : undefined
  const floor = localLevel(text)
  const {previous, lastWork} = context
  // Riutilizza la decisione di Claude per livello, continuità, rischio e allegati.
  // La matrice dei costi di Claude non viene usata per selezionare un modello Codex.
  const result = await pickDecision({
    text, previous, lastWork, learned, hasAttachments: Boolean(context.hasAttachments),
    classify: async () => LEVELS[floor].label,
  })
  if ((result === previous || result === lastWork) && floor !== 'critico') {
    if (pool.some(c=>c.model===result.model && c.effort===result.effort && (!c.window || (context.ctx || 0)+2000<c.window))) return result
    return choose(result.level,pool,context)
  }
  const level = LEVEL_NAMES[Math.max(LEVEL_NAMES.indexOf(floor),LEVEL_NAMES.indexOf(result.level))]
  return { ...choose(level,pool,{...context,reqs:learned?.reqs}), neighbors:learned?.neighbors ?? 0 }
}

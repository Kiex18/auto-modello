// Scelta di modello + impegno per ogni richiesta: si prende la cella
// (modello, effort) più economica che soddisfa la forza richiesta dalla difficoltà.
export type Model = 'haiku' | 'sonnet' | 'opus' | 'fable'
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export const MODELS: readonly Model[] = ['haiku', 'sonnet', 'opus', 'fable']
export const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'xhigh', 'max']

// Fable è a pagamento a parte: la scelta automatica non lo usa mai.
// Resta selezionabile solo a mano (/modello fable high).
export const AUTO_MODELS: readonly Model[] = ['haiku', 'sonnet', 'opus']

// Forza stimata 1-10 per cella. NON misurata: è un ordine coerente con le guide
// Anthropic (l'effort alto aiuta più dello scalino di modello, xhigh/max rendono poco
// in più, Haiku a low salta controlli). Da tarare con prove sui propri compiti.
export const POWER: Record<Model, Record<Effort, number>> = {
  haiku: { low: 2, medium: 3, high: 3.5, xhigh: 4, max: 4 },
  sonnet: { low: 4, medium: 5, high: 6, xhigh: 6.5, max: 6.5 },
  opus: { low: 5.5, medium: 6.5, high: 7.5, xhigh: 8, max: 8.2 },
  fable: { low: 7, medium: 7.8, high: 8.5, xhigh: 9, max: 9.2 },
}

// Prezzi $/MTok (docs models/overview): input, output, moltiplicatore lettura cache.
// Scrittura cache 1h (quella di Claude Code) = 2x input.
const IN_PRICE: Record<Model, number> = { haiku: 0.1, sonnet: 2, opus: 4, fable: 8 }
const OUT_PRICE: Record<Model, number> = { haiku: 0.5, sonnet: 10, opus: 20, fable: 40 }
const READ_MULT: Record<Model, number> = { haiku: 0.1, sonnet: 0.05, opus: 0.05, fable: 0.025 }
const WRITE_MULT = 2
// Token di output/thinking relativi per livello di effort (stima).
const EFFORT_TOKENS: Record<Effort, number> = { low: 0.5, medium: 1, high: 1.8, xhigh: 3, max: 5 }
// Una richiesta tipica (misurata su una sessione reale): ~10k token nuovi scritti in cache, ~1.1k di output.
const NEW_PER_REQ = 10_000
const OUT_PER_REQ = 1_100

// Costo in dollari di UNA richiesta con contesto ctx già in cache su quel modello.
export function requestCost(model: Model, effort: Effort, ctx: number): number {
  const read = ctx * IN_PRICE[model] * READ_MULT[model]
  const write = NEW_PER_REQ * IN_PRICE[model] * WRITE_MULT
  const out = OUT_PER_REQ * EFFORT_TOKENS[effort] * OUT_PRICE[model]
  return (read + write + out) / 1e6
}

// Costo una tantum di passare a un modello: riscrivere in cache la parte di
// contesto che quel modello non ha ancora (warm = prefisso ancora valido).
export function switchCost(model: Model, ctx: number, warm: number): number {
  return (Math.max(0, ctx - warm) * IN_PRICE[model] * WRITE_MULT) / 1e6
}

export interface Level {
  difficulty: 1 | 2 | 3 | 4 | 5
  need: number
  label: string
}

export const LEVELS = {
  veloce: { difficulty: 1, need: 2.5, label: 'veloce: solo chiacchiera o saluto, nessuna informazione da cercare, nessun file, nessun comando' },
  normale: { difficulty: 2, need: 4.5, label: 'normale: domanda su fatti, ricerca web, meteo, prezzi, notizie, orari, piccola modifica, comando singolo, correzione mirata' },
  impegnativo: { difficulty: 3, need: 5.8, label: 'impegnativo: bug fix, funzione o script nuovo, analisi dati, documento lungo, lavoro su alcuni file' },
  complesso: { difficulty: 4, need: 7.2, label: 'complesso: progetto con molti file, architettura, debug difficile, refactoring grande, design o video elaborato' },
  critico: { difficulty: 5, need: 8.5, label: 'critico: sicurezza, soldi, dati non recuperabili, ragionamento molto difficile, bug che resiste ai tentativi' },
} as const satisfies Record<string, Level>

export type LevelName = keyof typeof LEVELS
export const LEVEL_NAMES = Object.keys(LEVELS) as LevelName[]

export interface Decision {
  level: LevelName
  model: Model
  effort: Effort
}

export interface CostContext {
  ctx: number                              // token di contesto attuali
  expectedReqs: number                     // richieste previste per questo turno
  current?: Model                          // modello in uso
  warm?: Partial<Record<Model, number>>    // prefisso ancora in cache per modello
}

// Sceglie la cella (modello, effort) con forza >= need che costa meno sull'intero
// turno: richieste previste x costo per richiesta + costo del cambio di modello.
// Se nessuna basta, la più forte disponibile senza pagare "max" per poco.
export function chooseCell(need: number, cc: CostContext = { ctx: 0, expectedReqs: 4 }): { model: Model; effort: Effort } {
  const cells = AUTO_MODELS.flatMap(model => EFFORTS.map(effort => ({ model, effort, power: POWER[model][effort] })))
  const best = Math.max(...cells.map(c => c.power))
  const pool = cells.filter(c => c.power >= Math.min(need, best - 0.3))
  const total = (m: Model, e: Effort): number => {
    const warm = m === cc.current ? cc.ctx : (cc.warm?.[m] ?? 0)
    return cc.expectedReqs * requestCost(m, e, cc.ctx) + switchCost(m, cc.ctx, warm)
  }
  const pick = [...pool].sort((a, b) => total(a.model, a.effort) - total(b.model, b.effort))[0]
  return pick ? { model: pick.model, effort: pick.effort } : { model: 'opus', effort: 'high' }
}

// Richieste tipiche per livello quando la cronologia non dice di meglio.
export const DEFAULT_REQS: Record<string, number> = { veloce: 2, normale: 4, impegnativo: 10, complesso: 25, critico: 25 }

export function decide(level: LevelName, cc?: Partial<CostContext>): Decision {
  const full: CostContext = { ctx: 0, expectedReqs: DEFAULT_REQS[level] ?? 4, ...cc }
  return { level, ...chooseCell(LEVELS[level].need, full) }
}

const CONTINUE_LABEL = 'continua: risposta breve al messaggio precedente (sì, ok, vai, fallo, correggi questo)'

// Risposte brevi che proseguono il lavoro in corso: tenere la scelta evita di
// cambiare modello (un cambio rilegge il contesto senza cache).
const CONTINUE_RE = /^(s[iì]|ok(ay)?|va bene|vai|procedi|continua|fallo|fai pure|perfetto|grazie|yes|go|no)[\s!.,]*$/i

// Fatti recenti e azioni su file o sistema: mai sotto "normale", servono strumenti e verifica.
const TOOLS_RE = /\b(meteo|tempo di domani|prezz|notizi|oggi|domani|adesso|ultim[oi]|orari[oa]?|cerca|online|sito|link|url|file|cartella|comando|esegui|modifica|correggi|installa|scarica|apri|salva|git|npm|deploy)/i

// Solo parole che indicano rischio vero: "token" o "produzione" qui
// significano spesso altro (risparmio token, produzione video).
const CRITICAL_RE = /\b(password|credenzial|api[ -]?key|bonific|vulnerab|exploit|cancella(re)? tutto|rm -rf|irreversibil|audit di sicurezza|security review)/i

export function isLevelName(value: unknown): value is LevelName {
  return typeof value === 'string' && Object.hasOwn(LEVELS, value)
}

export type Classify = (text: string, labels: readonly string[]) => Promise<string | undefined>

export interface Learned {
  level: 'veloce' | 'normale' | 'impegnativo' | 'complesso'
  reqs: number
}

export interface DecisionInput {
  text: string
  previous?: Decision
  lastWork?: Decision
  hasAttachments: boolean
  classify: Classify
  learned?: Learned                 // previsione dalla cronologia dell'utente, se sicura
  cost?: Partial<CostContext>       // contesto, cache calde, modello in uso
}

const rank = (l: LevelName): number => LEVEL_NAMES.indexOf(l)

// 1) parole di rischio -> critico; 2) "continua" riprende l'ultimo lavoro;
// 3) cronologia dell'utente: se prevede alto si usa subito (niente classificatore),
//    se prevede basso si chiede anche al classificatore e vince il più alto;
// 4) fatti e file mai sotto "normale"; 5) cella più economica sull'intero turno.
export async function pickDecision(input: DecisionInput): Promise<Decision> {
  const { previous, lastWork, learned } = input
  const trimmed = input.text.trim()
  const resumed = lastWork ?? previous
  const cost = { ...input.cost, current: input.cost?.current ?? previous?.model }
  if (CRITICAL_RE.test(trimmed)) return decide('critico', cost)
  const needsTools = input.hasAttachments || TOOLS_RE.test(trimmed)
  if (previous && !needsTools && CONTINUE_RE.test(trimmed)) return resumed ?? previous

  let level: LevelName
  if (learned && rank(learned.level) >= rank('impegnativo')) {
    level = learned.level
  } else {
    const labels = [...LEVEL_NAMES.map(n => LEVELS[n].label), ...(previous ? [CONTINUE_LABEL] : [])]
    let answer: string | undefined
    try {
      answer = await input.classify(trimmed.slice(0, 4000), labels)
    } catch {
      answer = undefined
    }
    if (answer === CONTINUE_LABEL && previous && (!needsTools || resumed?.level !== 'veloce')) return resumed ?? previous
    const picked = LEVEL_NAMES.find(n => LEVELS[n].label === answer)
    // Nel dubbio si sale, non si scende: l'errore costa token, non risultati sbagliati.
    const classified: LevelName = picked ?? previous?.level ?? 'impegnativo'
    level = learned && rank(learned.level) > rank(classified) ? learned.level : classified
  }
  const floored: LevelName = needsTools && level === 'veloce' ? 'normale' : level
  return decide(floored, { ...cost, expectedReqs: learned?.reqs ?? DEFAULT_REQS[floored] ?? 4 })
}

// Apprendimento dalla cronologia dell'utente: ogni richiesta passata diventa un
// esempio (parole, livello di lavoro che ha richiesto, richieste al modello).
// Per una richiesta nuova si guardano le più simili (TF-IDF + coseno) e se ce ne
// sono abbastanza si usa il loro livello, senza chiamare il classificatore.

export type LearnedLevel = 'veloce' | 'normale' | 'impegnativo' | 'complesso'

export interface Example {
  words: string[]
  level: LearnedLevel
  reqs: number
}

export interface Observed {
  reqs: number     // chiamate al modello nel turno
  out: number      // token di output
  edits: number    // file scritti o modificati
  tools: number    // strumenti usati
}

export interface Prediction {
  level: LearnedLevel
  reqs: number
  neighbors: number
}

const ORDER: LearnedLevel[] = ['veloce', 'normale', 'impegnativo', 'complesso']
export const MAX_EXAMPLES = 2000
const K = 7
const MIN_SIM = 0.22
const MIN_NEIGHBORS = 3
const LEVEL_QUANTILE = 0.65

const STOP = new Set(
  ('che chi con per una uno gli le lo la il di da in su ma non sono come anche questo questa quello quella cosa ' +
    'fare fai fammi voglio vorrei poi quando dove perche cioe tipo allora ora adesso sempre tutto tutti mio mia ' +
    'the and for you with this that are was can have not but from what how').split(' '),
)

export function tokenize(text: string): string[] {
  const words = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter(w => w.length >= 3 && !STOP.has(w))
  return [...new Set(words)].slice(0, 60)
}

// Le correzioni ("non funziona", "ancora un bug") dicono che il turno prima non bastava.
export const CORRECTION_RE =
  /\b(non (funziona|va|parte|trova|vedo|mi (trova|da|fa))|ancora (un |dei |il |lo )?(bug|errore|problema)|sbagliat|errore|rifai|rifallo|di nuovo|non e (giusto|cosi)|doesn'?t work|still (broken|not)|wrong|broken)/i

// Quanto lavoro ha richiesto un turno. Il livello è relativo all'utente:
// soglie sui percentili del suo lavoro tipico, non numeri fissi.
export const workScore = (o: Observed): number => o.reqs + o.out / 1500 + 2 * o.edits

export function levelFromWork(o: Observed, thresholds: readonly [number, number]): LearnedLevel {
  if (o.reqs <= 1 && o.tools === 0 && o.edits === 0 && o.out < 400) return 'veloce'
  const w = workScore(o)
  if (w < thresholds[0]) return 'normale'
  if (w < thresholds[1]) return 'impegnativo'
  return 'complesso'
}

export function bump(level: LearnedLevel): LearnedLevel {
  return ORDER[Math.min(ORDER.indexOf(level) + 1, ORDER.length - 1)] ?? level
}

// Soglie al 40° e 80° percentile del lavoro dell'utente.
export function thresholdsFrom(observed: readonly Observed[]): [number, number] {
  const scores = observed.map(workScore).sort((a, b) => a - b)
  if (scores.length < 10) return [6, 20]
  const at = (q: number): number => scores[Math.min(scores.length - 1, Math.floor(q * scores.length))] ?? 0
  return [at(0.4), at(0.8)]
}

export interface Index {
  examples: readonly Example[]
  idf: Map<string, number>
  norms: number[]
}

export function buildIndex(examples: readonly Example[]): Index {
  const df = new Map<string, number>()
  for (const ex of examples) for (const w of ex.words) df.set(w, (df.get(w) ?? 0) + 1)
  const n = examples.length
  const idf = new Map<string, number>()
  for (const [w, c] of df) idf.set(w, Math.log((n + 1) / (c + 0.5)))
  const norms = examples.map(ex => Math.sqrt(ex.words.reduce((s, w) => s + (idf.get(w) ?? 0) ** 2, 0)) || 1)
  return { examples, idf, norms }
}

export function predict(index: Index, text: string): Prediction | undefined {
  const words = tokenize(text)
  if (words.length === 0 || index.examples.length === 0) return undefined
  const q = new Map(words.map(w => [w, index.idf.get(w) ?? 0]))
  const qNorm = Math.sqrt([...q.values()].reduce((s, v) => s + v * v, 0)) || 1
  const scored = index.examples
    .map((ex, i) => {
      const dot = ex.words.reduce((s, w) => s + (q.get(w) ?? 0) * (index.idf.get(w) ?? 0), 0)
      return { ex, sim: dot / (qNorm * (index.norms[i] ?? 1)) }
    })
    .filter(s => s.sim >= MIN_SIM)
    .sort((a, b) => b.sim - a.sim)
    .slice(0, K)
  if (scored.length < MIN_NEIGHBORS) return undefined

  // Quantile pesato 0,65: misurato sulla cronologia, sottostima meno della mediana.
  const total = scored.reduce((s, x) => s + x.sim, 0)
  const byLevel = [...scored].sort((a, b) => ORDER.indexOf(a.ex.level) - ORDER.indexOf(b.ex.level))
  let acc = 0
  const median = byLevel.find(x => (acc += x.sim) >= total * LEVEL_QUANTILE) ?? byLevel[byLevel.length - 1]
  if (!median) return undefined
  const reqs = scored.reduce((s, x) => s + x.sim * x.ex.reqs, 0) / total
  return { level: median.ex.level, reqs: Math.max(1, Math.round(reqs)), neighbors: scored.length }
}

// Aggiunge un esempio tenendo solo i più recenti.
export function remember(examples: readonly Example[], ex: Example): Example[] {
  return [...examples, ex].slice(-MAX_EXAMPLES)
}

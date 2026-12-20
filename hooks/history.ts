// Lettura della cronologia di Claude Code (~/.claude/projects/*/*.jsonl):
// ogni messaggio vero dell'utente diventa un turno con il lavoro osservato.
import { CORRECTION_RE, bump, levelFromWork, thresholdsFrom, tokenize, type Example, type Observed } from './learn.ts'

export interface Turn extends Observed {
  text: string
  corrected: boolean
}

export const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const SKIP_START = ['This session is being continued', '[Request interrupted', 'I hit my usage limit']

interface Row {
  type?: string
  isMeta?: boolean
  isSidechain?: boolean
  message?: { id?: string; content?: unknown; usage?: { output_tokens?: number } }
}

function userText(d: Row): string | undefined {
  if (d.type !== 'user' || d.isMeta || d.isSidechain) return undefined
  const c = d.message?.content
  let text = ''
  if (typeof c === 'string') text = c
  else if (Array.isArray(c)) {
    if (c.some(x => x && typeof x === 'object' && (x as { type?: string }).type === 'tool_result')) return undefined
    text = c
      .filter(x => x && typeof x === 'object' && (x as { type?: string }).type === 'text')
      .map(x => (x as { text?: string }).text ?? '')
      .join(' ')
  } else return undefined
  text = text.trim()
  if (!text || text.startsWith('<') || SKIP_START.some(s => text.startsWith(s))) return undefined
  return text
}

export interface TranscriptParser {
  feed: (line: string) => void
  finish: () => Turn[]
}

// Parser a righe: si può alimentare a pezzi (la cronologia si legge a blocchi).
export function createParser(): TranscriptParser {
  const turns: Turn[] = []
  let cur: Turn | undefined
  let ids = new Set<string>()
  const feed = (line: string): void => {
    if (!line) return
    let d: Row
    try {
      d = JSON.parse(line) as Row
    } catch {
      return
    }
    const text = userText(d)
    if (text !== undefined) {
      if (cur && CORRECTION_RE.test(text)) cur.corrected = true
      cur = { text: text.slice(0, 1500), reqs: 0, out: 0, edits: 0, tools: 0, corrected: false }
      ids = new Set()
      turns.push(cur)
      return
    }
    if (!cur || d.type !== 'assistant' || d.isSidechain || !d.message) return
    const id = d.message.id ?? ''
    if (d.message.usage && !ids.has(id)) {
      ids.add(id)
      cur.reqs += 1
      cur.out += d.message.usage.output_tokens ?? 0
    }
    const content = Array.isArray(d.message.content) ? d.message.content : []
    for (const block of content as Array<{ type?: string; name?: string }>) {
      if (block?.type !== 'tool_use') continue
      cur.tools += 1
      if (block.name && EDIT_TOOLS.has(block.name)) cur.edits += 1
    }
  }
  return { feed, finish: () => turns.filter(t => t.reqs > 0) }
}

export function parseTranscript(lines: Iterable<string>): Turn[] {
  const parser = createParser()
  for (const line of lines) parser.feed(line)
  return parser.finish()
}

// Turni -> esempi. Soglie relative all'utente; un turno seguito da una
// correzione vale un livello in più (quello che ha avuto non bastava).
export function buildExamples(turns: readonly Turn[]): { examples: Example[]; thresholds: [number, number] } {
  const thresholds = thresholdsFrom(turns)
  const examples = turns
    .map(t => {
      const base = levelFromWork(t, thresholds)
      return { words: tokenize(t.text), level: t.corrected ? bump(base) : base, reqs: t.reqs }
    })
    .filter(ex => ex.words.length > 0)
  return { examples, thresholds }
}

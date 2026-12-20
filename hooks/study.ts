// Studio della cronologia in sottofondo: legge ~/.claude/projects/*/*.jsonl a
// blocchi da 4 MiB, un blocco per scatto di timer, così nessun hook supera il
// suo tempo. Tutto resta sul computer: nessun testo viene inviato a un modello.
import type { EngineInterface } from 'claude-code'

import { buildExamples, createParser, type Turn, type TranscriptParser } from './history'
import { MAX_EXAMPLES, type Example } from './learn'

const CHUNK = 4 * 1024 * 1024
const TICK_MS = 150
const MAX_FILE_BYTES = 400 * 1024 * 1024
const NEWLINE = 0x0a
const DECODER = new TextDecoder()
// Uint8Array.fromBase64 esiste nell'ambiente delle mod ma non ancora nei tipi TS.
const fromBase64 = (b64: string): Uint8Array =>
  (Uint8Array as unknown as { fromBase64: (s: string) => Uint8Array }).fromBase64(b64)

export interface Profile {
  examples: Example[]
  thresholds: [number, number]
  sessions: number
  learnedAt: number
}

interface FileJob {
  path: string
  size: number
  mtimeMs: number
}

async function listTranscripts($: EngineInterface): Promise<FileJob[]> {
  const home = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? `${(await $.env.get('HOME')) ?? ''}/.claude`
  const root = `${home.replace(/\/$/, '')}/projects`
  const dirs = (await $.fs.list(root)).filter(d => d.kind === 'dir' && !d.name.includes('mem-observer'))
  const jobs: FileJob[] = []
  for (const dir of dirs) {
    const entries = await $.fs.list(`${root}/${dir.name}`)
    for (const f of entries) {
      if (f.kind === 'file' && f.name.endsWith('.jsonl') && f.size <= MAX_FILE_BYTES) {
        jobs.push({ path: `${root}/${dir.name}/${f.name}`, size: f.size, mtimeMs: f.mtimeMs })
      }
    }
  }
  return jobs.sort((a, b) => a.mtimeMs - b.mtimeMs)
}

// Avvia lo studio; onProgress riceve la percentuale, onDone il profilo.
export async function startStudy(
  $: EngineInterface,
  onProgress: (percent: number) => void,
  onDone: (profile: Profile) => Promise<void>,
  onError: () => void,
): Promise<number> {
  const jobs = await listTranscripts($)
  const totalBytes = jobs.reduce((s, j) => s + j.size, 0) || 1
  const turns: Turn[] = []
  let fileIdx = 0
  let offset = 0
  let doneBytes = 0
  let parser: TranscriptParser = createParser()
  let carry = new Uint8Array(0) // byte dopo l'ultimo a capo, per non spezzare caratteri
  let isBusy = false

  const finishFile = (): void => {
    if (carry.length) parser.feed(DECODER.decode(carry))
    turns.push(...parser.finish())
    fileIdx += 1
    offset = 0
    parser = createParser()
    carry = new Uint8Array(0)
  }

  const timer = $.clock.every(TICK_MS, async () => {
    if (isBusy) return
    isBusy = true
    const job = jobs[fileIdx]
    try {
      if (!job) {
        timer.cancel()
        const { examples, thresholds } = buildExamples(turns)
        await onDone({ examples: examples.slice(-MAX_EXAMPLES), thresholds, sessions: jobs.length, learnedAt: await $.clock.now() })
        return
      }
      const length = Math.min(CHUNK, job.size - offset)
      const raw = length > 0 ? await $.fs.read(job.path, { as: 'bytes', offset, length }) : { base64: '' }
      const read = fromBase64(typeof raw === 'string' ? '' : raw.base64)
      const bytes = new Uint8Array(carry.length + read.length)
      bytes.set(carry)
      bytes.set(read, carry.length)
      const cut = bytes.lastIndexOf(NEWLINE) + 1
      carry = bytes.slice(cut)
      for (const line of DECODER.decode(bytes.subarray(0, cut)).split('\n')) parser.feed(line)
      offset += length
      doneBytes += length
      onProgress(Math.round((100 * doneBytes) / totalBytes))
      if (offset >= job.size) finishFile()
    } catch {
      if (job) finishFile() // un file illeggibile si salta, lo studio continua
      else onError()
    } finally {
      isBusy = false
    }
  })
  return jobs.length
}

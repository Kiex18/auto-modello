import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { buildExamples, parseTranscript } from './history'
import { buildIndex, levelFromWork, predict, tokenize, type Example } from './learn'
import { startStudy, type Profile } from './study'
import { LEVELS, chooseCell, decide, pickDecision, requestCost, switchCost, type Decision } from './tiers'

const never = async (): Promise<string | undefined> => {
  throw new Error('classify should not be called')
}
const says = (level: keyof typeof LEVELS) => async () => LEVELS[level].label
const opusHigh: Decision = { level: 'complesso', model: 'opus', effort: 'high' }
const base = { hasAttachments: false, classify: never }

test('at empty context each level picks the cheapest strong-enough cell', () => {
  expect(decide('veloce')).toMatchObject({ model: 'haiku', effort: 'medium' })
  expect(decide('normale')).toMatchObject({ model: 'sonnet', effort: 'medium' })
  expect(decide('impegnativo')).toMatchObject({ model: 'sonnet', effort: 'high' })
  expect(decide('complesso')).toMatchObject({ model: 'opus', effort: 'high' })
  expect(decide('critico')).toMatchObject({ model: 'opus', effort: 'xhigh' })
})

test('the automatic choice never picks Fable', () => {
  for (const need of [2, 4, 6, 8, 9.5]) expect(chooseCell(need).model).not.toBe('fable')
})

test('cache reads make Sonnet cheaper than Opus per request on a big context', () => {
  expect(requestCost('sonnet', 'high', 400_000)).toBeLessThan(requestCost('opus', 'medium', 400_000))
})

test('a one-message detour on a huge context stays on the warm model', () => {
  // 600k di contesto caldo su Opus, 2 richieste: riscrivere tutto su Sonnet costa di più.
  const c = chooseCell(LEVELS.normale.need, { ctx: 600_000, expectedReqs: 2, current: 'opus', warm: {} })
  expect(c.model).toBe('opus')
  expect(switchCost('sonnet', 600_000, 0)).toBeGreaterThan(2 * (requestCost('opus', 'low', 600_000) - requestCost('sonnet', 'medium', 600_000)))
})

test('a long task on a big context switches to the cheaper model', () => {
  const c = chooseCell(LEVELS.impegnativo.need, { ctx: 300_000, expectedReqs: 60, current: 'opus', warm: {} })
  expect(c.model).toBe('sonnet')
})

test('a short "ok" keeps the previous decision without calling the classifier', async () => {
  expect(await pickDecision({ ...base, text: 'ok', previous: opusHigh })).toEqual(opusHigh)
})

test('risky words go straight to critico', async () => {
  expect((await pickDecision({ ...base, text: 'salva la password nel file .env' })).level).toBe('critico')
  expect((await pickDecision({ ...base, text: 'ok password', previous: decide('veloce') })).level).toBe('critico')
})

test('continuations recognize sì but never bypass attachments or new tasks', async () => {
  const prev = { ...base, previous: decide('veloce'), classify: says('veloce') }
  expect((await pickDecision({ ...prev, text: 'sì!', lastWork: opusHigh })).level).toBe('complesso')
  expect((await pickDecision({ ...prev, text: 'ok', hasAttachments: true })).level).toBe('normale')
  expect((await pickDecision({ ...prev, text: 'ok file' })).level).toBe('normale')
  const resume = async (_text: string, labels: readonly string[]) => labels[labels.length - 1]
  expect((await pickDecision({ ...prev, text: 'ok', hasAttachments: true, classify: resume })).level).toBe('normale')
})

test('facts and files never go below normale, pure chat can use Haiku', async () => {
  const meteo = await pickDecision({ ...base, text: 'guardami il meteo di domani', classify: says('veloce') })
  expect(meteo.level).toBe('normale')
  const chat = await pickDecision({ ...base, text: 'ciao come stai', classify: says('veloce') })
  expect(chat.model).toBe('haiku')
})

test('a high learned level skips the classifier', async () => {
  const d = await pickDecision({ ...base, text: 'rifai la UI della rubrica', learned: { level: 'complesso', reqs: 30 } })
  expect(d.level).toBe('complesso')
})

test('a low learned level never lowers the classifier', async () => {
  const d = await pickDecision({ ...base, text: 'sistema il bug', classify: says('impegnativo'), learned: { level: 'normale', reqs: 3 } })
  expect(d.level).toBe('impegnativo')
})

test('a "continue" after a veloce turn resumes the last real work', async () => {
  expect(await pickDecision({ ...base, text: 'ok', previous: decide('veloce'), lastWork: opusHigh })).toEqual(opusHigh)
})

test('the transcript parser turns user messages into turns with observed work', () => {
  const lines = [
    JSON.stringify({ type: 'user', message: { content: 'crea una app per la rubrica' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'a', usage: { output_tokens: 900 }, content: [{ type: 'tool_use', name: 'Write' }] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'a', usage: { output_tokens: 900 }, content: [] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result' }] } }),
    JSON.stringify({ type: 'assistant', message: { id: 'b', usage: { output_tokens: 100 }, content: [] } }),
    JSON.stringify({ type: 'user', message: { content: 'non funziona ancora' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'c', usage: { output_tokens: 50 }, content: [] } }),
  ]
  const turns = parseTranscript(lines)
  expect(turns.length).toBe(2)
  expect(turns[0]!).toMatchObject({ reqs: 2, out: 1000, edits: 1, tools: 1, corrected: true })
})

test('similar past requests predict the level; unrelated ones give no prediction', () => {
  const ex = (text: string, level: Example['level']): Example => ({ words: tokenize(text), level, reqs: 20 })
  const index = buildIndex([
    ex('sistema la rubrica della app contatti', 'complesso'),
    ex('rubrica contatti bug quando avvicino il cursore', 'complesso'),
    ex('contatti rubrica bug animazione', 'complesso'),
    ex('ricetta carbonara', 'veloce'),
    ex('meteo domani in montagna', 'normale'),
    ex('scrivi email cliente preventivo', 'normale'),
    ex('video con musica', 'impegnativo'),
    ex('esporta foto album', 'normale'),
    ex('piano studio esami universita', 'impegnativo'),
  ])
  expect(predict(index, 'bug della rubrica su contatti')?.level).toBe('complesso')
  expect(predict(index, 'prenota un volo')).toBeUndefined()
})

test('study sorts sessions by modification time and reads the last line', async () => {
  const names = ['nuova', 'vecchia']
  const files = names.map(name => {
    const body = [
      JSON.stringify({ type: 'user', message: { content: name } }),
      JSON.stringify({ type: 'assistant', message: { id: 'a', usage: { output_tokens: 1 } } }),
    ].join('\n')
    return { kind: 'file', name: name + '.jsonl', size: body.length, mtimeMs: name === 'nuova' ? 2 : 1, body }
  })
  let tick!: () => void
  let profile: Profile | undefined
  const fake = {
    env: { get: () => '/test' },
    fs: {
      list: (path: string) => path.endsWith('projects') ? [{ kind: 'dir', name: 'demo' }] : files,
      read: (path: string) => {
        const bytes = new TextEncoder().encode(files.find(f => path.endsWith(f.name))!.body)
        return { base64: (bytes as unknown as { toBase64(): string }).toBase64() }
      },
    },
    clock: { every: (_ms: number, fn: () => void) => { tick = fn; return { cancel() {} } }, now: () => 1 },
  } as unknown as EngineInterface
  await startStudy(fake, () => {}, async p => { profile = p }, () => { throw new Error('study failed') })
  for (let i = 0; i < 3; i++) await tick()
  expect(profile?.examples.map(ex => ex.words)).toEqual([['vecchia'], ['nuova']])
})

test('a failed study can be retried', async ($, on) => {
  let attempts = 0
  on('env.get', () => ({ value: '/test' }))
  on('fs.list', () => { attempts++; throw new Error('inaccessible') })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  for (let i = 0; i < 2; i++) {
    await $.command.run({
      command: 'modello', args: 'impara', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 },
    })
  }
  expect(attempts).toBe(2)
})

test('levels are relative to the user: a correction bumps the example', () => {
  const lines = [
    JSON.stringify({ type: 'user', message: { content: 'cambia colore al bottone' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'a', usage: { output_tokens: 200 }, content: [{ type: 'tool_use', name: 'Edit' }] } }),
    JSON.stringify({ type: 'user', message: { content: 'non funziona' } }),
    JSON.stringify({ type: 'assistant', message: { id: 'b', usage: { output_tokens: 10 }, content: [] } }),
  ]
  const { examples } = buildExamples(parseTranscript(lines))
  expect(levelFromWork({ reqs: 1, out: 200, edits: 1, tools: 1 }, [6, 20])).toBe('normale')
  expect(examples[0]?.level).toBe('impegnativo')
})

test('the decision sets model and effort on main-loop steps only', async ($, on) => {
  const seen: Array<{ model: string; effort?: unknown; agentId?: string }> = []
  on('command.register', () => ({ value: { command: 'modello' } }))
  on('store.get', (_, e) => ({ value: e.key === 'profile' ? { examples: [], thresholds: [6, 20], sessions: 0, learnedAt: 0 } : undefined }))
  on('store.set', () => ({ value: { isSet: true, version: 1 } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { tokens: 0, window: 1_000_000 }, rateLimits: [] } }))
  on('clock.now', () => ({ value: 0 }))
  on('model.classify', () => ({ value: LEVELS.veloce.label }))
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('ui.status', () => ({ value: undefined }))
  on('turn.step', async function* (_, e) {
    seen.push({ model: e.model, effort: e.effort, agentId: e.agentId })
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], usage: null, stopReason: 'end_turn' as const }
  })

  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.prompt.submit({ text: 'ciao come stai', origin: { kind: 'composer' }, wait: true } as never)
  const step = { turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'high', messageCount: 1 } as const
  for await (const _ of $.turn.step(step)) void _
  for await (const _ of $.turn.step({ ...step, agentId: 'a1' })) void _

  expect(seen[0]).toEqual({ model: 'haiku', effort: 'medium', agentId: undefined })
  expect(seen[1]?.model).toBe('claude-opus-5-5')
})

test('auto releases an explicit Fable pin before the next continuation', async ($, on) => {
  on('store.set', () => ({ value: { isSet: true, version: 1 } }))
  on('ui.status', () => ({ value: undefined }))
  for (const args of ['fable high','auto']) {
    await $.command.run({ command: 'modello', args, origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  }
  const status = await $.command.run({ command: 'modello', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 80 } })
  expect(status.text).not.toContain('(fable, high)')
})

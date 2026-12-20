import type { EngineInterface, Register } from 'claude-code'

import { EDIT_TOOLS } from './history'
import { CORRECTION_RE, buildIndex, bump, levelFromWork, predict, remember, tokenize, type Index, type Observed } from './learn'
import { startStudy, type Profile } from './study'
import { EFFORTS, LEVEL_NAMES, MODELS, decide, isLevelName, pickDecision, type Decision, type Effort, type Model } from './tiers'

const PIN_KEY = 'pin'
const PROFILE_KEY = 'profile'
const COMMAND = 'modello'
const AUTO = 'auto'
const CACHE_TTL_MS = 55 * 60 * 1000 // Claude Code scrive la cache per 1 ora
// Sotto questa soglia di contesto un cambio di modello costa poco: non si compatta.
const COMPACT_MIN_PERCENT = 40
const COMPACT_INSTRUCTIONS =
  'Mantieni TUTTO ciò che serve per proseguire senza errori: richieste dell\'utente, decisioni prese, fatti verificati, percorsi di file, comandi eseguiti con il loro esito, errori aperti, passi ancora da fare. Non semplificare e non inventare.'

function statusText(d: Decision | undefined, isPinned: boolean, source: string): string | undefined {
  if (d === undefined) return undefined
  return `${isPinned ? '📌' : '⚙'} ${d.level} · ${d.model} · ${d.effort}${source ? ` · ${source}` : ''}`
}

function helpText(d: Decision | undefined, isPinned: boolean, profile: Profile | undefined): string {
  const now = d ? `${d.level} (${d.model}, ${d.effort})` : 'nessuno ancora'
  const rows = LEVEL_NAMES.map(n => `- ${n}: ${decide(n).model} · ${decide(n).effort}`).join('\n')
  const learned = profile ? `Profilo: ${profile.examples.length} esempi da ${profile.sessions} chat.` : 'Profilo: non ancora studiato (/modello impara).'
  return `Modalità: ${isPinned ? 'fissata' : 'automatica'}. Attuale: ${now}.\n${learned}\nLivelli a contesto vuoto:\n${rows}\nUso: /modello auto | impara | ${LEVEL_NAMES.join(' | ')} | <${MODELS.join('|')}> <${EFFORTS.join('|')}>`
}

// "opus high" -> scelta esplicita di modello ed effort.
function parseExplicit(arg: string): Decision | undefined {
  const [model = '', effort = ''] = arg.split(/\s+/)
  const isModel = (MODELS as readonly string[]).includes(model)
  const isEffort = (EFFORTS as readonly string[]).includes(effort)
  if (!isModel || !isEffort) return undefined
  return { level: 'impegnativo', model: model as Model, effort: effort as Effort }
}

const emptyObserved = (): Observed => ({ reqs: 0, out: 0, edits: 0, tools: 0 })

async function beginStudy(
  $: EngineInterface,
  study: { active: boolean },
  setProfile: (profile: Profile) => void,
  status: () => string | undefined,
): Promise<string> {
  if (study.active) return 'Sto già studiando la cronologia.'
  study.active = true
  const reset = (): void => {
    study.active = false
    $.ui.status(status())
  }
  const failure = 'Studio non riuscito. Riprova con /modello impara.'
  const failed = (): void => {
    reset()
    $.ui.toast(`auto-modello: ${failure}`)
  }
  try {
    const files = await startStudy(
      $,
      pct => $.ui.status(`⚙ auto-modello: studio la cronologia ${pct}%`),
      async p => {
        await $.store.set(PROFILE_KEY, p)
        setProfile(p)
        reset()
        $.ui.toast(`auto-modello: imparato da ${p.examples.length} richieste in ${p.sessions} chat.`)
      },
      failed,
    )
    return `Studio ${files} chat in sottofondo. Resta tutto sul computer.`
  } catch {
    failed()
    return failure
  }
}

// Sceglie modello e impegno a ogni richiesta, impara dalla cronologia e da ogni
// turno concluso. Agisce solo sul turno principale: i subagenti restano come sono.
export const register: Register = on => {
  let current: Decision | undefined
  let pin: Decision | undefined
  let lastWork: Decision | undefined // ultima scelta non "veloce": la riprende un "continua"
  let profile: Profile | undefined
  let index: Index | undefined
  let source = ''
  const study = { active: false }
  // Turno in corso, da trasformare in esempio quando arriva il messaggio dopo.
  let pending: { text: string; observed: Observed } | undefined
  // Cache per modello: prefisso scritto e quando.
  const warmAt: Partial<Record<Model, { tokens: number; at: number }>> = {}

  const currentStatus = () => statusText(current, pin !== undefined, '')
  const setProfile = (p: Profile): void => {
    profile = p
    index = buildIndex(p.examples)
  }

  on('session.start', async ($, e, next) => {
    const stored = await $.store.get(PIN_KEY)
    pin = stored && typeof stored === 'object' ? (stored as Decision) : undefined
    current = pin
    const saved = await $.store.get(PROFILE_KEY)
    if (saved && typeof saved === 'object') setProfile(saved as Profile)
    await $.command.register({
      name: COMMAND,
      description: 'Modello automatico: /modello [auto|impara|livello|<modello> <effort>]',
    })
    $.ui.status(statusText(current, pin !== undefined, ''))
    // Prima volta: studia la cronologia da solo, in sottofondo.
    if (!profile) void beginStudy($, study, setProfile, currentStatus)
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'impara') return { text: await beginStudy($, study, setProfile, currentStatus) }
    const isAuto = arg === AUTO
    const chosen = isAuto ? undefined : isLevelName(arg) ? decide(arg) : parseExplicit(arg)
    if (!isAuto && chosen === undefined) return { text: helpText(current, pin !== undefined, profile) }

    pin = chosen
    current = chosen ?? lastWork
    await $.store.set(PIN_KEY, chosen ?? null)
    $.ui.status(statusText(current, pin !== undefined, ''))
    return {
      text: chosen
        ? `Fissato: ${chosen.model}, impegno ${chosen.effort}, finché non scrivi /modello auto.`
        : 'Modello automatico attivo: scelgo io a ogni richiesta.',
    }
  }).catch(() => ({ text: 'auto-modello: comando non riuscito, riprova.' }))

  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta) return next(e)

    // Il turno precedente diventa un esempio; una correzione lo alza di un livello.
    if (pending && profile && pending.observed.reqs > 0) {
      const base = levelFromWork(pending.observed, profile.thresholds)
      const level = CORRECTION_RE.test(e.text) ? bump(base) : base
      const words = tokenize(pending.text)
      if (words.length > 0) {
        setProfile({ ...profile, examples: remember(profile.examples, { words, level, reqs: pending.observed.reqs }) })
        await $.store.set(PROFILE_KEY, profile)
      }
    }
    pending = { text: e.text.slice(0, 1500), observed: emptyObserved() }
    if (pin) return next(e)

    let ctx = 0
    try {
      ctx = (await $.session.usage()).context.tokens ?? 0
    } catch {
      ctx = 0
    }
    const now = await $.clock.now()
    const warm: Partial<Record<Model, number>> = {}
    for (const m of MODELS) {
      const w = warmAt[m]
      if (w && now - w.at < CACHE_TTL_MS) warm[m] = w.tokens
    }
    const learned = index ? predict(index, e.text) : undefined
    const before = current
    current = await pickDecision({
      text: e.text,
      previous: current,
      lastWork,
      hasAttachments: (e.attachments?.length ?? 0) > 0,
      classify: (text, labels) => $.model.classify(text, labels, { model: 'haiku' }),
      learned,
      cost: { ctx, warm },
    })
    source = learned ? `appreso (${learned.neighbors})` : ''
    if (current.level !== 'veloce') lastWork = current
    // Cambio di modello su chat grande: compatta prima, con la cache ancora calda.
    if (before !== undefined && before.model !== current.model) {
      try {
        const { context } = await $.session.usage()
        if ((context.percent ?? 0) >= COMPACT_MIN_PERCENT) await $.session.compact({ instructions: COMPACT_INSTRUCTIONS })
      } catch {
        // Compattazione non possibile ora: si procede senza, la chat resta intera.
      }
    }
    $.ui.status(statusText(current, false, source))
    return next(e)
  }).catch(($, e, next) => next(e)) // se qualcosa fallisce il messaggio passa invariato

  on('tool.call', ($, e, next) => {
    if (pending && e.agentId === undefined) {
      const isEdit = EDIT_TOOLS.has(e.tool)
      pending = { ...pending, observed: { ...pending.observed, tools: pending.observed.tools + 1, edits: pending.observed.edits + (isEdit ? 1 : 0) } }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* next(e)
    const choice = current
    const result = choice ? yield* next({ ...e, model: choice.model, effort: choice.effort }) : yield* next(e)
    const usage = result?.usage
    if (usage && choice) {
      const tokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
      warmAt[choice.model] = { tokens, at: await $.clock.now() }
    }
    if (pending) {
      pending = { ...pending, observed: { ...pending.observed, reqs: pending.observed.reqs + 1, out: pending.observed.out + (usage?.output_tokens ?? 0) } }
    }
    return result
  })
}

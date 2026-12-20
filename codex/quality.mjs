import { choose, route } from './router.mjs'

// Il controllo viene scelto prima della generazione. Se non copre la richiesta
// intera, rimane il modello di riferimento. Mai eseguire il testo del modello.
const exact = (kind, expected) => ({kind, pass:answer=>answer.trim()===expected})

export function criterion(prompt) {
  const text=prompt.trim()
  const math=/^(?:(?:quanto fa|calcola|what is)\s+)?(-?\d{1,15})\s*([+*×-])\s*(-?\d{1,15})\s*[?=.]?(?:\s*(?:rispondi solo (?:col|con il) numero|solo (?:il )?risultato|number only)[.!]?)?$/i.exec(text)
  if (math) {
    const a=BigInt(math[1]), b=BigInt(math[3])
    return exact('aritmetica',String(math[2]==='+' ? a+b : math[2]==='-' ? a-b : a*b))
  }
  const list=/^ordina (?:questi numeri )?in ordine (crescente|decrescente):\s*(-?\d{1,12}(?:\s*,\s*-?\d{1,12}){1,150})$/i.exec(text)
  if (list) {
    const sign=list[1].toLowerCase()==='crescente' ? 1 : -1
    const sorted=list[2].split(',').map(Number).sort((a,b)=>sign*(a-b))
    return {kind:'ordinamento',pass:answer=>answer.trim().replace(/\s*,\s*/g,',')===sorted.join(',')}
  }
  const json=/^(compatta (?:questo )?json|formatta (?:questo )?json con indentazione di 2 spazi):\s*([\[{][\s\S]{1,3500})$/i.exec(text)
  if (json) {
    try {
      const value=JSON.parse(json[2])
      // Evita chiavi duplicate, numeri arrotondati e altre riscritture implicite.
      const compact=json[2].replace(/"(?:\\.|[^"\\])*"|\s+/g,v=>v.startsWith('"') ? v : '')
      if (JSON.stringify(value)!==compact) return
      const expected=JSON.stringify(value,null,/^compatta/i.test(text) ? 0 : 2)
      return {kind:'json',pass:answer=>answer.trim().replace(/^\x60{3}(?:json)?\n([\s\S]*)\n\x60{3}$/,'$1')===expected}
    } catch { return }
  }
}

export function reference(pool,ctx={}) {
  const d=choose('critico',pool,ctx)
  return {...d,level:'riferimento'}
}

export async function qualityChoice(text,pool,profile={},ctx={}) {
  const baseline=reference(pool,ctx)
  const proposal=await route(text,pool,profile,ctx)
  const check=criterion(text)
  if (!check || ctx.hasAttachments || ['complesso','critico'].includes(proposal.level)) {
    return {...baseline,level:proposal.level,neighbors:proposal.neighbors}
  }
  const cheap=choose('veloce',pool,{...ctx,reqs:1})
  return {...cheap,check}
}

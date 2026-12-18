import { type Event, type Fact, type Watch } from './contract'

export type Saved = Watch & { subject: string; seen: string[] }

// 至少两次相隔一分钟的有效观测。未知、中途换版均打断连续性，不能据此宣告恢复。
export function observeFact(row: Saved, fact?: Fact, issue: Watch['issue'] = 'evidence'): Event[] {
  row.checked = Date.now()
  if (!fact) {
    row.issue = issue
    delete row.lowSince
    return []
  }
  const events: Event[] = []
  if (row.last && row.last.digest !== fact.digest) {
    events.push('changed')
    delete row.lowSince
  }
  row.first ??= fact
  row.last = fact
  delete row.issue
  if (fact.ready < fact.desired || fact.available < fact.desired) {
    row.lowSince ??= fact.at
    if (!row.short && fact.at - row.lowSince >= 60_000) {
      row.short = true
      events.push('short')
    }
  } else {
    if (row.short) events.push('recovered')
    delete row.lowSince
    delete row.short
  }
  const fresh: Event[] = []
  for (const event of events) {
    const key = event + ':' + fact.digest
    if (!row.seen.includes(key)) {
      row.seen.push(key)
      fresh.push(event)
      row.events.unshift({ ...fact, event })
    }
  }
  row.events.length = Math.min(row.events.length, 12)
  return fresh
}

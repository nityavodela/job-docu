import { ENTRY_TYPES, EVENT_TYPES, type LogRecord } from './model'

export const REASON_TYPES = [...ENTRY_TYPES, ...EVENT_TYPES] as const
export type ReasonType = (typeof REASON_TYPES)[number]
export type SavedPhrases = Record<ReasonType, string[]>
export type HiddenReasons = Partial<Record<ReasonType, string[]>>

const SAVED_PHRASES_KEY = 'personal-work-log-saved-phrases'
const HIDDEN_REASONS_KEY = 'personal-work-log-hidden-reasons'
const COMMON_TIMED_PHRASES = [
  'Waiting on someone',
  'Blocked',
  'Interrupted',
  'Urgent request',
  'Technical issue',
  'Follow-up',
  'Delayed',
]

export const STARTER_PHRASES: SavedPhrases = {
  Work: [...COMMON_TIMED_PHRASES, 'Testing', 'Bug fixing', 'Documentation', 'Requirements'],
  Meeting: [...COMMON_TIMED_PHRASES, 'Review', 'Planning', 'Walkthrough'],
  'Doubts/Queries': [...COMMON_TIMED_PHRASES, 'Requirement clarification', 'Bug clarification', 'Access issue'],
  Replies: [...COMMON_TIMED_PHRASES, 'Email reply', 'Chat reply', 'Client reply'],
  'Status call': [...COMMON_TIMED_PHRASES, 'Daily status', 'Sprint update'],
  Paused: [],
  Break: [...COMMON_TIMED_PHRASES],
  Washroom: [...COMMON_TIMED_PHRASES],
  Lunch: [...COMMON_TIMED_PHRASES],
  'Clock in': [],
  'Clock out': [],
  'Login: Home': [],
  'Logout: Home': [],
  'System restart': ['Update', 'Freeze', 'Crash', 'Planned'],
  'Connection lost': ['VPN down', 'Wi-Fi down', 'Power cut', 'ISP outage'],
  Reconnected: [],
}

function normalizePhrases(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const result: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const phrase = raw.trim()
    if (!phrase || phrase.length > 200) continue
    if (!result.some((item) => item.toLocaleLowerCase() === phrase.toLocaleLowerCase())) {
      result.push(phrase)
    }
  }
  return result
}

export function isSavedPhrases(value: unknown): value is Partial<SavedPhrases> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const source = value as Record<string, unknown>
  return Object.keys(source).every((key) =>
    (REASON_TYPES as readonly string[]).includes(key) &&
    Array.isArray(source[key]) &&
    (source[key] as unknown[]).every((phrase) =>
      typeof phrase === 'string' && phrase.trim().length > 0 && phrase.trim().length <= 200,
    ),
  )
}

export function getSavedPhrases(): SavedPhrases {
  let saved: unknown
  try {
    const value = localStorage.getItem(SAVED_PHRASES_KEY)
    if (value !== null) saved = JSON.parse(value)
  } catch {
    return Object.fromEntries(REASON_TYPES.map((type) => [type, [...STARTER_PHRASES[type]]])) as SavedPhrases
  }

  const source = saved && typeof saved === 'object' && !Array.isArray(saved)
    ? saved as Record<string, unknown>
    : {}
  return Object.fromEntries(REASON_TYPES.map((type) => [
    type,
    Object.prototype.hasOwnProperty.call(source, type)
      ? normalizePhrases(source[type])
      : [...STARTER_PHRASES[type]],
  ])) as SavedPhrases
}

function savePhrases(phrases: SavedPhrases): void {
  localStorage.setItem(SAVED_PHRASES_KEY, JSON.stringify(phrases))
}

export function addSavedPhrase(type: ReasonType, rawPhrase: string): string {
  const phrase = rawPhrase.trim()
  if (!phrase) throw new Error('Enter a phrase.')
  if (phrase.length > 200) throw new Error('Phrases must be 200 characters or fewer.')
  const phrases = getSavedPhrases()
  if (phrases[type].some((item) => item.toLocaleLowerCase() === phrase.toLocaleLowerCase())) {
    throw new Error('That phrase is already saved.')
  }
  phrases[type].push(phrase)
  savePhrases(phrases)
  return phrase
}

export function removeSavedPhrase(type: ReasonType, phrase: string): void {
  const key = phrase.toLocaleLowerCase()
  const phrases = getSavedPhrases()
  phrases[type] = phrases[type].filter((item) => item.toLocaleLowerCase() !== key)
  savePhrases(phrases)
}

export function mergeSavedPhrases(incoming: Partial<SavedPhrases>): void {
  const phrases = getSavedPhrases()
  for (const type of REASON_TYPES) {
    for (const phrase of incoming[type] ?? []) {
      if (!phrases[type].some((item) => item.toLocaleLowerCase() === phrase.toLocaleLowerCase())) {
        phrases[type].push(phrase)
      }
    }
  }
  savePhrases(phrases)
}

export function getHiddenReasons(): HiddenReasons {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(HIDDEN_REASONS_KEY) ?? '{}')
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    const source = value as Record<string, unknown>
    return Object.fromEntries(REASON_TYPES.map((type) => [
      type,
      normalizePhrases(source[type]),
    ])) as HiddenReasons
  } catch {
    return {}
  }
}

export function hideRecentReason(type: ReasonType, phrase: string): HiddenReasons {
  const hidden = getHiddenReasons()
  const existing = hidden[type] ?? []
  if (!existing.some((item) => item.toLocaleLowerCase() === phrase.toLocaleLowerCase())) {
    hidden[type] = [...existing, phrase]
    localStorage.setItem(HIDDEN_REASONS_KEY, JSON.stringify(hidden))
  }
  return hidden
}

export function appendReason(value: string, phrase: string): string {
  const trimmedPhrase = phrase.trim()
  if (!trimmedPhrase) return value
  const current = value.trim()
  const parts = current.split(',').map((part) => part.trim())
  if (parts.some((part) => part.toLocaleLowerCase() === trimmedPhrase.toLocaleLowerCase())) {
    return current
  }
  const combined = current ? `${current}, ${trimmedPhrase}` : trimmedPhrase
  return combined.length <= 200 ? combined : current
}

export function getRecentReasons(
  records: readonly LogRecord[],
  type: ReasonType,
  now: number,
  hidden: readonly string[] = getHiddenReasons()[type] ?? [],
  limit = 5,
): string[] {
  const oldest = now - 30 * 24 * 60 * 60_000
  const reasons = new Map<string, { phrase: string; count: number; latest: number }>()
  for (const record of records) {
    if (record.deleted || record.type !== type || !('forWhat' in record)) continue
    const phrase = record.forWhat?.trim()
    const updatedAt = Date.parse(record.updatedAt)
    if (!phrase || phrase.length > 200 || !Number.isFinite(updatedAt) || updatedAt < oldest || updatedAt > now) continue
    const key = phrase.toLocaleLowerCase()
    const current = reasons.get(key)
    reasons.set(key, {
      phrase: current?.phrase ?? phrase,
      count: (current?.count ?? 0) + 1,
      latest: Math.max(current?.latest ?? 0, updatedAt),
    })
  }
  const hiddenKeys = new Set(hidden.map((phrase) => phrase.toLocaleLowerCase()))
  return [...reasons.values()]
    .filter(({ phrase }) => !hiddenKeys.has(phrase.toLocaleLowerCase()))
    .sort((left, right) => right.count - left.count || right.latest - left.latest || left.phrase.localeCompare(right.phrase))
    .slice(0, limit)
    .map(({ phrase }) => phrase)
}

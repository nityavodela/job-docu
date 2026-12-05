import { ENTRY_TYPES, TASK_TYPES, type Entry, type EntryType } from './model'

export interface DayTotals {
  totalMinutes: number
  breakMinutes: number
  byType: Record<EntryType, number>
}

type Interval = [number, number]
const BREAK_TYPES = ['Break', 'Washroom', 'Lunch'] as const
const PAUSED_TYPE = 'Paused'

function clockMinute(timestamp: number): number {
  return Math.floor(timestamp / 60_000) * 60_000
}

function unionMinutes(intervals: Interval[]): number {
  if (!intervals.length) return 0
  const sorted = [...intervals].sort((left, right) => left[0] - right[0])
  let total = 0
  let [start, end] = sorted[0]
  for (const [nextStart, nextEnd] of sorted.slice(1)) {
    if (nextStart <= end) {
      end = Math.max(end, nextEnd)
    } else {
      total += end - start
      start = nextStart
      end = nextEnd
    }
  }
  return Math.floor((total + end - start) / 60_000)
}

function mergeIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].sort((left, right) => left[0] - right[0])
  const merged: Interval[] = []
  for (const [start, end] of sorted) {
    const previous = merged.at(-1)
    if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end)
    else merged.push([start, end])
  }
  return merged
}

function subtractIntervals(intervals: readonly Interval[], excluded: readonly Interval[]): Interval[] {
  const exclusions = mergeIntervals(excluded)
  const remaining: Interval[] = []
  for (const [start, end] of intervals) {
    let cursor = start
    for (const [excludedStart, excludedEnd] of exclusions) {
      if (excludedEnd <= cursor) continue
      if (excludedStart >= end) break
      if (excludedStart > cursor) remaining.push([cursor, Math.min(end, excludedStart)])
      cursor = Math.max(cursor, excludedEnd)
      if (cursor >= end) break
    }
    if (cursor < end) remaining.push([cursor, end])
  }
  return remaining
}

export function calculateDayTotals(
  entries: readonly Entry[],
  dayStart: number,
  dayEnd: number,
  now: number,
): DayTotals {
  const intervalsByType = Object.fromEntries(
    ENTRY_TYPES.map((type) => [type, [] as Interval[]]),
  ) as Record<EntryType, Interval[]>

  for (const entry of entries) {
    if (entry.deleted) continue
    const start = Math.max(dayStart, clockMinute(Date.parse(entry.startAt)))
    const end = Math.min(
      dayEnd,
      clockMinute(entry.endAt ? Date.parse(entry.endAt) : now),
    )
    if (end > start) intervalsByType[entry.type].push([start, end])
  }

  const allIntervals = ENTRY_TYPES.flatMap((type) => intervalsByType[type])
  const nonPausedIntervals = TASK_TYPES.flatMap((type) => intervalsByType[type])
    .concat(BREAK_TYPES.flatMap((type) => intervalsByType[type]))
  const pausedOnlyIntervals = subtractIntervals(
    intervalsByType[PAUSED_TYPE],
    nonPausedIntervals,
  )
  const restIntervals = BREAK_TYPES
    .flatMap((type) => intervalsByType[type])
    .concat(pausedOnlyIntervals)

  return {
    totalMinutes: unionMinutes(allIntervals),
    breakMinutes: unionMinutes(restIntervals),
    byType: Object.fromEntries(
      ENTRY_TYPES.map((type) => [
        type,
        type === PAUSED_TYPE ? 0 : unionMinutes(intervalsByType[type]),
      ]),
    ) as Record<EntryType, number>,
  }
}

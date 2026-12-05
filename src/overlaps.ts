import type { LogRecord } from './model'

const MINUTE = 60_000

interface TimedEntry {
  id: string
  start: number
  end: number
}

interface TimePoint {
  starts: TimedEntry[]
  ends: TimedEntry[]
}

export interface DayOverlaps {
  overlapCountByEntryId: ReadonlyMap<string, number>
  overlappingEntryIdsById: ReadonlyMap<string, readonly string[]>
  overlappingEntries: number
  peakConcurrent: number
  overlappedMinutes: number
}

function clockMinute(timestamp: number): number {
  return Math.floor(timestamp / MINUTE) * MINUTE
}

export function calculateDayOverlaps(
  records: readonly LogRecord[],
  dayStart: number,
  dayEnd: number,
  now: number,
): DayOverlaps {
  const intervals: TimedEntry[] = []

  for (const record of records) {
    if (record.kind !== 'entry' || record.deleted || record.type === 'Paused') continue
    const rawStart = clockMinute(Date.parse(record.startAt))
    let rawEnd = clockMinute(record.endAt ? Date.parse(record.endAt) : now)
    if (record.endAt !== null && rawEnd === rawStart) rawEnd += MINUTE
    const start = Math.max(dayStart, rawStart)
    const end = Math.min(dayEnd, rawEnd)
    if (end > start) intervals.push({ id: record.id, start, end })
  }

  const points = new Map<number, TimePoint>()
  const pointAt = (time: number): TimePoint => {
    let point = points.get(time)
    if (!point) {
      point = { starts: [], ends: [] }
      points.set(time, point)
    }
    return point
  }
  for (const interval of intervals) {
    pointAt(interval.start).starts.push(interval)
    pointAt(interval.end).ends.push(interval)
  }

  const overlapIds = new Map<string, Set<string>>(
    intervals.map(({ id }) => [id, new Set<string>()]),
  )
  const active = new Map<string, TimedEntry>()
  const times = [...points.keys()].sort((left, right) => left - right)
  let peakConcurrent = 0
  let overlappedMinutes = 0

  for (let index = 0; index < times.length; index += 1) {
    const time = times[index]
    const point = points.get(time)!

    for (const interval of point.ends) active.delete(interval.id)
    for (const interval of point.starts) {
      for (const other of active.values()) {
        overlapIds.get(interval.id)!.add(other.id)
        overlapIds.get(other.id)!.add(interval.id)
      }
      active.set(interval.id, interval)
    }

    peakConcurrent = Math.max(peakConcurrent, active.size)
    const nextTime = times[index + 1]
    if (nextTime !== undefined && active.size >= 2) {
      overlappedMinutes += (nextTime - time) / MINUTE
    }
  }

  const overlapCountByEntryId = new Map<string, number>()
  const overlappingEntryIdsById = new Map<string, readonly string[]>()
  for (const [id, otherIds] of overlapIds) {
    overlapCountByEntryId.set(id, otherIds.size)
    overlappingEntryIdsById.set(id, [...otherIds])
  }

  return {
    overlapCountByEntryId,
    overlappingEntryIdsById,
    overlappingEntries: [...overlapCountByEntryId.values()].filter((count) => count > 0).length,
    peakConcurrent,
    overlappedMinutes,
  }
}

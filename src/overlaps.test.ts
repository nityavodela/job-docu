import { describe, expect, it } from 'vitest'
import type { Entry, EntryType, LogEvent } from './model'
import { calculateDayOverlaps } from './overlaps'

const minute = 60_000
const dayStart = Date.UTC(2026, 10, 23)
const dayEnd = dayStart + 24 * 60 * minute
const at = (hours: number, minutes: number) =>
  dayStart + (hours * 60 + minutes) * minute

function entry(type: EntryType, start: number, end: number | null, id: string): Entry {
  return {
    id,
    kind: 'entry',
    date: '2026-11-23',
    startAt: new Date(start).toISOString(),
    endAt: end === null ? null : new Date(end).toISOString(),
    type,
    withWho: null,
    forWhat: '',
    createdAt: new Date(start).toISOString(),
    updatedAt: new Date(start).toISOString(),
    deleted: false,
  }
}

function overlaps(records: readonly (Entry | LogEvent)[], now = dayStart) {
  return calculateDayOverlaps(records, dayStart, dayEnd, now)
}

function counts(result: ReturnType<typeof overlaps>, ids: string[]) {
  return ids.map((id) => result.overlapCountByEntryId.get(id) ?? 0)
}

describe('calculateDayOverlaps', () => {
  it('counts pairwise overlap and unioned overlap minutes (case A)', () => {
    const result = overlaps([
      entry('Work', at(10, 0), at(11, 0), 'work'),
      entry('Meeting', at(10, 30), at(10, 45), 'meeting'),
    ])
    expect(counts(result, ['work', 'meeting'])).toEqual([1, 1])
    expect([result.overlappingEntries, result.peakConcurrent, result.overlappedMinutes]).toEqual([2, 2, 15])
  })

  it('counts simultaneous running entries (case B)', () => {
    const result = overlaps([
      entry('Work', at(10, 0), at(10, 30), 'one'),
      entry('Meeting', at(10, 0), at(10, 30), 'two'),
      entry('Replies', at(10, 0), at(10, 30), 'three'),
    ])
    expect(counts(result, ['one', 'two', 'three'])).toEqual([2, 2, 2])
    expect([result.overlappingEntries, result.peakConcurrent, result.overlappedMinutes]).toEqual([3, 3, 30])
  })

  it('does not count adjacent intervals as overlapping (case C)', () => {
    const result = overlaps([
      entry('Work', at(10, 0), at(10, 30), 'first'),
      entry('Meeting', at(10, 30), at(11, 0), 'second'),
    ])
    expect(counts(result, ['first', 'second'])).toEqual([0, 0])
    expect([result.overlappingEntries, result.peakConcurrent, result.overlappedMinutes]).toEqual([0, 1, 0])
  })

  it('treats a closed same-minute entry as covering that minute (case D)', () => {
    const result = overlaps([
      entry('Work', at(10, 0), at(11, 0), 'work'),
      entry('Meeting', at(10, 15), at(10, 15), 'short'),
    ])
    expect(counts(result, ['work', 'short'])).toEqual([1, 1])
    expect(result.overlappedMinutes).toBe(1)
  })

  it('counts chained pairwise overlaps once per pair (case E)', () => {
    const result = overlaps([
      entry('Work', at(10, 0), at(10, 30), 'first'),
      entry('Meeting', at(10, 20), at(10, 50), 'middle'),
      entry('Replies', at(10, 40), at(11, 10), 'last'),
    ])
    expect(counts(result, ['first', 'middle', 'last'])).toEqual([1, 2, 1])
    expect([result.peakConcurrent, result.overlappedMinutes]).toEqual([2, 20])
  })

  it('clips running entries at now and counts breaks (case F)', () => {
    const result = overlaps([
      entry('Work', at(9, 0), null, 'running'),
      entry('Break', at(9, 30), at(9, 40), 'break'),
    ], at(9, 45))
    expect(counts(result, ['running', 'break'])).toEqual([1, 1])
    expect([result.peakConcurrent, result.overlappedMinutes]).toEqual([2, 10])
  })

  it('excludes events (case G)', () => {
    const event: LogEvent = {
      id: 'event',
      kind: 'event',
      occurredAt: new Date(at(10, 15)).toISOString(),
      type: 'System restart',
      createdAt: new Date(at(10, 15)).toISOString(),
      updatedAt: new Date(at(10, 15)).toISOString(),
      deleted: false,
    }
    const result = overlaps([
      entry('Work', at(10, 0), at(10, 30), 'work'),
      event,
    ])
    expect(counts(result, ['work', 'event'])).toEqual([0, 0])
    expect([result.overlappingEntries, result.peakConcurrent, result.overlappedMinutes]).toEqual([0, 1, 0])
  })
})

import { describe, expect, it } from 'vitest'
import type { Entry, EntryType } from './model'
import { calculateDayOverlaps } from './overlaps'
import { createPauseTransition, createResumeTransition, stopPausedTransition } from './taskSegments'
import { calculateDayTotals } from './totals'

const minute = 60_000
const dayStart = Date.UTC(2026, 11, 5)
const dayEnd = dayStart + 24 * 60 * minute
const at = (hours: number, minutes: number) => dayStart + (hours * 60 + minutes) * minute
const iso = (value: number) => new Date(value).toISOString()

function entry(
  type: EntryType,
  start: number,
  end: number | null,
  id: string,
  overrides: Partial<Entry> = {},
): Entry {
  return {
    id,
    kind: 'entry',
    date: '2026-12-05',
    startAt: iso(start),
    endAt: end === null ? null : iso(end),
    type,
    withWho: null,
    forWhat: '',
    createdAt: iso(start),
    updatedAt: iso(start),
    deleted: false,
    ...overrides,
  }
}

function paused(start: number, end: number, id = 'paused', group = 'group'): Entry {
  return entry('Paused', start, end, id, {
    taskGroupId: group,
    pausedType: 'Meeting',
  })
}

function totals(entries: Entry[], now = dayStart) {
  return calculateDayTotals(entries, dayStart, dayEnd, now)
}

function overlapCount(entries: Entry[], id: string, now = dayStart): number {
  return calculateDayOverlaps(entries, dayStart, dayEnd, now)
    .overlapCountByEntryId.get(id) ?? 0
}

describe('paused task segments', () => {
  it('counts unattended paused time as breaks and excludes it from type totals and overlaps (case A)', () => {
    const records = [
      entry('Meeting', at(10, 0), at(10, 20), 'meeting-1'),
      paused(at(10, 20), at(10, 35)),
      entry('Meeting', at(10, 35), at(11, 0), 'meeting-2'),
    ]
    const result = totals(records)
    expect([result.totalMinutes, result.byType.Meeting, result.breakMinutes]).toEqual([60, 45, 15])
    expect(result.byType.Paused).toBe(0)
    expect(overlapCount(records, 'meeting-1')).toBe(0)
    expect(overlapCount(records, 'paused')).toBe(0)
  })

  it('does not count paused time as breaks when an interruption covers it (case B)', () => {
    const records = [
      entry('Meeting', at(10, 0), at(10, 20), 'meeting-1'),
      paused(at(10, 20), at(10, 35)),
      entry('Work', at(10, 20), at(10, 35), 'work'),
      entry('Meeting', at(10, 35), at(11, 0), 'meeting-2'),
    ]
    const result = totals(records)
    expect([result.totalMinutes, result.byType.Meeting, result.byType.Work, result.breakMinutes]).toEqual([60, 45, 15, 0])
    expect(overlapCount(records, 'meeting-1')).toBe(0)
    expect(overlapCount(records, 'work')).toBe(0)
  })

  it('subtracts only the interruption-covered portion of a pause (case C)', () => {
    const result = totals([
      entry('Meeting', at(10, 0), at(10, 20), 'meeting-1'),
      paused(at(10, 20), at(10, 35)),
      entry('Work', at(10, 25), at(10, 30), 'work'),
      entry('Meeting', at(10, 35), at(11, 0), 'meeting-2'),
    ])
    expect([result.totalMinutes, result.breakMinutes]).toEqual([60, 10])
  })

  it('reopens the original segment and soft-deletes the pause on same-minute resume (case D)', () => {
    const original = entry('Meeting', at(10, 0), at(10, 20), 'meeting', {
      taskGroupId: 'group',
      endedAtExact: at(10, 20),
    })
    const pause = paused(at(10, 20), at(10, 20))
    const result = createResumeTransition(
      pause,
      original,
      'unused-new-segment',
      iso(at(10, 20)),
      at(10, 20) + 35_000,
      '2026-12-05',
    )
    expect(result.resumedTask).toBeUndefined()
    expect(result.pausedEntry.deleted).toBe(true)
    expect(result.reopenedTask?.endAt).toBeNull()
    expect(result.reopenedTask?.endedAtExact).toBeUndefined()
  })

  it('stops a paused task without starting a new segment (case E)', () => {
    const stopped = stopPausedTransition(paused(at(10, 20), at(10, 20)), iso(at(10, 40)), at(10, 40) + 10_000)
    const result = totals([
      entry('Meeting', at(10, 0), at(10, 20), 'meeting'),
      stopped,
    ])
    expect([result.byType.Meeting, result.breakMinutes]).toEqual([20, 20])
    expect(stopped.endAt).toBe(iso(at(10, 40)))
    expect(stopped.deleted).toBe(false)
  })

  it('soft-deletes a pause stopped in its starting minute', () => {
    const stopped = stopPausedTransition(
      paused(at(10, 20), at(10, 20)),
      iso(at(10, 20)),
      at(10, 20) + 45_000,
    )
    expect(stopped).toMatchObject({
      endAt: iso(at(10, 20)),
      deleted: true,
    })
  })

  it('counts overlapping paused tasks once (case F)', () => {
    const result = totals([
      paused(at(10, 20), at(10, 40), 'paused-1', 'group-1'),
      paused(at(10, 25), at(10, 35), 'paused-2', 'group-2'),
    ])
    expect([result.totalMinutes, result.breakMinutes]).toEqual([20, 20])
  })

  it('unions actual breaks with paused time (case G)', () => {
    const result = totals([
      paused(at(10, 20), at(10, 40)),
      entry('Break', at(10, 25), at(10, 35), 'break'),
    ])
    expect([result.totalMinutes, result.breakMinutes, result.byType.Break]).toEqual([20, 20, 10])
  })

  it('ignores paused intervals when counting overlaps with a still-running task (case H)', () => {
    const before = [
      entry('Meeting', at(10, 0), at(10, 40), 'meeting'),
      entry('Work', at(10, 10), at(10, 50), 'work'),
    ]
    const after = [
      entry('Meeting', at(10, 0), at(10, 20), 'meeting'),
      paused(at(10, 20), at(10, 40)),
      entry('Work', at(10, 10), at(10, 50), 'work'),
    ]
    expect([overlapCount(before, 'meeting'), overlapCount(before, 'work')]).toEqual([1, 1])
    expect([overlapCount(after, 'meeting'), overlapCount(after, 'work'), overlapCount(after, 'paused')]).toEqual([1, 1, 0])
  })

  it('creates a pause record that preserves the task details and group id', () => {
    const task = entry('Meeting', at(10, 0), null, 'meeting', {
      withWho: 'Asha',
      forWhat: 'Planning',
    })
    const result = createPauseTransition(
      task,
      'paused-id',
      'group-id',
      iso(at(10, 20)),
      at(10, 20) + 12_000,
      '2026-12-05',
    )
    expect(result.endedTask.endAt).toBe(iso(at(10, 20)))
    expect(result.endedTask.taskGroupId).toBe('group-id')
    expect(result.pausedEntry).toMatchObject({
      type: 'Paused',
      pausedType: 'Meeting',
      taskGroupId: 'group-id',
      withWho: 'Asha',
      forWhat: 'Planning',
      endAt: null,
    })
  })
})

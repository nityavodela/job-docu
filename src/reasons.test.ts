import { beforeEach, describe, expect, it } from 'vitest'
import { addSavedPhrase, appendReason, getRecentReasons, getSavedPhrases, hideRecentReason, isSavedPhrases, removeSavedPhrase } from './reasons'
import type { Entry, LogEvent } from './model'

const saved = new Map<string, string>()

beforeEach(() => {
  saved.clear()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
    },
  })
})

describe('quick reasons', () => {
  it('starts with the required per-type phrases and supports device-local edits', () => {
    expect(getSavedPhrases().Work).toContain('Waiting on someone')
    expect(getSavedPhrases()['Connection lost']).toEqual(['VPN down', 'Wi-Fi down', 'Power cut', 'ISP outage'])
    addSavedPhrase('Meeting', '  Retrospective  ')
    removeSavedPhrase('Meeting', 'Review')
    expect(getSavedPhrases().Meeting).toContain('Retrospective')
    expect(getSavedPhrases().Meeting).not.toContain('Review')
  })

  it('validates phrase data carried by backups', () => {
    expect(isSavedPhrases({ Work: ['Testing'], 'System restart': ['Freeze'] })).toBe(true)
    expect(isSavedPhrases({ Work: ['x'.repeat(201)] })).toBe(false)
    expect(isSavedPhrases({ Unknown: ['Testing'] })).toBe(false)
  })

  it('appends phrases and prevents overflow or duplicate chips', () => {
    expect(appendReason('Planning', 'Review')).toBe('Planning, Review')
    expect(appendReason('Planning, Review', 'review')).toBe('Planning, Review')
    expect(appendReason('x'.repeat(199), 'Blocked')).toBe('x'.repeat(199))
  })

  it('ranks same-type recent reasons, filters older data, and remembers hidden reasons', () => {
    const now = Date.parse('2026-11-29T00:00:00Z')
    const record = (id: string, phrase: string, updatedAt: number, type: 'Work' | 'Connection lost' = 'Work'): Entry | LogEvent => ({
      id,
      kind: type === 'Work' ? 'entry' : 'event',
      ...(type === 'Work' ? {
        date: '2026-11-28',
        startAt: '2026-11-28T10:00:00.000Z',
        endAt: '2026-11-28T10:10:00.000Z',
        withWho: null,
      } : { occurredAt: '2026-11-28T10:00:00.000Z' }),
      type,
      forWhat: phrase,
      createdAt: new Date(updatedAt).toISOString(),
      updatedAt: new Date(updatedAt).toISOString(),
      deleted: false,
    }) as Entry | LogEvent

    const records = [
      record('1', 'Testing', now - 1_000),
      record('2', 'Testing', now - 2_000),
      record('3', 'Planning', now - 3_000),
      record('4', 'Old', now - 31 * 24 * 60 * 60_000),
      record('5', 'VPN down', now - 1_000, 'Connection lost'),
    ]
    expect(getRecentReasons(records, 'Work', now)).toEqual(['Testing', 'Planning'])
    const hidden = hideRecentReason('Work', 'Testing').Work
    expect(getRecentReasons(records, 'Work', now, hidden)).toEqual(['Planning'])
    expect(getRecentReasons(records, 'Connection lost', now)).toEqual(['VPN down'])
  })
})

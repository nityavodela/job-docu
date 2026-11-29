import { describe, expect, it } from 'vitest'
import { asDatabaseValues, validateRecord } from './_shared'

const common = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  createdAt: '2026-11-29T06:00:00.000Z',
  updatedAt: '2026-11-29T06:00:00.000Z',
  deleted: false,
}

describe('sync API type and reason validation', () => {
  it('accepts Status call entries and stores event reasons in the existing forWhat column', () => {
    const statusCall = validateRecord({
      ...common,
      kind: 'entry',
      date: '2026-11-29',
      startAt: '2026-11-29T06:00:00.000Z',
      endAt: null,
      type: 'Status call',
      withWho: 'All',
      forWhat: 'Daily status',
    })
    expect(statusCall?.kind).toBe('entry')

    const event = validateRecord({
      ...common,
      kind: 'event',
      occurredAt: '2026-11-29T06:00:00.000Z',
      type: 'Connection lost',
      forWhat: 'VPN down',
    })
    expect(event?.kind).toBe('event')
    if (event) expect(asDatabaseValues(event)[7]).toBe('VPN down')
  })

  it('rejects reasons longer than 200 characters on entries and events', () => {
    expect(validateRecord({
      ...common,
      kind: 'entry',
      date: '2026-11-29',
      startAt: '2026-11-29T06:00:00.000Z',
      endAt: null,
      type: 'Work',
      withWho: null,
      forWhat: 'x'.repeat(201),
    })).toBeNull()
    expect(validateRecord({
      ...common,
      kind: 'event',
      occurredAt: '2026-11-29T06:00:00.000Z',
      type: 'System restart',
      forWhat: 'x'.repeat(201),
    })).toBeNull()
  })
})

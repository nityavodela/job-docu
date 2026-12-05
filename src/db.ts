import Dexie, { type EntityTable } from 'dexie'
import { ENTRY_TYPES, EVENT_TYPES, TASK_TYPES, type EntryType, type EventType, type Entry, type LogEvent, type LogRecord, type TaskType } from './model'
import { createPauseTransition, createResumeTransition, stopPausedTransition } from './taskSegments'
import { addImportedNames, getLocalNames } from './names'
import { getSavedPhrases, isSavedPhrases, mergeSavedPhrases } from './reasons'

export {
  ENTRY_TYPES,
  EVENT_TYPES,
  type Entry,
  type EntryType,
  type EventType,
  type LogEvent,
  type LogRecord,
  type TaskType,
} from './model'

class WorkLogDatabase extends Dexie {
  records!: EntityTable<LogRecord, 'id'>
  syncMeta!: EntityTable<{ key: string; value: string }, 'key'>

  constructor() {
    super('personal-work-log')
    this.version(1).stores({ records: 'id, kind, date, startAt, occurredAt, deleted' })
    this.version(2)
      .stores({
        records: 'id, kind, date, startAt, occurredAt, deleted, syncStatus, syncPendingSince, updatedAt',
        syncMeta: 'key',
      })
      .upgrade(async (transaction) => {
        const now = Date.now()
        await transaction.table('records').toCollection().modify((record: LogRecord) => {
          record.syncStatus = 'pending'
          const updatedAt = Date.parse(record.updatedAt)
          record.syncPendingSince = Number.isFinite(updatedAt) ? updatedAt : now
          if (record.kind === 'event' && (record.type as string) === 'Login: Office') {
            record.type = 'Logout: Home'
          }
        })
      })
    this.version(3)
      .stores({
        records: 'id, kind, date, startAt, occurredAt, deleted, syncStatus, syncPendingSince, updatedAt, createdAtExact',
        syncMeta: 'key',
      })
      .upgrade(async (transaction) => {
        await transaction.table('records').toCollection().modify((record: LogRecord) => {
          if (record.createdAtExact !== undefined) return
          const exactStart = record.kind === 'entry' ? record.startedAtExact : undefined
          const updatedAt = Date.parse(record.updatedAt)
          record.createdAtExact = exactStart ?? (Number.isFinite(updatedAt) ? updatedAt : Date.now())
        })
      })
    this.version(4)
      .stores({
        records: 'id, kind, date, startAt, occurredAt, deleted, syncStatus, syncPendingSince, updatedAt, createdAtExact',
        syncMeta: 'key',
      })
      .upgrade(async (transaction) => {
        await transaction.table('records').toCollection().modify((record: LogRecord) => {
          if (record.kind !== 'entry') return
          record.taskGroupId ??= null
          record.pausedType ??= null
        })
      })
  }
}

const database = new WorkLogDatabase()

export function newId(): string {
  return crypto.randomUUID()
}

export async function getRecords(): Promise<LogRecord[]> {
  const records = await database.records.toArray()
  const migrationTime = new Date().toISOString()
  const pendingSince = Date.now()
  const migrated: LogRecord[] = records.map((record): LogRecord => {
    const updated = migrateLegacyEvent(record) as LogRecord
    return updated === record
      ? record
      : { ...updated, updatedAt: migrationTime, syncStatus: 'pending' as const, syncPendingSince: pendingSince }
  })
  const changed = migrated.filter((record, index) => record !== records[index])
  if (changed.length) await database.records.bulkPut(changed)
  return migrated
}

function withCreatedAtExact(record: LogRecord): LogRecord {
  if (record.createdAtExact !== undefined) return record
  const exactStart = record.kind === 'entry' ? record.startedAtExact : undefined
  const updatedAt = Date.parse(record.updatedAt)
  return {
    ...record,
    createdAtExact: exactStart ?? (Number.isFinite(updatedAt) ? updatedAt : Date.now()),
  }
}

function migrateLegacyEvent(record: unknown): unknown {
  if (
    record &&
    typeof record === 'object' &&
    (record as { kind?: unknown }).kind === 'event' &&
    (record as { type?: string }).type === 'Login: Office'
  ) {
    return { ...record, type: 'Logout: Home' }
  }
  return record
}

export async function saveRecord(record: LogRecord): Promise<void> {
  await database.transaction('rw', database.records, () => putRecordInTransaction(record))
}

async function putRecordInTransaction(record: LogRecord): Promise<void> {
  const previous = await database.records.get(record.id)
  const createdAtExact = previous?.createdAtExact
    ?? record.createdAtExact
    ?? (record.kind === 'entry' ? record.startedAtExact : undefined)
    ?? Date.parse(record.updatedAt)
  await database.records.put({
    ...record,
    createdAtExact: Number.isFinite(createdAtExact) ? createdAtExact : Date.now(),
    updatedAt: new Date().toISOString(),
    syncStatus: 'pending',
    syncPendingSince: Date.now(),
  })
}

export async function pauseRunningEntry(
  taskId: string,
  pausedId: string,
  generatedGroupId: string,
  at: string,
  exactAt: number,
  date: string,
): Promise<void> {
  await database.transaction('rw', database.records, async () => {
    const task = await database.records.get(taskId)
    if (!task || task.kind !== 'entry' || task.deleted || task.endAt !== null || task.type === 'Paused') {
      throw new Error('This task is no longer running.')
    }
    const taskGroupId = task.taskGroupId ?? generatedGroupId
    const { endedTask, pausedEntry } = createPauseTransition(
      task,
      pausedId,
      taskGroupId,
      at,
      exactAt,
      date,
    )
    await putRecordInTransaction(endedTask)
    await putRecordInTransaction(pausedEntry)
  })
}

export async function resumePausedEntry(
  pausedId: string,
  resumedId: string,
  at: string,
  exactAt: number,
  date: string,
): Promise<void> {
  await database.transaction('rw', database.records, async () => {
    const paused = await database.records.get(pausedId)
    if (!paused || paused.kind !== 'entry' || paused.deleted || paused.endAt !== null || paused.type !== 'Paused') {
      throw new Error('This task is no longer paused.')
    }
    const previousTask = (await database.records.toArray())
      .filter((record): record is Entry =>
        record.kind === 'entry' &&
        !record.deleted &&
        record.type !== 'Paused' &&
        record.taskGroupId === paused.taskGroupId &&
        record.endAt === paused.startAt,
      )
      .sort((left, right) => Date.parse(right.startAt) - Date.parse(left.startAt))[0]
    const transition = createResumeTransition(paused, previousTask, resumedId, at, exactAt, date)
    await putRecordInTransaction(transition.pausedEntry)
    if (transition.reopenedTask) await putRecordInTransaction(transition.reopenedTask)
    if (transition.resumedTask) await putRecordInTransaction(transition.resumedTask)
  })
}

export async function stopPausedEntry(pausedId: string, at: string, exactAt: number): Promise<void> {
  await database.transaction('rw', database.records, async () => {
    const paused = await database.records.get(pausedId)
    if (!paused || paused.kind !== 'entry' || paused.deleted || paused.endAt !== null || paused.type !== 'Paused') {
      throw new Error('This task is no longer paused.')
    }
    await putRecordInTransaction(stopPausedTransition(paused, at, exactAt))
  })
}

export async function stopEntriesAtomically(
  entries: readonly Entry[],
  at: string,
  exactAt: number,
): Promise<number> {
  return database.transaction('rw', database.records, async () => {
    let stopped = 0
    for (const entry of entries) {
      const current = await database.records.get(entry.id)
      if (!current || current.kind !== 'entry' || current.deleted || current.endAt !== null) continue
      const updated = current.type === 'Paused'
        ? stopPausedTransition(current, at, exactAt)
        : { ...current, endAt: at, endedAtExact: exactAt }
      await putRecordInTransaction(updated)
      stopped += 1
    }
    return stopped
  })
}

export async function softDeleteRecord(record: LogRecord): Promise<void> {
  await saveRecord({ ...record, deleted: true })
}

export async function makeBackup(): Promise<string> {
  const records = await getRecords()
  return JSON.stringify({
    format: 'personal-work-log',
    version: 6,
    records,
    names: getLocalNames(),
    phrases: getSavedPhrases(),
  }, null, 2)
}

export function isLogRecord(value: unknown): value is LogRecord {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<LogRecord>
  if (
    typeof item.id !== 'string' ||
    typeof item.createdAt !== 'string' ||
    typeof item.updatedAt !== 'string' ||
    typeof item.deleted !== 'boolean' ||
    (item.createdAtExact !== undefined && (typeof item.createdAtExact !== 'number' || !Number.isFinite(item.createdAtExact))) ||
    (item.syncStatus !== undefined && item.syncStatus !== 'pending' && item.syncStatus !== 'synced') ||
    (item.syncPendingSince !== undefined && (typeof item.syncPendingSince !== 'number' || !Number.isFinite(item.syncPendingSince)))
  ) return false

  if (item.kind === 'entry') {
    const entry = item as Partial<Entry>
    const validTaskGroupId = entry.taskGroupId === undefined ||
      entry.taskGroupId === null ||
      (typeof entry.taskGroupId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(entry.taskGroupId))
    const validPausedType = entry.pausedType === undefined ||
      entry.pausedType === null ||
      TASK_TYPES.includes(entry.pausedType as TaskType)
    return (
      typeof entry.date === 'string' &&
      typeof entry.startAt === 'string' &&
      (entry.endAt === null || typeof entry.endAt === 'string') &&
      ENTRY_TYPES.includes(entry.type as EntryType) &&
      (entry.withWho === null || typeof entry.withWho === 'string') &&
      typeof entry.forWhat === 'string' &&
      validTaskGroupId &&
      validPausedType &&
      (entry.type !== 'Paused' || (
        typeof entry.taskGroupId === 'string' &&
        TASK_TYPES.includes(entry.pausedType as TaskType)
      )) &&
      (entry.type === 'Paused' || entry.pausedType == null) &&
      (entry.startedAtExact === undefined || (typeof entry.startedAtExact === 'number' && Number.isFinite(entry.startedAtExact))) &&
      (entry.endedAtExact === undefined || (typeof entry.endedAtExact === 'number' && Number.isFinite(entry.endedAtExact)))
    )
  }

  if (item.kind === 'event') {
    const event = item as Partial<LogEvent>
    return (
      typeof event.occurredAt === 'string' &&
      EVENT_TYPES.includes(event.type as EventType) &&
      (event.forWhat === undefined || typeof event.forWhat === 'string')
    )
  }
  return false
}

export async function restoreBackup(contents: string): Promise<number> {
  const backup: unknown = JSON.parse(contents)
  if (
    !backup ||
    typeof backup !== 'object' ||
    (backup as { format?: unknown }).format !== 'personal-work-log' ||
    ![undefined, 1, 2, 3, 4, 5, 6].includes((backup as { version?: number }).version) ||
    !Array.isArray((backup as { records?: unknown }).records)
  ) {
    throw new Error('This file is not a valid Work log backup.')
  }

  const parsedBackup = backup as { records: unknown[]; names?: unknown; phrases?: unknown }
  if (
    parsedBackup.names !== undefined &&
    (!Array.isArray(parsedBackup.names) || !parsedBackup.names.every((name) =>
      typeof name === 'string' && name.trim().length > 0 && !name.includes(','),
    ))
  ) {
    throw new Error('This file is not a valid Work log backup.')
  }
  if (parsedBackup.phrases !== undefined && !isSavedPhrases(parsedBackup.phrases)) {
    throw new Error('This file is not a valid Work log backup.')
  }
  const migratedRecords = parsedBackup.records.map(migrateLegacyEvent)
  if (!migratedRecords.every(isLogRecord)) {
    throw new Error('This file is not a valid Work log backup.')
  }
  const pendingSince = Date.now()
  const incoming = (migratedRecords as LogRecord[]).map((record) => ({
    ...withCreatedAtExact(record),
    syncStatus: 'pending' as const,
    syncPendingSince: pendingSince,
  }))
  const existingIds = new Set(await database.records.toCollection().primaryKeys())
  const newRecords = incoming.filter((record) => {
    if (existingIds.has(record.id)) return false
    existingIds.add(record.id)
    return true
  })
  if (newRecords.length) await database.records.bulkAdd(newRecords)
  if (parsedBackup.names) addImportedNames(parsedBackup.names as string[])
  if (parsedBackup.phrases) mergeSavedPhrases(parsedBackup.phrases)
  return newRecords.length
}

export async function getPendingRecords(limit = 100): Promise<LogRecord[]> {
  return database.records.where('syncStatus').equals('pending').limit(limit).toArray()
}

export async function getPendingSummary(): Promise<{ count: number; oldestPendingSince?: number }> {
  const records = await database.records.where('syncStatus').equals('pending').toArray()
  const oldestPendingSince = records.reduce<number | undefined>((oldest, record) => {
    const pendingSince = record.syncPendingSince
    return typeof pendingSince === 'number' && (oldest === undefined || pendingSince < oldest)
      ? pendingSince
      : oldest
  }, undefined)
  return {
    count: records.length,
    oldestPendingSince,
  }
}

export async function markRecordsSynced(
  submitted: Array<{ id: string; updatedAt: string }>,
): Promise<void> {
  await database.transaction('rw', database.records, async () => {
    for (const item of submitted) {
      const current = await database.records.get(item.id)
      if (current?.syncStatus !== 'pending' || current.updatedAt !== item.updatedAt) continue
      await database.records.put({ ...current, syncStatus: 'synced', syncPendingSince: undefined })
    }
  })
}

export async function mergePulledRecords(incoming: LogRecord[]): Promise<void> {
  await database.transaction('rw', database.records, async () => {
    for (const rawRemote of incoming) {
      const remote = withCreatedAtExact(rawRemote)
      const local = await database.records.get(remote.id)
      if (local?.syncStatus === 'pending') continue
      if (
        local?.kind === 'entry' &&
        local.endAt === null &&
        remote.kind === 'entry' &&
        remote.endAt === null
      ) continue
      if (local && Date.parse(local.updatedAt) >= Date.parse(remote.updatedAt)) {
        if (Date.parse(local.updatedAt) > Date.parse(remote.updatedAt)) {
          await database.records.put({
            ...local,
            syncStatus: 'pending',
            syncPendingSince: Date.now(),
          })
        }
        continue
      }
      await database.records.put({ ...remote, syncStatus: 'synced', syncPendingSince: undefined })
    }
  })
}

export async function getSyncCursor(): Promise<string> {
  return (await database.syncMeta.get('serverUpdatedAt'))?.value ?? '0'
}

export async function setSyncCursor(cursor: string): Promise<void> {
  await database.syncMeta.put({ key: 'serverUpdatedAt', value: cursor })
}

export const ENTRY_TYPES = [
  'Work',
  'Meeting',
  'Doubts/Queries',
  'Replies',
  'Status call',
  'Break',
  'Washroom',
  'Lunch',
  'Paused',
] as const
export const TASK_TYPES = [
  'Work',
  'Meeting',
  'Doubts/Queries',
  'Replies',
  'Status call',
] as const
export const SELECTABLE_ENTRY_TYPES = [
  'Work',
  'Meeting',
  'Doubts/Queries',
  'Replies',
  'Status call',
  'Break',
  'Washroom',
  'Lunch',
] as const
export const NAME_ENTRY_TYPES = [
  'Meeting',
  'Doubts/Queries',
  'Replies',
  'Status call',
] as const
export const EVENT_TYPES = [
  'Clock in',
  'Clock out',
  'Login: Home',
  'Logout: Home',
  'System restart',
  'Connection lost',
  'Reconnected',
] as const

export type EntryType = (typeof ENTRY_TYPES)[number]
export type TaskType = (typeof TASK_TYPES)[number]
export type EventType = (typeof EVENT_TYPES)[number]
export type SyncStatus = 'pending' | 'synced'

export interface BaseRecord {
  id: string
  createdAt: string
  createdAtExact?: number
  updatedAt: string
  deleted: boolean
  syncStatus?: SyncStatus
  syncPendingSince?: number
}

export interface Entry extends BaseRecord {
  kind: 'entry'
  date: string
  startAt: string
  endAt: string | null
  type: EntryType
  withWho: string | null
  forWhat: string
  taskGroupId?: string | null
  pausedType?: TaskType | null
  startedAtExact?: number
  endedAtExact?: number
}

export interface LogEvent extends BaseRecord {
  kind: 'event'
  occurredAt: string
  type: EventType
  forWhat?: string
}

export type LogRecord = Entry | LogEvent

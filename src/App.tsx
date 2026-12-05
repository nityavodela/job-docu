import { useEffect, useMemo, useRef, useState } from 'react'
import { liveQuery } from 'dexie'
import { addDays, format, parseISO } from 'date-fns'
import {
  EVENT_TYPES,
  type Entry,
  type EntryType,
  type EventType,
  type LogEvent,
  type LogRecord,
  getRecords,
  makeBackup,
  newId,
  pauseRunningEntry,
  restoreBackup,
  resumePausedEntry,
  saveRecord,
  stopEntriesAtomically,
  stopPausedEntry,
  softDeleteRecord,
} from './db'
import { NAME_ENTRY_TYPES, SELECTABLE_ENTRY_TYPES, TASK_TYPES, type TaskType } from './model'
import {
  getSyncToken,
  localWriteCompleted,
  saveSyncToken,
  startSyncLifecycle,
  syncNow,
  subscribeToSyncStatus,
  testSyncConnection,
  type SyncSnapshot,
} from './sync'
import {
  addImportedNames,
  getLocalNames,
  getNamesFromEntries,
  ALL_NAME,
  rememberName,
  removeSavedName,
  splitNames,
} from './names'
import {
  addSavedPhrase,
  appendReason,
  getHiddenReasons,
  getRecentReasons,
  getSavedPhrases,
  hideRecentReason,
  REASON_TYPES,
  removeSavedPhrase,
  type HiddenReasons,
  type ReasonType,
  type SavedPhrases,
} from './reasons'
import { calculateDayTotals } from './totals'
import { calculateDayOverlaps } from './overlaps'
import { isPausableType } from './taskSegments'

const TIME_ZONE = 'Asia/Kolkata'
const NAME_ENTRY_TYPE_SET: ReadonlySet<EntryType> = new Set(NAME_ENTRY_TYPES)
type TaskStrip =
  | { id: string; kind: 'interrupt'; taskType: TaskType }
  | { id: string; kind: 'resume'; pausedEntries: Entry[] }
type SettingsPage = 'menu' | 'sync' | 'names' | 'phrases' | 'backup'
const dayFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})
const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

function dateInIndia(value: Date): string {
  const parts = dayFormatter.formatToParts(value)
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

function timeInIndia(value: Date | string): string {
  return timeFormatter.format(typeof value === 'string' ? new Date(value) : value)
}

function indiaTimeToIso(date: string, time: string): string {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return new Date(Date.UTC(year, month - 1, day, hour, minute) - 330 * 60_000).toISOString()
}

function currentMinute(): Date {
  const now = new Date()
  now.setSeconds(0, 0)
  return now
}

function clockMinute(value: number): number {
  return Math.floor(value / 60_000) * 60_000
}

function dayRange(date: string): [number, number] {
  const nextDate = format(addDays(parseISO(date), 1), 'yyyy-MM-dd')
  return [
    Date.parse(indiaTimeToIso(date, '00:00')),
    Date.parse(indiaTimeToIso(nextDate, '00:00')),
  ]
}

function durationLabel(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / 60_000))
  const hours = Math.floor(minutes / 60)
  const remaining = minutes % 60
  return hours ? `${hours}h ${remaining}m` : `${remaining}m`
}

function minutesLabel(minutes: number): string {
  return durationLabel(minutes * 60_000)
}

function entryTypeLabel(type: EntryType | EventType): string {
  return type === 'Doubts/Queries' ? 'Doubts / Queries' : type
}

function entryMarkClass(type: EntryType): string {
  return `mark-${type.toLowerCase().replace(/[\/\s]+/g, '-')}`
}

function eventDate(event: LogEvent): string {
  return dateInIndia(new Date(event.occurredAt))
}

function entryDuration(entry: Entry, now: number): number {
  const start = clockMinute(Date.parse(entry.startAt))
  const end = entry.endAt ? clockMinute(Date.parse(entry.endAt)) : clockMinute(now)
  return Math.max(0, end - start)
}

function formatDurationForDisplay(entry: Entry, now: number): string {
  const start = clockMinute(Date.parse(entry.startAt))
  const end = entry.endAt ? clockMinute(Date.parse(entry.endAt)) : clockMinute(now)
  if (start === end) return '<1m'
  return durationLabel(Math.max(0, end - start))
}

function exactDurationSeconds(entry: Entry, now: number): number | undefined {
  if (entry.startedAtExact === undefined) return undefined
  const end = entry.endedAtExact ?? (entry.endAt === null ? now : undefined)
  return end === undefined ? undefined : Math.floor(Math.max(0, end - entry.startedAtExact) / 1000)
}

function formatDay(date: string): string {
  return format(parseISO(date), 'EEEE, d MMMM yyyy')
}

function pausedTaskLabel(entry: Entry): string {
  return [
    entry.pausedType ? entryTypeLabel(entry.pausedType) : 'Task',
    entry.withWho,
    entry.forWhat,
  ].filter(Boolean).join(' · ')
}

function App() {
  const [records, setRecords] = useState<LogRecord[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [selectedDate, setSelectedDate] = useState(() => dateInIndia(new Date()))
  const [now, setNow] = useState(() => currentMinute().getTime())
  const [editor, setEditor] = useState<{ entry?: Entry; endOnly?: boolean } | null>(null)
  const [storageStatus, setStorageStatus] = useState('Checking…')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsPage, setSettingsPage] = useState<SettingsPage>('menu')
  const [actionPanel, setActionPanel] = useState<'start' | 'events' | null>(null)
  const [reasonRecord, setReasonRecord] = useState<LogRecord | null>(null)
  const [reasonStartSection, setReasonStartSection] = useState<'time' | 'forWhat' | 'reason'>('forWhat')
  const [overlapEntryId, setOverlapEntryId] = useState<string | null>(null)
  const [quickReasonTarget, setQuickReasonTarget] = useState<LogEvent | null>(null)
  const [undoableStatusCall, setUndoableStatusCall] = useState<Entry | null>(null)
  const undoStatusCallTimer = useRef<number | undefined>(undefined)
  const [taskStrip, setTaskStrip] = useState<TaskStrip | null>(null)
  const taskStripTimer = useRef<number | undefined>(undefined)
  const [startType, setStartType] = useState<EntryType>('Work')
  const [startNames, setStartNames] = useState<string[]>([])
  const [startForWhat, setStartForWhat] = useState('')
  const [localNames, setLocalNames] = useState<string[]>(getLocalNames)
  const [savedPhrases, setSavedPhrases] = useState<SavedPhrases>(getSavedPhrases)
  const [hiddenReasons, setHiddenReasons] = useState<HiddenReasons>(getHiddenReasons)
  const [syncSnapshot, setSyncSnapshot] = useState<SyncSnapshot>({
    state: 'not-configured',
    pendingCount: 0,
    hasLongPending: false,
  })

  useEffect(() => {
    const subscription = liveQuery(() => getRecords()).subscribe({
      next: (loadedRecords) => {
        setRecords(loadedRecords)
        setLoadFailed(false)
      },
      error: (cause: unknown) => {
        setLoadFailed(true)
        setError(`Could not load saved data: ${String(cause)}`)
      },
    })
    let timer: number
    const refreshAtNextMinute = () => {
      setNow(currentMinute().getTime())
      timer = window.setTimeout(
        refreshAtNextMinute,
        60_000 - (Date.now() % 60_000),
      )
    }
    const refreshWhenVisible = () => {
      if (document.visibilityState === 'visible') {
        window.clearTimeout(timer)
        refreshAtNextMinute()
      }
    }
    refreshAtNextMinute()
    document.addEventListener('visibilitychange', refreshWhenVisible)
    void navigator.storage?.persist?.().then((granted) => {
      setStorageStatus(granted ? 'Persistent storage enabled' : 'Storage may be cleared by your browser')
    }).catch((cause: unknown) => {
      setStorageStatus('Persistent storage unavailable')
      setError(`Could not request persistent storage: ${String(cause)}`)
    })
    if (!navigator.storage?.persist) setStorageStatus('Persistent storage unavailable')
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', refreshWhenVisible)
      subscription.unsubscribe()
    }
  }, [])

  useEffect(() => {
    const unsubscribe = subscribeToSyncStatus(setSyncSnapshot)
    const stopLifecycle = startSyncLifecycle()
    return () => {
      unsubscribe()
      stopLifecycle()
    }
  }, [])

  useEffect(() => {
    const root = document.documentElement
    const viewport = window.visualViewport
    const updateViewport = () => {
      const height = viewport?.height ?? window.innerHeight
      const offsetTop = viewport?.offsetTop ?? 0
      root.style.setProperty('--visual-viewport-height', `${height}px`)
      root.style.setProperty('--visual-viewport-offset-top', `${offsetTop}px`)
      root.style.setProperty('--keyboard-height', `${Math.max(0, window.innerHeight - height - offsetTop)}px`)
    }
    updateViewport()
    viewport?.addEventListener('resize', updateViewport)
    viewport?.addEventListener('scroll', updateViewport)
    window.addEventListener('resize', updateViewport)
    return () => {
      viewport?.removeEventListener('resize', updateViewport)
      viewport?.removeEventListener('scroll', updateViewport)
      window.removeEventListener('resize', updateViewport)
      root.style.removeProperty('--visual-viewport-height')
      root.style.removeProperty('--visual-viewport-offset-top')
      root.style.removeProperty('--keyboard-height')
    }
  }, [])

  useEffect(() => () => {
    if (undoStatusCallTimer.current !== undefined) window.clearTimeout(undoStatusCallTimer.current)
    if (taskStripTimer.current !== undefined) window.clearTimeout(taskStripTimer.current)
  }, [])

  const [dayStart, dayEnd] = dayRange(selectedDate)
  const todayDate = dateInIndia(new Date(now))
  const isToday = selectedDate === todayDate
  const isPast = selectedDate < todayDate
  const isFuture = selectedDate > todayDate
  const previousToday = useRef(todayDate)
  useEffect(() => {
    if (previousToday.current === todayDate) return
    const oldToday = previousToday.current
    previousToday.current = todayDate
    if (selectedDate === oldToday) {
      setSelectedDate(todayDate)
      setEditor(null)
      setActionPanel(null)
    }
  }, [selectedDate, todayDate])
  const loadedRecords = records ?? []
  const dayRecords = useMemo(() => loadedRecords.filter((record) => {
    if (record.deleted) return false
    if (record.kind === 'event') return eventDate(record) === selectedDate
    if (record.endAt === null && selectedDate === todayDate && record.date <= todayDate) return true
    const start = clockMinute(Date.parse(record.startAt))
    const end = record.endAt ? clockMinute(Date.parse(record.endAt)) : clockMinute(now)
    return start < dayEnd && end > dayStart
  }), [loadedRecords, selectedDate, dayStart, dayEnd, now, todayDate])

  const entries = dayRecords.filter((record): record is Entry => record.kind === 'entry')
  const events = dayRecords.filter((record): record is LogEvent => record.kind === 'event')
  const nameUsage = new Map<string, number>()
  for (const record of loadedRecords) {
    if (record.kind !== 'entry' || record.deleted) continue
    for (const name of splitNames(record.withWho ?? '')) {
      const key = name.toLocaleLowerCase()
      nameUsage.set(key, (nameUsage.get(key) ?? 0) + 1)
    }
  }
  const nameOptions = [
    ALL_NAME,
    ...localNames
      .filter((name) => name.toLocaleLowerCase() !== ALL_NAME.toLocaleLowerCase())
      .map((name, index) => ({ name, index }))
      .sort((left, right) =>
        (nameUsage.get(right.name.toLocaleLowerCase()) ?? 0) - (nameUsage.get(left.name.toLocaleLowerCase()) ?? 0) ||
        left.index - right.index,
      )
      .map(({ name }) => name),
  ]
  const importableNames = getNamesFromEntries(loadedRecords)
    .filter((name) => !localNames.some((saved) => saved.toLocaleLowerCase() === name.toLocaleLowerCase()))
  const createdAtExact = (record: LogRecord) => {
    if (record.createdAtExact !== undefined) return record.createdAtExact
    const exactStart = record.kind === 'entry' ? record.startedAtExact : undefined
    const updatedAt = Date.parse(record.updatedAt)
    return exactStart ?? (Number.isFinite(updatedAt) ? updatedAt : 0)
  }
  const sortedRecords = [...dayRecords].sort((a, b) => {
    const aTime = a.kind === 'entry' ? a.startAt : a.occurredAt
    const bTime = b.kind === 'entry' ? b.startAt : b.occurredAt
    return Date.parse(bTime) - Date.parse(aTime) ||
      createdAtExact(b) - createdAtExact(a) ||
      b.id.localeCompare(a.id)
  })
  const timeOrderedRecords = [...sortedRecords].reverse()
  const runningEntries = isToday
    ? sortedRecords.filter((record): record is Entry =>
      record.kind === 'entry' && record.endAt === null && record.date === todayDate)
    : []
  const leftRunningEntries = isToday
    ? sortedRecords.filter((record): record is Entry =>
      record.kind === 'entry' && record.endAt === null && record.date < todayDate)
    : []
  const dailyListRecords = sortedRecords.filter((record) => record.kind !== 'entry' || record.endAt !== null)
  const activeMinutesByTaskGroup = new Map<string, number>()
  for (const record of loadedRecords) {
    if (
      record.kind !== 'entry' ||
      record.deleted ||
      record.type === 'Paused' ||
      !record.taskGroupId
    ) continue
    const start = Math.max(dayStart, clockMinute(Date.parse(record.startAt)))
    const end = Math.min(dayEnd, clockMinute(record.endAt ? Date.parse(record.endAt) : now))
    if (end > start) {
      activeMinutesByTaskGroup.set(
        record.taskGroupId,
        (activeMinutesByTaskGroup.get(record.taskGroupId) ?? 0) + Math.floor((end - start) / 60_000),
      )
    }
  }
  const totals = calculateDayTotals(entries, dayStart, dayEnd, now)
  const overlaps = useMemo(
    () => calculateDayOverlaps(dayRecords, dayStart, dayEnd, now),
    [dayRecords, dayStart, dayEnd, now],
  )
  const overlapSummary = overlaps.overlappingEntries > 0
    ? `Overlaps: ${overlaps.overlappingEntries} entries, up to ${overlaps.peakConcurrent} at once, ${overlaps.overlappedMinutes}m`
    : ''
  const overlapOwner = overlapEntryId
    ? entries.find((entry) => entry.id === overlapEntryId) ?? null
    : null
  const overlappingEntriesForSheet = overlapEntryId
    ? entries.filter((entry) => overlaps.overlappingEntryIdsById.get(overlapEntryId)?.includes(entry.id))
    : []
  const reportItems = dayRecords.map((record) => {
    if (record.kind === 'event') {
      return { record, start: Date.parse(record.occurredAt), end: undefined as number | undefined, duration: '' }
    }
    const start = Math.max(dayStart, clockMinute(Date.parse(record.startAt)))
    const end = Math.min(
      dayEnd,
      clockMinute(record.endAt ? Date.parse(record.endAt) : now),
    )
    const duration = end === start ? '<1m' : minutesLabel(Math.max(0, end - start) / 60_000)
    return { record, start, end, duration }
  }).sort((left, right) => left.start - right.start ||
    createdAtExact(left.record) - createdAtExact(right.record) ||
    left.record.id.localeCompare(right.record.id))

  const clockIn = events.filter((event) => event.type === 'Clock in')
    .sort((a, b) => a.occurredAt.localeCompare(b.occurredAt))[0]
  const clockOut = events.filter((event) => event.type === 'Clock out')
    .sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0]
  const restartCount = events.filter((event) => event.type === 'System restart').length
  const dropCount = events.filter((event) => event.type === 'Connection lost').length

  function addLocalName(rawName: string): string {
    const name = rememberName(rawName)
    setLocalNames(getLocalNames())
    return name
  }

  function addNamesToDevice(rawNames: string[]): string[] {
    const added = addImportedNames(rawNames)
    setLocalNames(getLocalNames())
    return added
  }

  function removeNameFromDevice(name: string): void {
    removeSavedName(name)
    setLocalNames(getLocalNames())
    setStartNames((current) => current.filter((saved) => saved.toLocaleLowerCase() !== name.toLocaleLowerCase()))
  }

  function addPhrase(type: ReasonType, phrase: string): string {
    const added = addSavedPhrase(type, phrase)
    setSavedPhrases(getSavedPhrases())
    return added
  }

  function removePhrase(type: ReasonType, phrase: string): void {
    removeSavedPhrase(type, phrase)
    setSavedPhrases(getSavedPhrases())
  }

  function hideRecent(type: ReasonType, phrase: string): void {
    setHiddenReasons(hideRecentReason(type, phrase))
  }

  async function persist(record: LogRecord, message = ''): Promise<boolean> {
    try {
      await saveRecord(record)
      localWriteCompleted()
      setError('')
      setNotice(message)
      if (message) window.setTimeout(() => setNotice(''), 2500)
      return true
    } catch (cause) {
      setError(`Could not save your change: ${String(cause)}`)
      return false
    }
  }

  async function startEntry(
    type: EntryType,
    details: { withWho: string | null; forWhat: string } = { withWho: null, forWhat: '' },
    message = `${type} started`,
  ): Promise<Entry | null> {
    const startedAtExact = Date.now()
    const stamp = new Date(startedAtExact)
    stamp.setSeconds(0, 0)
    const iso = stamp.toISOString()
    const entry: Entry = {
      id: newId(),
      kind: 'entry',
      createdAtExact: startedAtExact,
      date: dateInIndia(stamp),
      startAt: iso,
      endAt: null,
      type,
      withWho: details.withWho,
      forWhat: details.forWhat,
      startedAtExact,
      createdAt: iso,
      updatedAt: iso,
      deleted: false,
    }
    return await persist(entry, message) ? entry : null
  }

  async function startStatusCall(): Promise<void> {
    const entry = await startEntry('Status call', { withWho: ALL_NAME, forWhat: '' }, '')
    if (!entry) return
    if (undoStatusCallTimer.current !== undefined) window.clearTimeout(undoStatusCallTimer.current)
    setUndoableStatusCall(entry)
    undoStatusCallTimer.current = window.setTimeout(() => {
      setUndoableStatusCall((current) => current?.id === entry.id ? null : current)
      undoStatusCallTimer.current = undefined
    }, 5_000)
  }

  async function undoStatusCall(): Promise<void> {
    const entry = undoableStatusCall
    if (!entry) return
    if (undoStatusCallTimer.current !== undefined) window.clearTimeout(undoStatusCallTimer.current)
    undoStatusCallTimer.current = undefined
    setUndoableStatusCall(null)
    try {
      await softDeleteRecord(entry)
      localWriteCompleted()
      setError('')
    } catch (cause) {
      setError(`Could not undo the Status call: ${String(cause)}`)
    }
  }

  async function addEvent(type: EventType) {
    const createdAtExact = Date.now()
    const stamp = new Date(createdAtExact)
    stamp.setSeconds(0, 0)
    const iso = stamp.toISOString()
    const event: LogEvent = {
      id: newId(),
      kind: 'event',
      createdAtExact,
      occurredAt: iso,
      type,
      forWhat: '',
      createdAt: iso,
      updatedAt: iso,
      deleted: false,
    }
    setActionPanel(null)
    setQuickReasonTarget(null)
    const saved = await persist(event, `${type} logged`)
    if (saved && (type === 'Connection lost' || type === 'System restart')) {
      setQuickReasonTarget(event)
      window.setTimeout(() => {
        setQuickReasonTarget((current) => current?.id === event.id ? null : current)
      }, 12_000)
    }
  }

  function dismissTaskStrip() {
    if (taskStripTimer.current !== undefined) window.clearTimeout(taskStripTimer.current)
    taskStripTimer.current = undefined
    setTaskStrip(null)
  }

  function showTaskStrip(strip: TaskStrip, dismissAfter?: number) {
    if (taskStripTimer.current !== undefined) window.clearTimeout(taskStripTimer.current)
    taskStripTimer.current = undefined
    setTaskStrip(strip)
    if (dismissAfter !== undefined) {
      taskStripTimer.current = window.setTimeout(() => {
        setTaskStrip((current) => current?.id === strip.id ? null : current)
        taskStripTimer.current = undefined
      }, dismissAfter)
    }
  }

  async function showResumeStrip() {
    try {
      const currentRecords = await getRecords()
      const pausedEntries = currentRecords
        .filter((record): record is Entry =>
          record.kind === 'entry' &&
          !record.deleted &&
          record.type === 'Paused' &&
          record.endAt === null,
        )
        .sort((left, right) =>
          Date.parse(right.startAt) - Date.parse(left.startAt) ||
          (right.createdAtExact ?? 0) - (left.createdAtExact ?? 0),
        )
        .slice(0, 3)
      if (!pausedEntries.length) {
        dismissTaskStrip()
        return
      }
      showTaskStrip({ id: newId(), kind: 'resume', pausedEntries })
    } catch (cause) {
      setError(`Could not load paused tasks: ${String(cause)}`)
    }
  }

  async function pauseTask(entry: Entry) {
    if (!isPausableType(entry.type)) return
    const exactAt = Date.now()
    const stamp = new Date(exactAt)
    stamp.setSeconds(0, 0)
    const at = stamp.toISOString()
    try {
      await pauseRunningEntry(entry.id, newId(), entry.taskGroupId ?? newId(), at, exactAt, dateInIndia(stamp))
      localWriteCompleted()
      setError('')
      setNotice('')
      showTaskStrip({ id: newId(), kind: 'interrupt', taskType: entry.type }, 10_000)
    } catch (cause) {
      setError(`Could not pause ${entry.type}: ${String(cause)}`)
    }
  }

  async function resumeTask(entry: Entry) {
    const exactAt = Date.now()
    const stamp = new Date(exactAt)
    stamp.setSeconds(0, 0)
    try {
      await resumePausedEntry(entry.id, newId(), stamp.toISOString(), exactAt, dateInIndia(stamp))
      localWriteCompleted()
      setError('')
      setNotice('')
      dismissTaskStrip()
    } catch (cause) {
      setError(`Could not resume ${pausedTaskLabel(entry)}: ${String(cause)}`)
    }
  }

  async function startInterruptingTask(type: TaskType) {
    dismissTaskStrip()
    if (type === 'Status call') await startStatusCall()
    else await startEntry(type)
  }

  async function stopEntry(entry: Entry) {
    const endedAtExact = Date.now()
    const stamp = new Date(endedAtExact)
    stamp.setSeconds(0, 0)
    const at = stamp.toISOString()
    try {
      if (entry.type === 'Paused') await stopPausedEntry(entry.id, at, endedAtExact)
      else await saveRecord({ ...entry, endAt: at, endedAtExact, updatedAt: at })
      localWriteCompleted()
      setError('')
      setNotice(`${entry.type} stopped`)
      window.setTimeout(() => setNotice(''), 2500)
      await showResumeStrip()
    } catch (cause) {
      setError(`Could not stop ${entry.type}: ${String(cause)}`)
    }
  }

  async function stopAll() {
    const running = runningEntries
    if (!running.length) return
    const endedAtExact = Date.now()
    const stamp = new Date(endedAtExact)
    stamp.setSeconds(0, 0)
    try {
      const count = await stopEntriesAtomically(running, stamp.toISOString(), endedAtExact)
      localWriteCompleted()
      setError('')
      setNotice(`${count} running ${count === 1 ? 'entry' : 'entries'} stopped`)
      window.setTimeout(() => setNotice(''), 2500)
      await showResumeStrip()
    } catch (cause) {
      setError(`Could not stop all entries: ${String(cause)}`)
    }
  }

  async function stopAtEndOfStartDay(entry: Entry) {
    const endAt = new Date(dayRange(entry.date)[1] - 60_000)
    const iso = endAt.toISOString()
    const entryWithoutExactTimes = { ...entry }
    delete entryWithoutExactTimes.startedAtExact
    delete entryWithoutExactTimes.endedAtExact
    if (await persist({
      ...entryWithoutExactTimes,
      endAt: iso,
      updatedAt: new Date().toISOString(),
    }, `${entry.type} stopped at 23:59 on ${entry.date}`)
    ) await showResumeStrip()
  }

  async function handleSaveEntry(data: Omit<Entry, 'id' | 'kind' | 'createdAt' | 'updatedAt' | 'deleted'>, previous?: Entry) {
    const stamp = currentMinute().toISOString()
    const previousCreatedAtExact = previous?.createdAtExact
      ?? previous?.startedAtExact
      ?? (previous ? Date.parse(previous.updatedAt) : undefined)
    const entry: Entry = {
      ...data,
      id: previous?.id ?? newId(),
      kind: 'entry',
      taskGroupId: previous?.taskGroupId,
      pausedType: previous?.pausedType,
      createdAtExact: previous
        ? (Number.isFinite(previousCreatedAtExact) ? previousCreatedAtExact : Date.now())
        : Date.now(),
      createdAt: previous?.createdAt ?? stamp,
      updatedAt: stamp,
      deleted: false,
    }
    await persist(entry, previous ? 'Entry updated' : 'Past entry added')
    setEditor(null)
  }

  async function handleDeleteRecord(record: LogRecord) {
    try {
      await softDeleteRecord(record)
      localWriteCompleted()
      setEditor(null)
      setReasonRecord(null)
      setError('')
    } catch (cause) {
      setError(`Could not delete the ${record.kind}: ${String(cause)}`)
    }
  }

  async function handleSaveEvent(event: LogEvent, occurredAt: string, forWhat: string): Promise<void> {
    if (Date.parse(occurredAt) > now) {
      setError('Event time cannot be later than the current minute.')
      return
    }
    if (forWhat.trim().length > 200) {
      setError('Reason must be 200 characters or fewer.')
      return
    }
    const latest = loadedRecords.find((item) => item.id === event.id)
    if (await persist({ ...(latest?.kind === 'event' ? latest : event), occurredAt, forWhat: forWhat.trim() }, 'Event updated')) {
      setReasonRecord(null)
    }
  }

  async function handleSaveReason(record: LogRecord, value: string): Promise<void> {
    if (value.trim().length > 200) {
      setError('For what must be 200 characters or fewer.')
      return
    }
    const latest = loadedRecords.find((item) => item.id === record.id) ?? record
    const updated = { ...latest, forWhat: value.trim() } as LogRecord
    if (await persist(updated, 'Reason saved')) {
      setReasonRecord(null)
      if (quickReasonTarget?.id === record.id) setQuickReasonTarget(null)
    }
  }

  async function applyQuickReason(record: LogEvent, phrase: string): Promise<void> {
    const forWhat = appendReason(record.forWhat ?? '', phrase)
    if (forWhat === (record.forWhat ?? '')) {
      setQuickReasonTarget(null)
      return
    }
    if (await persist({ ...record, forWhat }, 'Reason saved')) setQuickReasonTarget(null)
  }

  async function copyForExcel() {
    const rows = [
      ['Date', 'Start', 'End', 'Type', 'With who', 'For what', 'Paused task', 'Minutes', 'Seconds', 'Overlaps'],
      ...timeOrderedRecords.map((record) => record.kind === 'entry'
        ? [
            record.date,
            timeInIndia(record.startAt),
            record.endAt ? timeInIndia(record.endAt) : 'Running',
            entryTypeLabel(record.type),
            record.withWho ?? '',
            record.forWhat,
            record.type === 'Paused' ? pausedTaskLabel(record) : '',
            String(Math.floor(entryDuration(record, now) / 60_000)),
            record.startedAtExact !== undefined && record.endedAtExact !== undefined
              ? String((record.endedAtExact - record.startedAtExact) / 1000)
              : '',
            String(overlaps.overlapCountByEntryId.get(record.id) ?? 0),
          ]
        : [selectedDate, timeInIndia(record.occurredAt), '', record.type, '', record.forWhat ?? '', '', '', '', '']),
    ]
    try {
      await navigator.clipboard.writeText(rows.map((row) => row.map((field) => field.replace(/[\t\r\n]/g, ' ')).join('\t')).join('\n'))
      setNotice('Copied for Excel')
      window.setTimeout(() => setNotice(''), 2500)
    } catch (cause) {
      setError(`Could not copy to clipboard: ${String(cause)}`)
    }
  }

  async function copyReport() {
    const typeLines = SELECTABLE_ENTRY_TYPES
      .map((type) => `${entryTypeLabel(type)}: ${minutesLabel(totals.byType[type])}`)
    const lines = [
      `Work log — ${formatDay(selectedDate)}`,
      `Clock in: ${clockIn ? timeInIndia(clockIn.occurredAt) : '—'}`,
      `Clock out: ${clockOut ? timeInIndia(clockOut.occurredAt) : '—'}`,
      `Total time: ${minutesLabel(totals.totalMinutes)}`,
      `Break time: ${minutesLabel(totals.breakMinutes)}`,
      `Restarts: ${restartCount}`,
      `Connection drops: ${dropCount}`,
      ...(overlapSummary ? [overlapSummary] : []),
      '',
      'Per-type totals',
      ...typeLines,
      '',
      'Timeline',
      ...reportItems.map(({ record, start, end, duration }) => {
        if (record.kind === 'event') {
          const reason = record.forWhat?.trim()
          return `${timeInIndia(new Date(start))}  ${record.type}${reason ? `  ${reason}` : ''}`
        }
        const rangeEnd = end === undefined
          ? ''
          : `–${timeInIndia(new Date(Math.min(end, dayEnd - 60_000)))}`
        const details = record.type === 'Paused'
          ? ''
          : [record.withWho, record.forWhat].filter(Boolean).join(' — ')
        const label = record.type === 'Paused'
          ? `Paused: ${pausedTaskLabel(record)}`
          : entryTypeLabel(record.type)
        return `${timeInIndia(new Date(start))}${rangeEnd}  ${duration}  ${label}${details ? `  ${details}` : ''}`
      }),
    ]
    try {
      await navigator.clipboard.writeText(lines.join('\n'))
      setNotice('Report copied')
      window.setTimeout(() => setNotice(''), 2500)
    } catch (cause) {
      setError(`Could not copy report: ${String(cause)}`)
    }
  }

  async function downloadBackup() {
    try {
      const contents = await makeBackup()
      const url = URL.createObjectURL(new Blob([contents], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = url
      link.download = `work-log-${dateInIndia(new Date())}.json`
      link.click()
      URL.revokeObjectURL(url)
      setNotice('Backup downloaded')
      window.setTimeout(() => setNotice(''), 2500)
    } catch (cause) {
      setError(`Could not create backup: ${String(cause)}`)
    }
  }

  async function handleRestore(file?: File) {
    if (!file) return
    try {
      const added = await restoreBackup(await file.text())
      setLocalNames(getLocalNames())
      setSavedPhrases(getSavedPhrases())
      localWriteCompleted()
      setError('')
      setNotice(`Restore complete: ${added} new ${added === 1 ? 'record' : 'records'} added`)
      window.setTimeout(() => setNotice(''), 3500)
    } catch (cause) {
      setError(`Could not restore backup: ${String(cause)}`)
    }
  }

  function moveDay(amount: number) {
    const nextDate = format(addDays(parseISO(selectedDate), amount), 'yyyy-MM-dd')
    if (nextDate > todayDate) return
    setSelectedDate(nextDate)
    setEditor(null)
    setActionPanel(null)
    setOverlapEntryId(null)
  }

  function openReasonSheet(
    record: LogRecord,
    initialSection: 'time' | 'forWhat' | 'reason' = record.kind === 'event' ? 'reason' : 'forWhat',
  ) {
    setReasonStartSection(initialSection)
    setReasonRecord(record)
  }

  function startSelectedEntry(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void startEntry(startType, {
      withWho: NAME_ENTRY_TYPE_SET.has(startType) ? startNames.join(', ') || null : null,
      forWhat: startForWhat.trim(),
    })
    setStartNames(startType === 'Status call' ? [ALL_NAME] : [])
    setStartForWhat('')
    setActionPanel(null)
  }

  return (
    <main className="app-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">PERSONAL · OFFLINE</p>
          <h1>Work log</h1>
        </div>
      </header>

      {isFuture ? (
        <section className="future-empty" aria-label="Future date unavailable">
          <h2>{formatDay(selectedDate)}</h2>
          <p>Future days are not available.</p>
        </section>
      ) : (
        <>
          <section className="day-picker" aria-label="Choose a day">
            <button className="icon-button" onClick={() => moveDay(-1)} aria-label="Previous day">‹</button>
            <label>
              <span className="day-label">{formatDay(selectedDate)}</span>
              <input
                type="date"
                value={selectedDate}
                max={todayDate}
                onChange={(event) => {
                  if (/^\d{4}-\d{2}-\d{2}$/.test(event.target.value) && event.target.value <= todayDate) {
                    setSelectedDate(event.target.value)
                    setEditor(null)
                    setActionPanel(null)
                  }
                }}
              />
            </label>
            <button className="icon-button" onClick={() => moveDay(1)} aria-label="Next day" disabled={isToday}>›</button>
          </section>

          {isPast ? (
            <section className="report-view" aria-label="Daily report">
              <div className="report-heading">
                <div><p className="eyebrow">READ-ONLY REPORT</p><h2>{formatDay(selectedDate)}</h2></div>
                {records !== null && <div className="report-actions">
                  <button className="secondary-button" onClick={() => void copyReport()}>Copy report</button>
                  <button className="secondary-button" onClick={() => void copyForExcel()}>Copy for Excel</button>
                </div>}
              </div>
              {records === null ? (
                <div className="loading-state" role="status">{loadFailed ? 'Saved entries could not be loaded.' : 'Loading saved entries…'}</div>
              ) : (
                <>
              <section className="report-summary" aria-label="Daily summary">
                <div><span>Clock in</span><strong>{clockIn ? timeInIndia(clockIn.occurredAt) : '—'}</strong></div>
                <div><span>Clock out</span><strong>{clockOut ? timeInIndia(clockOut.occurredAt) : '—'}</strong></div>
                <div><span>Total time</span><strong>{minutesLabel(totals.totalMinutes)}</strong></div>
                <div><span>Break time</span><strong>{minutesLabel(totals.breakMinutes)}</strong></div>
                <div><span>Restarts</span><strong>{restartCount}</strong></div>
                <div><span>Connection drops</span><strong>{dropCount}</strong></div>
              </section>
              {overlapSummary && <p className="overlap-summary-line">{overlapSummary}</p>}
              <section className="type-totals" aria-label="Per-type totals">
                <h3>Per-type totals</h3>
                <div className="type-total-grid">
                  {SELECTABLE_ENTRY_TYPES.map((type) => (
                    <div key={type}><span className={`record-type-tag ${entryMarkClass(type)}`}>{entryTypeLabel(type)}</span><strong>{minutesLabel(totals.byType[type])}</strong></div>
                  ))}
                </div>
              </section>
              <section className="report-timeline" aria-label="Chronological timeline">
                <h3>Timeline</h3>
                {reportItems.length ? (
                  <div className="record-list">
                    {reportItems.map(({ record, start, end, duration }) => record.kind === 'event' ? (
                      <article key={record.id} className="timeline-row event-record">
                        <time>{timeInIndia(new Date(start))}</time>
                        <div className="event-info"><strong>{record.type}</strong>{record.forWhat && <small>{record.forWhat}</small>}</div>
                      </article>
                    ) : (
                      <article key={record.id} className="timeline-row">
                        <span className={`record-mark ${entryMarkClass(record.type)}`} />
                        <div className="timeline-entry">
                          <span className="timeline-time">{timeInIndia(new Date(start))}–{end === undefined ? '' : timeInIndia(new Date(Math.min(end, dayEnd - 60_000)))}</span>
                          <strong className={`record-type-tag ${entryMarkClass(record.type)}`}>
                            {record.type === 'Paused' ? `Paused · ${duration}` : `${entryTypeLabel(record.type)} · ${duration}`}
                          </strong>
                          {record.type === 'Paused'
                            ? <small>Paused: {pausedTaskLabel(record)}</small>
                            : (record.withWho || record.forWhat) && <small>{[record.withWho, record.forWhat].filter(Boolean).join(' · ')}</small>}
                        </div>
                        {(overlaps.overlapCountByEntryId.get(record.id) ?? 0) > 0 && (
                          <button
                            className="overlap-chip"
                            onClick={() => setOverlapEntryId(record.id)}
                          >Overlaps {overlaps.overlapCountByEntryId.get(record.id)}</button>
                        )}
                      </article>
                    ))}
                  </div>
                ) : (
                  <div className="empty-state"><strong>No entries for this day</strong></div>
                )}
              </section>
                </>
              )}
            </section>
          ) : (
            <>
              {leftRunningEntries.length > 0 && (
                <section className="left-running-section" aria-label="Entries left running from earlier days">
                  <h2>Left running from earlier days</h2>
                  <div className="record-list">
                    {leftRunningEntries.map((entry) => (
                      <article key={entry.id} className="left-running-record">
                        <div>
                          <strong className={`record-type-tag ${entryMarkClass(entry.type)}`}>{entryTypeLabel(entry.type)}</strong>
                          <span>Left running from {entry.date}</span>
                          {entry.type === 'Paused'
                            ? <small>Paused: {pausedTaskLabel(entry)}</small>
                            : entry.forWhat && <small>{entry.forWhat}</small>}
                        </div>
                        {entry.type !== 'Paused' && <button className="reason-button" onClick={() => openReasonSheet(entry)}>Reason</button>}
                        <button className="secondary-button" onClick={() => stopAtEndOfStartDay(entry)}>
                          Stop at 23:59 on {entry.date}
                        </button>
                        <button className="primary-button" onClick={() => setEditor({ entry, endOnly: true })}>Set end time</button>
                      </article>
                    ))}
                  </div>
                </section>
              )}

              {runningEntries.length > 0 && (
                <section className="running-section" aria-label="Running entries">
                  <div className="running-heading">
                    <h2>{runningEntries.length > 1 ? `${runningEntries.length} running` : 'Running · 1'}</h2>
                    <button className="stop-all" onClick={stopAll}>Stop all</button>
                  </div>
                  <div className="record-list">
                    {runningEntries.map((entry) => entry.type === 'Paused' ? (
                      <PausedRunningCard
                        key={entry.id}
                        entry={entry}
                        now={now}
                        onEdit={() => setEditor({ entry })}
                        onResume={() => void resumeTask(entry)}
                        onStop={() => void stopEntry(entry)}
                      />
                    ) : (
                      <EntryListRow
                        key={entry.id}
                        entry={entry}
                        now={now}
                        combinedActiveMinutes={entry.taskGroupId ? activeMinutesByTaskGroup.get(entry.taskGroupId) : undefined}
                        overlapCount={overlaps.overlapCountByEntryId.get(entry.id) ?? 0}
                        onEdit={() => setEditor({ entry })}
                        onStop={() => void stopEntry(entry)}
                        onPause={isPausableType(entry.type) ? () => void pauseTask(entry) : undefined}
                        onReason={() => openReasonSheet(entry)}
                        onOverlaps={() => setOverlapEntryId(entry.id)}
                      />
                    ))}
                  </div>
                </section>
              )}

              <section className="totals-card">
                <div className="total-line">
                  <span>Total logged</span>
                  <strong>{minutesLabel(totals.totalMinutes)}</strong>
                  <small>Overlapping time counted once</small>
                </div>
                <div className="report-summary compact-summary">
                  <div><span>Break time</span><strong>{minutesLabel(totals.breakMinutes)}</strong></div>
                  <div><span>Clock in</span><strong>{clockIn ? timeInIndia(clockIn.occurredAt) : '—'}</strong></div>
                  <div><span>Clock out</span><strong>{clockOut ? timeInIndia(clockOut.occurredAt) : '—'}</strong></div>
                  <div><span>Restarts</span><strong>{restartCount}</strong></div>
                  <div><span>Connection drops</span><strong>{dropCount}</strong></div>
                </div>
                <div className="type-total-grid compact-type-totals">
                  {SELECTABLE_ENTRY_TYPES.map((type) => (
                    <div key={type}><span className={`record-type-tag ${entryMarkClass(type)}`}>{entryTypeLabel(type)}</span><strong>{minutesLabel(totals.byType[type])}</strong></div>
                  ))}
                </div>
                {overlapSummary && <p className="overlap-summary-line">{overlapSummary}</p>}
              </section>

              <section className="log-section">
                <div className="section-heading">
                  <div><p className="eyebrow">{dayRecords.length} RECORD{dayRecords.length === 1 ? '' : 'S'}</p><h2>Daily log</h2></div>
                  <button className="text-button" onClick={() => setEditor({})}>＋ Add past entry</button>
                </div>
                {records === null ? (
                  <div className="loading-state" role="status">{loadFailed ? 'Saved entries could not be loaded.' : 'Loading saved entries…'}</div>
                ) : dailyListRecords.length === 0 && dayRecords.length === 0 ? (
                  <div className="empty-state"><span>◷</span><strong>No entries yet</strong><p>Start tracking or add something you forgot.</p></div>
                ) : dailyListRecords.length === 0 ? (
                  <p className="list-note">Running entries are shown above.</p>
                ) : (
                  <div className="record-list">
                    {dailyListRecords.map((record) => record.kind === 'entry' ? (
                      <EntryListRow
                        key={record.id}
                        entry={record}
                        now={now}
                        editable={record.date === todayDate}
                        overlapCount={overlaps.overlapCountByEntryId.get(record.id) ?? 0}
                        onEdit={() => setEditor({ entry: record })}
                        onReason={() => openReasonSheet(record)}
                        onOverlaps={() => setOverlapEntryId(record.id)}
                      />
                    ) : (
                      <article key={record.id} className="record event-record">
                        <button
                          className="event-content"
                          aria-label={`Edit ${record.type}`}
                          onClick={() => openReasonSheet(record, 'time')}
                        >
                          <span className="event-mark">•</span>
                          <span className="event-info"><strong>{record.type}</strong>{record.forWhat && <small>{record.forWhat}</small>}</span>
                          <time>{timeInIndia(record.occurredAt)}</time>
                        </button>
                        <button className="reason-button" onClick={() => openReasonSheet(record)}>Reason</button>
                      </article>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}
        </>
      )}

      {isToday && <section className="tools-section">
        <button className="secondary-button copy-excel-button" onClick={() => void copyForExcel()}>Copy for Excel</button>
        <p className="storage-status"><span className="status-dot" />{storageStatus}</p>
        <button className="secondary-button settings-toggle" onClick={() => {
          setSettingsPage('menu')
          setSettingsOpen(true)
        }}>
          Settings
        </button>
        {settingsOpen && (
          <SyncSettings
            page={settingsPage}
            onPageChange={setSettingsPage}
            onClose={() => setSettingsOpen(false)}
            names={localNames}
            importableNames={importableNames}
            onAddName={addLocalName}
            onAddNames={addNamesToDevice}
            onRemoveName={removeNameFromDevice}
            savedPhrases={savedPhrases}
            onAddPhrase={addPhrase}
            onRemovePhrase={removePhrase}
            syncSnapshot={syncSnapshot}
            now={now}
            onSyncNow={syncNow}
            onDownloadBackup={downloadBackup}
            onRestoreBackup={handleRestore}
          />
        )}
      </section>}

      <footer>Saved on this device · Timezone: Asia/Kolkata</footer>

      {(error || notice) && !isFuture && (
        <div className={`toast ${error ? 'toast-error' : ''}`} role={error ? 'alert' : 'status'}>
          <span>{error || notice}</span><button onClick={() => { setError(''); setNotice('') }} aria-label="Dismiss message">×</button>
        </div>
      )}

      {taskStrip && isToday && (
        <section className="task-strip" aria-label={taskStrip.kind === 'interrupt' ? 'Start an interrupting task' : 'Resume a paused task'}>
          <div className="task-strip-heading">
            <strong>{taskStrip.kind === 'interrupt'
              ? `Start what interrupted ${entryTypeLabel(taskStrip.taskType)}?`
              : 'Resume a paused task?'}</strong>
            <button type="button" onClick={dismissTaskStrip} aria-label="Dismiss task actions">×</button>
          </div>
          {taskStrip.kind === 'interrupt' ? (
            <div className="task-strip-options compact-chip-row">
              {TASK_TYPES.map((type) => (
                <button key={type} type="button" className="task-strip-chip" onClick={() => void startInterruptingTask(type)}>
                  {entryTypeLabel(type)}
                </button>
              ))}
              <button type="button" className="task-strip-chip" onClick={() => {
                dismissTaskStrip()
                setActionPanel('start')
              }}>Other</button>
            </div>
          ) : (
            <div className="task-strip-options compact-chip-row">
              {taskStrip.pausedEntries.map((entry) => (
                <button key={entry.id} type="button" className="task-strip-chip" onClick={() => void resumeTask(entry)}>
                  {pausedTaskLabel(entry)}
                </button>
              ))}
            </div>
          )}
        </section>
      )}

      {undoableStatusCall && isToday && (
        <div className={`status-undo-strip ${taskStrip ? 'has-task-strip' : ''}`} role="status" aria-live="polite">
          <span>Status call started</span>
          <button onClick={() => void undoStatusCall()}>Undo</button>
        </div>
      )}

      {editor !== null && isToday && (
        <RecordBottomSheet
          mode="entry"
          entry={editor.entry}
          endOnly={editor.endOnly}
          initialSection={editor.entry || editor.endOnly ? (editor.endOnly ? 'time' : null) : 'time'}
          selectedDate={selectedDate}
          today={todayDate}
          now={now}
          nameOptions={nameOptions}
          onAddName={addLocalName}
          records={loadedRecords}
          phrases={savedPhrases}
          hiddenReasons={hiddenReasons}
          onHideRecent={hideRecent}
          onClose={() => setEditor(null)}
          onSave={handleSaveEntry}
          onDelete={handleDeleteRecord}
        />
      )}

      {reasonRecord && isToday && (
        <RecordBottomSheet
          mode="reason"
          record={reasonRecord}
          initialSection={reasonStartSection}
          selectedDate={selectedDate}
          today={todayDate}
          records={loadedRecords}
          now={now}
          nameOptions={nameOptions}
          onAddName={addLocalName}
          phrases={savedPhrases}
          hiddenReasons={hiddenReasons}
          onHideRecent={hideRecent}
          onClose={() => setReasonRecord(null)}
          onSave={handleSaveEntry}
          onSaveReason={(value) => handleSaveReason(reasonRecord, value)}
          onSaveEvent={(occurredAt, value) => reasonRecord.kind === 'event'
            ? handleSaveEvent(reasonRecord, occurredAt, value)
            : Promise.resolve()}
          onDelete={handleDeleteRecord}
        />
      )}

      {quickReasonTarget && isToday && (
        <QuickReasonStrip
          record={quickReasonTarget}
          records={loadedRecords}
          now={now}
          phrases={savedPhrases}
          hidden={hiddenReasons}
          onHideRecent={hideRecent}
          onSelect={(phrase) => void applyQuickReason(quickReasonTarget, phrase)}
          onClose={() => setQuickReasonTarget(null)}
        />
      )}

      {overlapOwner && !isFuture && (
        <OverlapSheet
          entry={overlapOwner}
          overlappingEntries={overlappingEntriesForSheet}
          dayStart={dayStart}
          dayEnd={dayEnd}
          now={now}
          onClose={() => setOverlapEntryId(null)}
        />
      )}

      {actionPanel && isToday && (
        <section className={`compact-action-panel ${actionPanel === 'start' ? 'start-action-panel' : 'events-panel'}`} aria-label={actionPanel === 'start' ? 'Start an entry' : 'Log an event'}>
          {actionPanel === 'start' ? (
            <>
              <div className="start-panel-header">
                <div className="panel-heading">
                  <strong>Start an entry</strong>
                  <button className="icon-button panel-close" onClick={() => setActionPanel(null)} aria-label="Close action panel">×</button>
                </div>
                <div className="type-chips compact-chip-row" aria-label="Entry type">
                  {SELECTABLE_ENTRY_TYPES.map((type) => (
                    <button
                      key={type}
                      type="button"
                      className={`type-chip ${entryMarkClass(type)} ${startType === type ? 'is-selected' : ''}`}
                      aria-pressed={startType === type}
                      onClick={() => {
                        if (type === 'Status call') {
                          setActionPanel(null)
                          void startStatusCall()
                        } else if (type === 'Break' || type === 'Washroom' || type === 'Lunch') {
                          setActionPanel(null)
                          void startEntry(type)
                        } else {
                          setStartType(type)
                          setStartNames([])
                        }
                      }}
                    >{entryTypeLabel(type)}</button>
                  ))}
                </div>
              </div>
              <form className="start-panel-form" onSubmit={startSelectedEntry}>
                <div className="panel-scroll-content">
                  {NAME_ENTRY_TYPE_SET.has(startType) && (
                    <NameSelector compact selected={startNames} options={nameOptions} onChange={setStartNames} onAddName={addLocalName} />
                  )}
                  <button type="button" className="manage-names-link" onClick={() => {
                    setActionPanel(null)
                    setSettingsPage('names')
                    setSettingsOpen(true)
                  }}>Manage names</button>
                  <QuickFillField
                    compact
                    type={startType}
                    label="For what"
                    value={startForWhat}
                    onChange={setStartForWhat}
                    records={loadedRecords}
                    now={now}
                    phrases={savedPhrases}
                    hidden={hiddenReasons}
                    onHideRecent={hideRecent}
                  />
                </div>
                <div className="panel-fixed-footer">
                  <button type="submit" className="primary-button panel-start">Start now</button>
                </div>
              </form>
            </>
          ) : (
            <div className="events-panel-content">
              <div className="panel-heading">
                <strong>Log an event</strong>
                <button className="icon-button panel-close" onClick={() => setActionPanel(null)} aria-label="Close action panel">×</button>
              </div>
              <div className="event-grid">
                {EVENT_TYPES.map((type) => (
                  <button key={type} className="event-button" onClick={() => void addEvent(type)}>{type}</button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {isToday && <nav className="bottom-action-bar" aria-label="Quick actions">
        <button className="bar-action" aria-expanded={actionPanel === 'start'} onClick={() => setActionPanel((panel) => panel === 'start' ? null : 'start')}>Start</button>
        <button className="bar-action quick-break" onClick={() => { void startEntry('Break'); setActionPanel(null) }}>Break</button>
        <button className="bar-action quick-washroom" onClick={() => { void startEntry('Washroom'); setActionPanel(null) }}>Washroom</button>
        <button className="bar-action quick-lunch" onClick={() => { void startEntry('Lunch'); setActionPanel(null) }}>Lunch</button>
        <button className="bar-action quick-status" onClick={() => { setActionPanel(null); void startStatusCall() }}>Status call</button>
        <button className="bar-action" aria-expanded={actionPanel === 'events'} onClick={() => setActionPanel((panel) => panel === 'events' ? null : 'events')}>Events</button>
      </nav>}
    </main>
  )
}

function EntryListRow({ entry, now, combinedActiveMinutes, onEdit, onStop, onPause, onReason, overlapCount = 0, onOverlaps, editable = true }: {
  entry: Entry
  now: number
  combinedActiveMinutes?: number
  onEdit?: () => void
  onStop?: () => void
  onPause?: () => void
  onReason?: () => void
  overlapCount?: number
  onOverlaps?: () => void
  editable?: boolean
}) {
  const details = [
    entry.withWho,
    entry.forWhat,
    combinedActiveMinutes === undefined ? '' : `Today active ${minutesLabel(combinedActiveMinutes)}`,
  ].filter(Boolean)
  const content = (
    <>
      <span className={`record-mark ${entryMarkClass(entry.type)}`} />
      <span className="record-info">
        <strong className={`record-type-tag ${entryMarkClass(entry.type)}`}>
          {entry.type === 'Paused' ? 'Paused' : entryTypeLabel(entry.type)}
        </strong>
        <span>{timeInIndia(entry.startAt)} – {entry.endAt ? timeInIndia(entry.endAt) : 'Running now'}</span>
        {entry.type === 'Paused'
          ? <small>Paused: {pausedTaskLabel(entry)}</small>
          : details.length > 0 && <small>{details.join(' · ')}</small>}
      </span>
      <span className="record-duration">{formatDurationForDisplay(entry, now)}</span>
    </>
  )
  return (
    <article className={`record entry-record ${entry.endAt ? '' : 'is-running'}`}>
      {editable
        ? <button className="record-content" onClick={onEdit}>{content}</button>
        : <div className="record-content">{content}</div>}
      {overlapCount > 0 && <button className="overlap-chip" onClick={onOverlaps}>Overlaps {overlapCount}</button>}
      {onReason && <button className="reason-button" onClick={onReason}>Reason</button>}
      {(onPause || onStop) && (
        <div className="entry-running-actions">
          {onPause && <button className="pause-button" onClick={onPause}>Pause</button>}
          {onStop && <button className="stop-button" onClick={onStop}>Stop</button>}
        </div>
      )}
    </article>
  )
}

function PausedRunningCard({ entry, now, onEdit, onResume, onStop }: {
  entry: Entry
  now: number
  onEdit: () => void
  onResume: () => void
  onStop: () => void
}) {
  return (
    <article className="record paused-running-record">
      <button className="record-content" onClick={onEdit}>
        <span className="record-mark mark-paused" />
        <span className="record-info">
          <strong className="record-type-tag mark-paused">Paused</strong>
          <span>Paused since {timeInIndia(entry.startAt)} · {formatDurationForDisplay(entry, now)}</span>
          <small>{pausedTaskLabel(entry)}</small>
        </span>
      </button>
      <div className="entry-running-actions">
        <button className="resume-button" onClick={onResume}>Resume</button>
        <button className="stop-button" onClick={onStop}>Stop</button>
      </div>
    </article>
  )
}

function OverlapSheet({ entry, overlappingEntries, dayStart, dayEnd, now, onClose }: {
  entry: Entry
  overlappingEntries: Entry[]
  dayStart: number
  dayEnd: number
  now: number
  onClose: () => void
}) {
  const entries = [entry, ...overlappingEntries]
    .sort((left, right) => Date.parse(left.startAt) - Date.parse(right.startAt))
  return (
    <section className="overlap-sheet" role="dialog" aria-modal="false" aria-label="Overlapping entries">
      <div className="quick-reason-heading">
        <strong>Overlapping entries</strong>
        <button type="button" onClick={onClose}>Close</button>
      </div>
      <div className="overlap-entry-list">
        {entries.map((item) => {
          const start = Math.max(dayStart, clockMinute(Date.parse(item.startAt)))
          const end = Math.min(dayEnd, clockMinute(item.endAt ? Date.parse(item.endAt) : now))
          const rangeEnd = end <= start
            ? timeInIndia(new Date(start))
            : timeInIndia(new Date(Math.min(end, dayEnd - 60_000)))
          const details = [item.withWho, item.forWhat].filter(Boolean).join(' · ')
          return (
            <article key={item.id} className="overlap-entry">
              <strong className={`record-type-tag ${entryMarkClass(item.type)}`}>{entryTypeLabel(item.type)}</strong>
              <time>{timeInIndia(new Date(start))}–{rangeEnd}</time>
              {details && <small>{details}</small>}
            </article>
          )
        })}
      </div>
    </section>
  )
}

function NameSelector({ selected, options, onChange, onAddName, disabled = false, compact = false, sheet = false }: {
  selected: string[]
  options: string[]
  onChange: (names: string[]) => void
  onAddName: (name: string) => string
  disabled?: boolean
  compact?: boolean
  sheet?: boolean
}) {
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const [showAll, setShowAll] = useState(false)
  const known = new Set(options.map((name) => name.toLocaleLowerCase()))
  const chips = [
    ...options.filter((name) => name.toLocaleLowerCase() === ALL_NAME.toLocaleLowerCase()),
    ...selected.filter((name) => !known.has(name.toLocaleLowerCase()) && name.toLocaleLowerCase() !== ALL_NAME.toLocaleLowerCase()),
    ...options.filter((name) => name.toLocaleLowerCase() !== ALL_NAME.toLocaleLowerCase()),
  ]
  const visibleChips = compact ? chips.slice(0, 6) : chips

  function toggle(name: string) {
    const exists = selected.some((item) => item.toLocaleLowerCase() === name.toLocaleLowerCase())
    onChange(exists
      ? selected.filter((item) => item.toLocaleLowerCase() !== name.toLocaleLowerCase())
      : [...selected, name])
  }

  function addName() {
    try {
      const name = onAddName(draft)
      onChange([...selected, name])
      setDraft('')
      setError('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not add that name.')
    }
  }

  return (
    <div className={`name-selector ${sheet ? 'sheet-inline-name-selector' : ''}`}>
      <span className="name-selector-label">With</span>
      <div className={`name-chips ${compact ? 'compact-chip-row' : ''}`} aria-label="Select names">
        {visibleChips.map((name) => {
          const pressed = selected.some((item) => item.toLocaleLowerCase() === name.toLocaleLowerCase())
          return (
            <button
              key={name.toLocaleLowerCase()}
              type="button"
              className={`name-chip ${pressed ? 'is-selected' : ''}`}
              aria-pressed={pressed}
              disabled={disabled}
              onClick={() => toggle(name)}
            >{name}</button>
          )
        })}
        <button type="button" className="name-chip add-name-button" disabled={disabled} onClick={() => {
          setAdding(true)
          setError('')
        }}>+ Add name</button>
        {compact && chips.length > visibleChips.length && (
          <button type="button" className="name-chip more-chip" onClick={() => setShowAll(true)}>More</button>
        )}
      </div>
      {adding && (
        <div className="add-name-form">
          <input
            aria-label="New name"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                event.stopPropagation()
                addName()
              }
            }}
          />
          <button type="button" className="secondary-button" onClick={addName}>Add</button>
          <button type="button" className="secondary-button" onClick={() => { setAdding(false); setError('') }}>Close</button>
          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
      )}
      {showAll && (
        <div className={`picker-backdrop ${sheet ? 'sheet-picker-backdrop' : ''}`} role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setShowAll(false)
        }}>
          <section className="picker-sheet" role="dialog" aria-modal="false" aria-label="All names">
            <div className="quick-reason-heading">
              <strong>All names</strong>
              <button type="button" onClick={() => setShowAll(false)}>Close</button>
            </div>
            <div className="picker-chip-list">
              {chips.map((name) => {
                const pressed = selected.some((item) => item.toLocaleLowerCase() === name.toLocaleLowerCase())
                return (
                  <button
                    key={name.toLocaleLowerCase()}
                    type="button"
                    className={`name-chip ${pressed ? 'is-selected' : ''}`}
                    aria-pressed={pressed}
                    disabled={disabled}
                    onClick={() => toggle(name)}
                  >{name}</button>
                )
              })}
            </div>
          </section>
        </div>
      )}
    </div>
  )
}

function syncStatusLabel(snapshot: SyncSnapshot, now: number): string {
  switch (snapshot.state) {
    case 'not-configured': return 'Sync not set up'
    case 'synced': {
      if (snapshot.lastSyncedAt === undefined) return 'Synced'
      const minutesAgo = Math.max(0, Math.floor((now - snapshot.lastSyncedAt) / 60_000))
      return minutesAgo === 0 ? 'Synced just now' : `Synced ${minutesAgo} min ago`
    }
    case 'pending': return `Pending (${snapshot.pendingCount})`
    case 'offline': return 'Offline'
    case 'error': return 'Sync error'
  }
}

function SyncSettings({
  page,
  onPageChange,
  onClose,
  names,
  importableNames,
  onAddName,
  onAddNames,
  onRemoveName,
  savedPhrases,
  onAddPhrase,
  onRemovePhrase,
  syncSnapshot,
  now,
  onSyncNow,
  onDownloadBackup,
  onRestoreBackup,
}: {
  page: SettingsPage
  onPageChange: (page: SettingsPage) => void
  onClose: () => void
  names: string[]
  importableNames: string[]
  onAddName: (name: string) => string
  onAddNames: (names: string[]) => string[]
  onRemoveName: (name: string) => void
  savedPhrases: SavedPhrases
  onAddPhrase: (type: ReasonType, phrase: string) => string
  onRemovePhrase: (type: ReasonType, phrase: string) => void
  syncSnapshot: SyncSnapshot
  now: number
  onSyncNow: () => Promise<void>
  onDownloadBackup: () => Promise<void>
  onRestoreBackup: (file?: File) => Promise<void>
}) {
  const [token, setToken] = useState('')
  const [tokenSaved, setTokenSaved] = useState(false)
  const [editingToken, setEditingToken] = useState(false)
  const [connectionResult, setConnectionResult] = useState('')
  const connectionResultTimer = useRef<number | undefined>(undefined)
  const [syncing, setSyncing] = useState(false)
  const [settingsMessage, setSettingsMessage] = useState('')
  const [nameDraft, setNameDraft] = useState('')
  const [nameError, setNameError] = useState('')
  const [showImport, setShowImport] = useState(false)
  const [selectedImports, setSelectedImports] = useState<string[]>([])
  const [phraseType, setPhraseType] = useState<ReasonType>('Work')
  const [phraseDraft, setPhraseDraft] = useState('')
  const [phraseError, setPhraseError] = useState('')

  useEffect(() => () => {
    if (connectionResultTimer.current !== undefined) {
      window.clearTimeout(connectionResultTimer.current)
    }
  }, [])

  function clearConnectionResultTimer() {
    if (connectionResultTimer.current !== undefined) {
      window.clearTimeout(connectionResultTimer.current)
      connectionResultTimer.current = undefined
    }
  }

  useEffect(() => {
    try {
      setTokenSaved(Boolean(getSyncToken()))
    } catch (cause) {
      setConnectionResult(`Sync error: ${String(cause)}`)
    }
  }, [])

  async function saveToken() {
    const value = token.trim()
    clearConnectionResultTimer()
    try {
      saveSyncToken(value)
    } catch (cause) {
      setConnectionResult(`Sync error: ${cause instanceof Error ? cause.message : String(cause)}`)
      return
    }
    setToken('')
    setEditingToken(false)
    setTokenSaved(Boolean(value))
    if (!value) {
      setConnectionResult('Sync token removed')
      return
    }
    setConnectionResult('Testing connection…')
    try {
      await testSyncConnection(value)
      setConnectionResult('Connection successful')
      connectionResultTimer.current = window.setTimeout(() => {
        connectionResultTimer.current = undefined
        setConnectionResult((current) => current === 'Connection successful' ? '' : current)
      }, 5000)
    } catch (cause) {
      setConnectionResult(`Sync error: ${cause instanceof Error ? cause.message : 'Connection test failed.'}`)
    }
  }

  async function syncNowFromSettings() {
    clearConnectionResultTimer()
    setConnectionResult('')
    setSyncing(true)
    try {
      await onSyncNow()
    } finally {
      setSyncing(false)
    }
  }

  function addName(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    try {
      onAddName(nameDraft)
      setNameDraft('')
      setNameError('')
    } catch (cause) {
      setNameError(cause instanceof Error ? cause.message : 'Could not add that name.')
    }
  }

  function importNames() {
    try {
      const added = onAddNames(selectedImports)
      setSelectedImports([])
      setShowImport(false)
      setNameError('')
      setSettingsMessage(`${added.length} name${added.length === 1 ? '' : 's'} imported.`)
    } catch (cause) {
      setNameError(cause instanceof Error ? cause.message : 'Could not import names.')
    }
  }

  function addPhrase(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    try {
      onAddPhrase(phraseType, phraseDraft)
      setPhraseDraft('')
      setPhraseError('')
    } catch (cause) {
      setPhraseError(cause instanceof Error ? cause.message : 'Could not save that phrase.')
    }
  }

  const pageTitle: Record<Exclude<SettingsPage, 'menu'>, string> = {
    sync: 'Sync',
    names: 'Names',
    phrases: 'Phrases',
    backup: 'Backup and restore',
  }
  const statusText = connectionResult || syncStatusLabel(syncSnapshot, now)

  return (
    <div className="settings-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <section className={`settings-modal settings-screen settings-page-${page}`} role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <div className="modal-heading settings-heading">
          <div className="settings-title-group">
            {page !== 'menu' && <button type="button" className="settings-back" onClick={() => onPageChange('menu')}>‹ Settings</button>}
            <div><p className="eyebrow">{page === 'menu' ? 'YOUR DATA' : 'SETTINGS'}</p><h2 id="settings-title">{page === 'menu' ? 'Settings' : pageTitle[page]}</h2></div>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Close settings">×</button>
        </div>
        <div className={`settings-page-content settings-page-content-${page}`}>
          {page === 'menu' && (
            <nav className="settings-menu" aria-label="Settings pages">
              {([
                ['sync', 'Sync'],
                ['names', 'Names'],
                ['phrases', 'Phrases'],
                ['backup', 'Backup and restore'],
              ] as const).map(([target, label]) => (
                <button key={target} className="settings-menu-row" onClick={() => onPageChange(target)}>
                  <span>{label}</span><span aria-hidden="true">›</span>
                </button>
              ))}
            </nav>
          )}

          {page === 'sync' && (
            <div className="sync-page">
              <p className={`sync-status-line ${statusText.startsWith('Sync error') ? 'is-error' : ''}`} role="status">{statusText}</p>
              <button type="button" className="primary-button" disabled={!tokenSaved || syncing} onClick={() => void syncNowFromSettings()}>
                {syncing ? 'Syncing…' : 'Sync now'}
              </button>
              {syncSnapshot.hasLongPending && <p className="sync-warning" role="alert">Some entries have been unsynced for more than 6 hours.</p>}
              {tokenSaved && !editingToken ? (
                <div className="saved-token-row">
                  <span>Token saved on this device</span>
                  <button type="button" className="secondary-button" onClick={() => {
                    setEditingToken(true)
                    clearConnectionResultTimer()
                    setConnectionResult('')
                  }}>Change token</button>
                </div>
              ) : (
                <div className="token-editor">
                  <label className="field">Sync token
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={token}
                      onChange={(event) => setToken(event.target.value)}
                      placeholder="Stored only on this device"
                    />
                  </label>
                  <div className="settings-actions">
                    <button type="button" className="primary-button" onClick={() => void saveToken()}>Save token</button>
                    {tokenSaved && <button type="button" className="secondary-button" onClick={() => {
                      setEditingToken(false)
                      setToken('')
                      clearConnectionResultTimer()
                      setConnectionResult('')
                    }}>Cancel</button>}
                  </div>
                </div>
              )}
              <p className="sync-message">The token stays on this device and is never displayed after saving.</p>
            </div>
          )}

          {page === 'names' && (
            <section className="settings-names" aria-labelledby="saved-names-title">
              <h3 id="saved-names-title">Names</h3>
              <p className="sync-message">Names are saved on this device.</p>
              <ul className="saved-name-list">
                <li><span>{ALL_NAME} <span className="built-in-name">Built-in</span></span></li>
                {names.map((name) => (
                  <li key={name.toLocaleLowerCase()}>
                    <span>{name}</span>
                    <button type="button" className="remove-name-button" aria-label={`Remove ${name}`} onClick={() => onRemoveName(name)}>×</button>
                  </li>
                ))}
              </ul>
              {!names.length && <p className="sync-message">No saved names yet.</p>}
              <form className="settings-name-form" onSubmit={addName}>
                <input aria-label="Add a name" value={nameDraft} onChange={(event) => setNameDraft(event.target.value)} />
                <button type="submit" className="secondary-button">Add name</button>
              </form>
              {nameError && <p className="form-error" role="alert">{nameError}</p>}
              <button type="button" className="secondary-button import-names-toggle" onClick={() => {
                setShowImport((shown) => !shown)
                setSelectedImports([])
              }}>Import from past entries</button>
              {showImport && (
                <div className="name-import-list">
                  {importableNames.length ? importableNames.map((name) => (
                    <label key={name.toLocaleLowerCase()} className="name-import-option">
                      <input
                        type="checkbox"
                        checked={selectedImports.some((selected) => selected.toLocaleLowerCase() === name.toLocaleLowerCase())}
                        onChange={(event) => setSelectedImports((current) => event.target.checked
                          ? [...current, name]
                          : current.filter((selected) => selected.toLocaleLowerCase() !== name.toLocaleLowerCase()))}
                      />
                      {name}
                    </label>
                  )) : <p className="sync-message">No additional names found in past entries.</p>}
                  <button type="button" className="primary-button" disabled={!selectedImports.length} onClick={importNames}>
                    Add selected ({selectedImports.length})
                  </button>
                </div>
              )}
              {settingsMessage && <p className="sync-message" role="status">{settingsMessage}</p>}
            </section>
          )}

          {page === 'phrases' && (
            <section className="settings-phrases" aria-labelledby="saved-phrases-title">
              <h3 id="saved-phrases-title">Saved phrases</h3>
              <p className="sync-message">Phrases are saved on this device and included in backups.</p>
              <label className="field">Type
                <select value={phraseType} onChange={(event) => {
                  setPhraseType(event.target.value as ReasonType)
                  setPhraseError('')
                }}>
                  {REASON_TYPES.map((type) => <option key={type} value={type}>{entryTypeLabel(type)}</option>)}
                </select>
              </label>
              {savedPhrases[phraseType].length ? (
                <ul className="saved-phrase-list">
                  {savedPhrases[phraseType].map((phrase) => (
                    <li key={phrase.toLocaleLowerCase()}>
                      <span>{phrase}</span>
                      <button type="button" className="remove-phrase-button" aria-label={`Remove ${phrase}`} onClick={() => onRemovePhrase(phraseType, phrase)}>×</button>
                    </li>
                  ))}
                </ul>
              ) : <p className="sync-message">No saved phrases for this type.</p>}
              <form className="settings-phrase-form" onSubmit={addPhrase}>
                <input aria-label="Add a saved phrase" value={phraseDraft} maxLength={200} onChange={(event) => setPhraseDraft(event.target.value)} />
                <button type="submit" className="secondary-button">Add phrase</button>
              </form>
              {phraseError && <p className="form-error" role="alert">{phraseError}</p>}
            </section>
          )}

          {page === 'backup' && (
            <div className="backup-page">
              <button type="button" className="secondary-button" onClick={() => void onDownloadBackup()}>Download backup</button>
              <label className="secondary-button restore-button">
                Restore backup
                <input type="file" accept="application/json,.json" onChange={(event) => {
                  void onRestoreBackup(event.target.files?.[0])
                  event.target.value = ''
                }} />
              </label>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

function ReasonChips({ type, records, now, phrases, hidden, onHideRecent, onSelect, compact = false, onMore }: {
  type: ReasonType
  records: readonly LogRecord[]
  now: number
  phrases: SavedPhrases
  hidden: HiddenReasons
  onHideRecent: (type: ReasonType, phrase: string) => void
  onSelect: (phrase: string) => void
  compact?: boolean
  onMore?: (group: 'recent' | 'saved') => void
}) {
  const allRecent = getRecentReasons(records, type, now, hidden[type] ?? [], Number.MAX_SAFE_INTEGER)
  const recent = allRecent.slice(0, 5)
  const saved = compact ? phrases[type].slice(0, 5) : phrases[type]
  return (
    <>
      {recent.length > 0 && (
        <div className={`quick-fill-group ${compact ? 'compact-chip-row' : ''}`}>
          <span className="quick-fill-label">Recents</span>
          {recent.map((phrase) => (
            <span className="reason-chip-wrap" key={`recent-${phrase.toLocaleLowerCase()}`}>
              <button type="button" className="reason-chip" onClick={() => onSelect(phrase)}>{phrase}</button>
              <button
                type="button"
                className="hide-reason-button"
                aria-label={`Hide recent ${phrase}`}
                onClick={() => onHideRecent(type, phrase)}
              >×</button>
            </span>
          ))}
          {compact && allRecent.length > recent.length && (
            <button type="button" className="reason-chip more-chip" onClick={() => onMore?.('recent')}>More</button>
          )}
        </div>
      )}
      {saved.length > 0 && (
        <div className={`quick-fill-group ${compact ? 'compact-chip-row' : ''}`}>
          <span className="quick-fill-label">Saved phrases</span>
          {saved.map((phrase) => (
            <button type="button" className="reason-chip-wrap reason-chip" key={`saved-${phrase.toLocaleLowerCase()}`} onClick={() => onSelect(phrase)}>
              {phrase}
            </button>
          ))}
          {compact && phrases[type].length > saved.length && (
            <button type="button" className="reason-chip more-chip" onClick={() => onMore?.('saved')}>More</button>
          )}
        </div>
      )}
    </>
  )
}

function QuickFillField({ type, label, value, onChange, records, now, phrases, hidden, onHideRecent, compact = false }: {
  type: ReasonType
  label: string
  value: string
  onChange: (value: string) => void
  records: readonly LogRecord[]
  now: number
  phrases: SavedPhrases
  hidden: HiddenReasons
  onHideRecent: (type: ReasonType, phrase: string) => void
  compact?: boolean
}) {
  const [moreList, setMoreList] = useState<'recent' | 'saved' | null>(null)
  const morePhrases = moreList === 'recent'
    ? getRecentReasons(records, type, now, hidden[type] ?? [], Number.MAX_SAFE_INTEGER)
    : moreList === 'saved'
      ? phrases[type]
      : []
  return (
    <div className="quick-fill-field">
      <div className="quick-fill-heading">
        <label className="field">{label}
          <input value={value} maxLength={200} onChange={(event) => onChange(event.target.value)} />
        </label>
        {value && <button type="button" className="quick-fill-clear" onClick={() => onChange('')}>Clear</button>}
      </div>
      <ReasonChips
        type={type}
        records={records}
        now={now}
        phrases={phrases}
        hidden={hidden}
        onHideRecent={onHideRecent}
        onSelect={(phrase) => onChange(appendReason(value, phrase))}
        compact={compact}
        onMore={setMoreList}
      />
      {moreList && (
        <div className="picker-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setMoreList(null)
        }}>
          <section className="picker-sheet reason-picker-sheet" role="dialog" aria-modal="false" aria-label="All reason phrases">
            <div className="quick-reason-heading">
              <strong>{moreList === 'recent' ? 'All recent reasons' : 'All saved phrases'}</strong>
              <button type="button" onClick={() => setMoreList(null)}>Close</button>
            </div>
            <div className="picker-chip-list">
              {morePhrases.map((phrase) => (
                <button
                  type="button"
                  className="reason-chip-wrap reason-chip"
                  key={phrase.toLocaleLowerCase()}
                  onClick={() => {
                    onChange(appendReason(value, phrase))
                    setMoreList(null)
                  }}
                >{phrase}</button>
              ))}
            </div>
          </section>
        </div>
      )}
    </div>
  )
}

function QuickReasonStrip({ record, records, now, phrases, hidden, onHideRecent, onSelect, onClose }: {
  record: LogEvent
  records: readonly LogRecord[]
  now: number
  phrases: SavedPhrases
  hidden: HiddenReasons
  onHideRecent: (type: ReasonType, phrase: string) => void
  onSelect: (phrase: string) => void
  onClose: () => void
}) {
  return (
    <section className="quick-reason-strip" aria-label={`Reason for ${record.type}`}>
      <div className="quick-reason-heading">
        <strong>Add a reason for {record.type}</strong>
        <button type="button" onClick={onClose}>Dismiss</button>
      </div>
      <ReasonChips
        type={record.type}
        records={records}
        now={now}
        phrases={phrases}
        hidden={hidden}
        onHideRecent={onHideRecent}
        onSelect={onSelect}
      />
    </section>
  )
}

type SheetSection = 'type' | 'time' | 'with' | 'forWhat' | 'reason'

interface RecordBottomSheetProps {
  mode: 'entry' | 'reason'
  entry?: Entry
  record?: LogRecord
  endOnly?: boolean
  initialSection: SheetSection | null
  selectedDate: string
  today: string
  now: number
  nameOptions: string[]
  onAddName: (name: string) => string
  records: readonly LogRecord[]
  phrases: SavedPhrases
  hiddenReasons: HiddenReasons
  onHideRecent: (type: ReasonType, phrase: string) => void
  onClose: () => void
  onSave: (data: Omit<Entry, 'id' | 'kind' | 'createdAt' | 'updatedAt' | 'deleted'>, previous?: Entry) => Promise<void>
  onSaveReason?: (value: string) => Promise<void>
  onSaveEvent?: (occurredAt: string, value: string) => Promise<void>
  onDelete: (record: LogRecord) => Promise<void>
}

function RecordBottomSheet({
  mode,
  entry,
  record,
  endOnly = false,
  initialSection,
  selectedDate,
  today,
  now,
  nameOptions,
  onAddName,
  records,
  phrases,
  hiddenReasons,
  onHideRecent,
  onClose,
  onSave,
  onSaveReason,
  onSaveEvent,
  onDelete,
}: RecordBottomSheetProps) {
  const reasonEntry = mode === 'reason' && record?.kind === 'entry' ? record : undefined
  const event = mode === 'reason' && record?.kind === 'event' ? record : undefined
  const currentEntry = mode === 'entry' ? entry : reasonEntry
  const existingRecord = currentEntry ?? event
  const date = currentEntry?.date ?? selectedDate
  const [endDate, setEndDate] = useState(entry?.endAt
    ? dateInIndia(new Date(entry.endAt))
    : entry && entry.date < today ? today : entry?.date ?? selectedDate)
  const [type, setType] = useState<EntryType>(currentEntry?.type ?? 'Work')
  const currentTime = timeInIndia(new Date(now))
  const [start, setStart] = useState(currentEntry ? timeInIndia(currentEntry.startAt) : currentTime)
  const [end, setEnd] = useState(currentEntry?.endAt ? timeInIndia(currentEntry.endAt) : currentTime)
  const [eventTime, setEventTime] = useState(event ? timeInIndia(event.occurredAt) : currentTime)
  const [running, setRunning] = useState(currentEntry?.endAt === null && !endOnly)
  const [selectedNames, setSelectedNames] = useState(splitNames(currentEntry?.withWho ?? ''))
  const [forWhat, setForWhat] = useState(
    event?.forWhat ?? currentEntry?.forWhat ?? '',
  )
  const [exactTimesCleared, setExactTimesCleared] = useState(endOnly)
  const [validationError, setValidationError] = useState('')
  const [activeSection, setActiveSection] = useState<SheetSection | null>(initialSection)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [showAllPhrases, setShowAllPhrases] = useState(false)
  const isPausedEntry = currentEntry?.type === 'Paused'
  const hasNames = !endOnly && mode === 'entry' && (isPausedEntry || NAME_ENTRY_TYPE_SET.has(type))
  const hasDescription = !endOnly && mode === 'entry' && !['Break', 'Washroom', 'Lunch'].includes(type)
  const reasonType: ReasonType = event?.type ?? type
  const sections: SheetSection[] = mode === 'reason'
    ? event ? ['time', 'reason'] : ['forWhat']
    : endOnly
      ? ['time']
      : isPausedEntry
        ? ['time', 'with', 'forWhat']
      : ['type', 'time', ...(hasNames ? ['with' as const] : []), ...(hasDescription ? ['forWhat' as const] : [])]
  const recentPhrases = getRecentReasons(records, reasonType, now, hiddenReasons[reasonType] ?? [], Number.MAX_SAFE_INTEGER)
  const recentKeys = new Set(recentPhrases.map((phrase) => phrase.toLocaleLowerCase()))
  const visiblePhrases = [
    ...recentPhrases.slice(0, 5),
    ...phrases[reasonType]
      .filter((phrase) => !recentKeys.has(phrase.toLocaleLowerCase()))
      .slice(0, 5),
  ]
  const allPhrases = [
    ...recentPhrases,
    ...phrases[reasonType].filter((phrase) => !recentKeys.has(phrase.toLocaleLowerCase())),
  ]
  const isNewEntry = mode === 'entry' && !entry
  const title = mode === 'reason'
    ? `Reason · ${existingRecord?.type}`
    : endOnly
      ? 'Set end time'
      : isNewEntry
        ? 'Add past entry'
        : 'Edit entry'

  function sectionLabel(section: SheetSection): string {
    if (section === 'type') return 'Type'
    if (section === 'time') return 'Time'
    if (section === 'with') return 'With'
    return section === 'reason' ? 'Reason' : 'For what'
  }

  function sectionSummary(section: SheetSection): string {
    if (section === 'type') return entryTypeLabel(type)
    if (section === 'with') return selectedNames.join(', ') || '—'
    if (section === 'forWhat' || section === 'reason') return forWhat.trim() || '—'
    if (event) {
      return `${eventTime}${dateInIndia(new Date(event.occurredAt)) !== today ? ` · ${format(parseISO(dateInIndia(new Date(event.occurredAt))), 'd MMM')}` : ''}`
    }
    const timeRange = `${start} to ${running ? 'Running' : end}`
    const dayLabel = date !== today || (!running && endDate !== today)
      ? ` · ${format(parseISO(date), 'd MMM')}${endDate !== date ? `–${format(parseISO(endDate), 'd MMM')}` : ''}`
      : ''
    return `${timeRange}${dayLabel}`
  }

  function toggleSection(section: SheetSection) {
    if (endOnly) return
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    setActiveSection((current) => current === section ? null : section)
    setValidationError('')
  }

  async function submit(formEvent: React.FormEvent<HTMLFormElement>) {
    formEvent.preventDefault()
    if (mode === 'reason') {
      if (forWhat.trim().length > 200) {
        setValidationError('Reason must be 200 characters or fewer.')
        return
      }
      if (event) {
        const occurredAt = indiaTimeToIso(dateInIndia(new Date(event.occurredAt)), eventTime)
        if (Date.parse(occurredAt) > now) {
          setValidationError('Event time cannot be later than the current minute.')
          return
        }
        setValidationError('')
        if (onSaveEvent) await onSaveEvent(occurredAt, forWhat)
      } else {
        setValidationError('')
        if (onSaveReason) await onSaveReason(forWhat)
      }
      return
    }

    const startAt = endOnly && currentEntry ? currentEntry.startAt : indiaTimeToIso(date, start)
    const endAt = running ? null : indiaTimeToIso(endDate, end)
    if (date > today || endDate > today) {
      setValidationError('Entry times cannot be later than the current day.')
      return
    }
    if (Date.parse(startAt) > now || (endAt && Date.parse(endAt) > now)) {
      setValidationError('Entry times cannot be later than the current minute.')
      return
    }
    if (endAt && Date.parse(startAt) > Date.parse(endAt)) {
      setValidationError('Start time cannot be after end time.')
      return
    }
    if (hasDescription && forWhat.trim().length > 200) {
      setValidationError('For what must be 200 characters or fewer.')
      return
    }
    setValidationError('')
    await onSave({
      date,
      startAt,
      endAt,
      type,
      withWho: endOnly && entry
        ? entry.withWho
        : hasNames
          ? selectedNames.join(', ') || null
          : null,
      forWhat: endOnly && entry ? entry.forWhat : hasDescription ? forWhat.trim() : '',
      ...(!exactTimesCleared && currentEntry?.startedAtExact !== undefined
        ? { startedAtExact: currentEntry.startedAtExact }
        : {}),
      ...(!exactTimesCleared && running === (currentEntry?.endAt === null) && currentEntry?.endedAtExact !== undefined
        ? { endedAtExact: currentEntry.endedAtExact }
        : {}),
    }, currentEntry)
  }

  return (
    <div className="record-sheet-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <form className="record-sheet" role="dialog" aria-modal="true" aria-labelledby="record-sheet-title" onSubmit={(event) => void submit(event)}>
        <header className="record-sheet-header">
          <h2 id="record-sheet-title">{title}</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </header>
        <div className="record-sheet-sections">
          {sections.map((section) => {
            const isOpen = activeSection === section
            return (
              <section key={section} className={`record-sheet-section ${isOpen ? 'is-open' : ''}`}>
                {!isOpen ? (
                  <button
                    type="button"
                    className="record-sheet-summary"
                    aria-expanded="false"
                    onClick={() => toggleSection(section)}
                  >
                    <span className="sheet-summary-label">{sectionLabel(section)}</span>
                    <span className="sheet-summary-value">{sectionSummary(section)}</span>
                    <span className="sheet-chevron" aria-hidden="true">›</span>
                  </button>
                ) : section === 'type' ? (
                  <div className="sheet-active-row">
                    <span className="sheet-active-label">Type</span>
                    <div className="type-chips compact-chip-row sheet-type-chips" aria-label="Entry type">
                      {SELECTABLE_ENTRY_TYPES.map((item) => (
                        <button
                          key={item}
                          type="button"
                          className={`type-chip ${entryMarkClass(item)} ${type === item ? 'is-selected' : ''}`}
                          aria-pressed={type === item}
                          onClick={() => {
                            setType(item)
                            setSelectedNames(item === 'Status call' ? [ALL_NAME] : [])
                            setValidationError('')
                          }}
                        >{entryTypeLabel(item)}</button>
                      ))}
                    </div>
                  </div>
                ) : section === 'time' ? (
                  <div className={`sheet-time-section ${endOnly ? 'is-end-only' : ''}`}>
                    {event ? (
                      <div className="sheet-active-row">
                        <span className="sheet-active-label">Time</span>
                        <label className="sheet-time-field sheet-event-time">
                          {dateInIndia(new Date(event.occurredAt)) !== today && (
                            <span>{format(parseISO(dateInIndia(new Date(event.occurredAt))), 'd MMM')}</span>
                          )}
                          <input
                            type="time"
                            aria-label="Event time"
                            value={eventTime}
                            max={dateInIndia(new Date(event.occurredAt)) === today ? currentTime : undefined}
                            onChange={(change) => { setEventTime(change.target.value); setValidationError('') }}
                            required
                          />
                        </label>
                      </div>
                    ) : endOnly && currentEntry ? (
                      <>
                        <div className="sheet-active-row">
                          <span className="sheet-active-label">Time</span>
                          <div className="sheet-time-grid">
                            <div className="sheet-fixed-time">
                              <span>Start · {format(parseISO(currentEntry.date), 'd MMM')}</span>
                              <strong>{timeInIndia(currentEntry.startAt)}</strong>
                            </div>
                            <label className="sheet-time-field sheet-end-date-time">
                              <input
                                type="date"
                                aria-label="End date"
                                value={endDate}
                                min={currentEntry.date}
                                max={today}
                                onChange={(change) => { setEndDate(change.target.value); setExactTimesCleared(true); setValidationError('') }}
                                required
                              />
                              <input
                                type="time"
                                aria-label="End time"
                                value={end}
                                max={endDate === today ? currentTime : undefined}
                                onChange={(change) => { setEnd(change.target.value); setExactTimesCleared(true); setValidationError('') }}
                                required
                              />
                            </label>
                          </div>
                        </div>
                      </>
                    ) : (
                      <>
                        <div className="sheet-active-row">
                          <span className="sheet-active-label">Time</span>
                          <div className="sheet-time-grid">
                            <label className="sheet-time-field">
                              <span>{date !== today ? `Start · ${format(parseISO(date), 'd MMM')}` : 'Start'}</span>
                              <input
                                type="time"
                                aria-label="Start time"
                                value={start}
                                max={date === today ? currentTime : undefined}
                                onChange={(change) => { setStart(change.target.value); setExactTimesCleared(true); setValidationError('') }}
                                required
                              />
                            </label>
                            <label className="sheet-time-field">
                              <span>{endDate !== today ? `End · ${format(parseISO(endDate), 'd MMM')}` : 'End'}</span>
                              <input
                                type="time"
                                aria-label="End time"
                                value={end}
                                max={endDate === today ? currentTime : undefined}
                                disabled={running}
                                onChange={(change) => { setEnd(change.target.value); setExactTimesCleared(true); setValidationError('') }}
                                required={!running}
                              />
                            </label>
                          </div>
                        </div>
                        {currentEntry && !endOnly && (
                          <label className="sheet-running-toggle">
                            <input type="checkbox" checked={running} onChange={(change) => {
                              setRunning(change.target.checked)
                              setValidationError('')
                            }} />
                            <span>Keep running</span>
                            {!exactTimesCleared && running === (currentEntry.endAt === null) && exactDurationSeconds(currentEntry, Date.now()) !== undefined && (
                              <small>Exact {exactDurationSeconds(currentEntry, Date.now())}s</small>
                            )}
                            <small>Duration {formatDurationForDisplay(currentEntry, now)}</small>
                          </label>
                        )}
                      </>
                    )}
                  </div>
                ) : section === 'with' ? (
                  <div className="sheet-active-row">
                    <span className="sheet-active-label">With</span>
                    <NameSelector
                      compact
                      sheet
                      selected={selectedNames}
                      options={nameOptions}
                      onChange={setSelectedNames}
                      onAddName={onAddName}
                    />
                  </div>
                ) : (
                  <>
                    <div className="sheet-active-row">
                      <label className="sheet-active-label" htmlFor={`sheet-reason-${mode}`}>{sectionLabel(section)}</label>
                      <input
                        id={`sheet-reason-${mode}`}
                        className="sheet-reason-input"
                        aria-label={section === 'reason' ? 'Reason' : 'For what'}
                        value={forWhat}
                        maxLength={200}
                        onChange={(change) => { setForWhat(change.target.value); setValidationError('') }}
                      />
                      {forWhat && <button type="button" className="sheet-clear-button" onClick={() => setForWhat('')}>Clear</button>}
                    </div>
                    <div className="sheet-reason-chips compact-chip-row" aria-label="Quick reasons">
                      {visiblePhrases.map((phrase) => {
                        const isRecent = recentKeys.has(phrase.toLocaleLowerCase())
                        return isRecent ? (
                          <span className="reason-chip-wrap sheet-reason-chip-wrap" key={`recent-${phrase.toLocaleLowerCase()}`}>
                            <button type="button" className="reason-chip sheet-reason-chip" onClick={() => setForWhat(appendReason(forWhat, phrase))}>{phrase}</button>
                            <button type="button" className="hide-reason-button sheet-hide-reason" aria-label={`Hide recent ${phrase}`} onClick={() => onHideRecent(reasonType, phrase)}>×</button>
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="reason-chip-wrap reason-chip sheet-reason-chip"
                            key={`saved-${phrase.toLocaleLowerCase()}`}
                            onClick={() => setForWhat(appendReason(forWhat, phrase))}
                          >{phrase}</button>
                        )
                      })}
                      {allPhrases.length > visiblePhrases.length && (
                        <button type="button" className="reason-chip more-chip sheet-more-chip" onClick={() => setShowAllPhrases(true)}>More</button>
                      )}
                    </div>
                    {validationError && <p className="sheet-validation-error" role="alert">{validationError}</p>}
                  </>
                )}
              </section>
            )
          })}
        </div>
        <footer className="record-sheet-footer">
          {validationError && activeSection === 'time' && <p className="sheet-validation-error" role="alert">{validationError}</p>}
          {existingRecord && !endOnly && (
            <button
              type="button"
              className="sheet-delete-button"
              aria-label={confirmingDelete ? `Confirm delete ${existingRecord.type}` : `Delete ${existingRecord.type}`}
              onClick={() => {
                if (!confirmingDelete) {
                  setConfirmingDelete(true)
                  return
                }
                void onDelete(existingRecord)
              }}
            >{confirmingDelete ? 'Confirm delete' : 'Delete'}</button>
          )}
          <button type="button" className="secondary-button sheet-cancel-button" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary-button sheet-save-button">Save</button>
        </footer>
        {showAllPhrases && (
          <div className="picker-backdrop sheet-picker-backdrop" role="presentation" onMouseDown={(mouse) => {
            if (mouse.target === mouse.currentTarget) setShowAllPhrases(false)
          }}>
            <section className="picker-sheet" role="dialog" aria-modal="false" aria-label="All reason phrases">
              <div className="quick-reason-heading">
                <strong>All reasons</strong>
                <button type="button" onClick={() => setShowAllPhrases(false)}>Close</button>
              </div>
              <div className="picker-chip-list">
                {allPhrases.map((phrase) => (
                  <button
                    key={phrase.toLocaleLowerCase()}
                    type="button"
                    className="reason-chip-wrap reason-chip"
                    onClick={() => {
                      setForWhat(appendReason(forWhat, phrase))
                      setShowAllPhrases(false)
                    }}
                  >{phrase}</button>
                ))}
              </div>
            </section>
          </div>
        )}
      </form>
    </div>
  )
}

export default App

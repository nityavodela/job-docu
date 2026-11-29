import { useEffect, useMemo, useRef, useState } from 'react'
import { liveQuery } from 'dexie'
import { addDays, format, parseISO } from 'date-fns'
import {
  ENTRY_TYPES,
  EVENT_TYPES,
  type Entry,
  type EntryType,
  type EventType,
  type LogEvent,
  type LogRecord,
  getRecords,
  makeBackup,
  newId,
  restoreBackup,
  saveRecord,
  softDeleteRecord,
} from './db'
import { NAME_ENTRY_TYPES } from './model'
import {
  getSyncToken,
  localWriteCompleted,
  saveSyncToken,
  startSyncLifecycle,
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

const TIME_ZONE = 'Asia/Kolkata'
const NAME_ENTRY_TYPE_SET: ReadonlySet<EntryType> = new Set(NAME_ENTRY_TYPES)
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
  return `mark-${type.toLowerCase().replace('/', '-')}`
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
  const [actionPanel, setActionPanel] = useState<'start' | 'events' | null>(null)
  const [reasonRecord, setReasonRecord] = useState<LogRecord | null>(null)
  const [quickReasonTarget, setQuickReasonTarget] = useState<LogEvent | null>(null)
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
  const nameOptions = [ALL_NAME, ...localNames.filter((name) => name.toLocaleLowerCase() !== ALL_NAME.toLocaleLowerCase())]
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
  const totals = calculateDayTotals(entries, dayStart, dayEnd, now)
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

  function startEntry(type: EntryType, details: { withWho: string | null; forWhat: string } = { withWho: null, forWhat: '' }) {
    const startedAtExact = Date.now()
    const stamp = new Date(startedAtExact)
    stamp.setSeconds(0, 0)
    const iso = stamp.toISOString()
    void persist({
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
    }, `${type} started`)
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

  function stopEntry(entry: Entry) {
    const endedAtExact = Date.now()
    const stamp = new Date(endedAtExact)
    stamp.setSeconds(0, 0)
    void persist({ ...entry, endAt: stamp.toISOString(), endedAtExact, updatedAt: stamp.toISOString() }, `${entry.type} stopped`)
  }

  function stopAll() {
    const running = runningEntries
    if (!running.length) return
    const endedAtExact = Date.now()
    const stamp = new Date(endedAtExact)
    stamp.setSeconds(0, 0)
    const iso = stamp.toISOString()
    void Promise.all(running.map((entry) => saveRecord({ ...entry, endAt: iso, endedAtExact, updatedAt: iso })))
      .then(() => {
        localWriteCompleted()
        setError('')
        setNotice(`${running.length} running ${running.length === 1 ? 'entry' : 'entries'} stopped`)
      })
      .catch((cause: unknown) => setError(`Could not stop all entries: ${String(cause)}`))
  }

  function stopAtEndOfStartDay(entry: Entry) {
    const endAt = new Date(dayRange(entry.date)[1] - 60_000)
    const iso = endAt.toISOString()
    const entryWithoutExactTimes = { ...entry }
    delete entryWithoutExactTimes.startedAtExact
    delete entryWithoutExactTimes.endedAtExact
    void persist({
      ...entryWithoutExactTimes,
      endAt: iso,
      updatedAt: new Date().toISOString(),
    }, `${entry.type} stopped at 23:59 on ${entry.date}`)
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

  async function handleDeleteEntry(entry: Entry) {
    try {
      await softDeleteRecord(entry)
      localWriteCompleted()
      setEditor(null)
      setError('')
    } catch (cause) {
      setError(`Could not delete the entry: ${String(cause)}`)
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
      ['Date', 'Start', 'End', 'Type', 'With who', 'For what', 'Minutes', 'Seconds'],
      ...timeOrderedRecords.map((record) => record.kind === 'entry'
        ? [
            record.date,
            timeInIndia(record.startAt),
            record.endAt ? timeInIndia(record.endAt) : 'Running',
            entryTypeLabel(record.type),
            record.withWho ?? '',
            record.forWhat,
            String(Math.floor(entryDuration(record, now) / 60_000)),
            record.startedAtExact !== undefined && record.endedAtExact !== undefined
              ? String((record.endedAtExact - record.startedAtExact) / 1000)
              : '',
          ]
        : [selectedDate, timeInIndia(record.occurredAt), '', record.type, '', record.forWhat ?? '', '', '']),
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
    const typeLines = ENTRY_TYPES
      .map((type) => `${entryTypeLabel(type)}: ${minutesLabel(totals.byType[type])}`)
    const lines = [
      `Work log — ${formatDay(selectedDate)}`,
      `Clock in: ${clockIn ? timeInIndia(clockIn.occurredAt) : '—'}`,
      `Clock out: ${clockOut ? timeInIndia(clockOut.occurredAt) : '—'}`,
      `Total time: ${minutesLabel(totals.totalMinutes)}`,
      `Break time: ${minutesLabel(totals.breakMinutes)}`,
      `Restarts: ${restartCount}`,
      `Connection drops: ${dropCount}`,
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
        const details = [record.withWho, record.forWhat].filter(Boolean).join(' — ')
        return `${timeInIndia(new Date(start))}${rangeEnd}  ${duration}  ${entryTypeLabel(record.type)}${details ? `  ${details}` : ''}`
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
  }

  function startSelectedEntry(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    startEntry(startType, {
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
              <section className="type-totals" aria-label="Per-type totals">
                <h3>Per-type totals</h3>
                <div className="type-total-grid">
                  {ENTRY_TYPES.map((type) => (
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
                          <strong className={`record-type-tag ${entryMarkClass(record.type)}`}>{entryTypeLabel(record.type)} · {duration}</strong>
                          {(record.withWho || record.forWhat) && <small>{[record.withWho, record.forWhat].filter(Boolean).join(' · ')}</small>}
                        </div>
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
                          {entry.forWhat && <small>{entry.forWhat}</small>}
                        </div>
                        <button className="reason-button" onClick={() => setReasonRecord(entry)}>Reason</button>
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
                    <h2>Running · {runningEntries.length}</h2>
                    <button className="stop-all" onClick={stopAll}>Stop all</button>
                  </div>
                  <div className="record-list">
                    {runningEntries.map((entry) => (
                      <EntryListRow
                        key={entry.id}
                        entry={entry}
                        now={now}
                        onEdit={() => setEditor({ entry })}
                        onStop={() => stopEntry(entry)}
                        onReason={() => setReasonRecord(entry)}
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
                  {ENTRY_TYPES.map((type) => (
                    <div key={type}><span className={`record-type-tag ${entryMarkClass(type)}`}>{entryTypeLabel(type)}</span><strong>{minutesLabel(totals.byType[type])}</strong></div>
                  ))}
                </div>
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
                        onEdit={() => setEditor({ entry: record })}
                        onReason={() => setReasonRecord(record)}
                      />
                    ) : (
                      <article key={record.id} className="record event-record">
                        <span className="event-mark">•</span>
                        <div className="event-info"><strong>{record.type}</strong>{record.forWhat && <small>{record.forWhat}</small>}</div>
                        <time>{timeInIndia(record.occurredAt)}</time>
                        <button className="reason-button" onClick={() => setReasonRecord(record)}>Reason</button>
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
        <div className="section-heading"><div><p className="eyebrow">YOUR DATA</p><h2>Export & backup</h2></div></div>
        <div className="tools-grid">
          <button className="secondary-button" onClick={() => void copyForExcel()}>Copy for Excel</button>
          <button className="secondary-button" onClick={() => void downloadBackup()}>Download backup</button>
          <label className="secondary-button restore-button">
            Restore backup
            <input type="file" accept="application/json,.json" onChange={(event) => {
              void handleRestore(event.target.files?.[0])
              event.target.value = ''
            }} />
          </label>
        </div>
        <p className="storage-status"><span className="status-dot" />{storageStatus}</p>
        <p className="sync-status" role="status">{syncStatusLabel(syncSnapshot)}</p>
        {syncSnapshot.hasLongPending && (
          <p className="sync-warning" role="alert">Some entries have been unsynced for more than 6 hours.</p>
        )}
        <button className="secondary-button settings-toggle" onClick={() => setSettingsOpen((open) => !open)}>
          {settingsOpen ? 'Close settings' : 'Settings'}
        </button>
        {settingsOpen && (
          <SyncSettings
            onClose={() => setSettingsOpen(false)}
            names={localNames}
            importableNames={importableNames}
            onAddName={addLocalName}
            onAddNames={addNamesToDevice}
            onRemoveName={removeNameFromDevice}
            savedPhrases={savedPhrases}
            onAddPhrase={addPhrase}
            onRemovePhrase={removePhrase}
          />
        )}
      </section>}

      <footer>Saved on this device · Timezone: Asia/Kolkata</footer>

      {(error || notice) && !isFuture && (
        <div className={`toast ${error ? 'toast-error' : ''}`} role={error ? 'alert' : 'status'}>
          <span>{error || notice}</span><button onClick={() => { setError(''); setNotice('') }} aria-label="Dismiss message">×</button>
        </div>
      )}

      {editor !== null && isToday && (
        <EntryEditor
          entry={editor.entry}
          endOnly={editor.endOnly}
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
          onDelete={handleDeleteEntry}
        />
      )}

      {reasonRecord && isToday && (
        <ReasonSheet
          record={reasonRecord}
          records={loadedRecords}
          now={now}
          phrases={savedPhrases}
          hidden={hiddenReasons}
          onHideRecent={hideRecent}
          onClose={() => setReasonRecord(null)}
          onSave={(value) => handleSaveReason(reasonRecord, value)}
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

      {actionPanel && isToday && (
        <section className={`compact-action-panel ${actionPanel === 'events' ? 'events-panel' : ''}`} aria-label={actionPanel === 'start' ? 'Start an entry' : 'Log an event'}>
          <div className="panel-heading">
            <strong>{actionPanel === 'start' ? 'Start an entry' : 'Log an event'}</strong>
            <button className="icon-button panel-close" onClick={() => setActionPanel(null)} aria-label="Close action panel">×</button>
          </div>
          {actionPanel === 'start' ? (
            <form className="start-panel-form" onSubmit={startSelectedEntry}>
              <div className="type-chips" aria-label="Entry type">
                {ENTRY_TYPES.map((type) => (
                  <button
                    key={type}
                    type="button"
                    className={`type-chip ${entryMarkClass(type)} ${startType === type ? 'is-selected' : ''}`}
                    aria-pressed={startType === type}
                    onClick={() => {
                      setStartType(type)
                      setStartNames(type === 'Status call' ? [ALL_NAME] : [])
                    }}
                  >{entryTypeLabel(type)}</button>
                ))}
              </div>
              {NAME_ENTRY_TYPE_SET.has(startType) && (
                <NameSelector selected={startNames} options={nameOptions} onChange={setStartNames} onAddName={addLocalName} />
              )}
              <button type="button" className="manage-names-link" onClick={() => {
                setActionPanel(null)
                setSettingsOpen(true)
              }}>Manage names</button>
              {!['Break', 'Washroom', 'Lunch'].includes(startType) && (
                <QuickFillField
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
              )}
              <button type="submit" className="primary-button panel-start">Start</button>
            </form>
          ) : (
            <div className="event-grid">
              {EVENT_TYPES.map((type) => (
                <button key={type} className="event-button" onClick={() => addEvent(type)}>{type}</button>
              ))}
            </div>
          )}
        </section>
      )}

      {isToday && <nav className="bottom-action-bar" aria-label="Quick actions">
        <button className="bar-action" aria-expanded={actionPanel === 'start'} onClick={() => setActionPanel((panel) => panel === 'start' ? null : 'start')}>Start</button>
        <button className="bar-action quick-break" onClick={() => { startEntry('Break'); setActionPanel(null) }}>Break</button>
        <button className="bar-action quick-washroom" onClick={() => { startEntry('Washroom'); setActionPanel(null) }}>Washroom</button>
        <button className="bar-action quick-lunch" onClick={() => { startEntry('Lunch'); setActionPanel(null) }}>Lunch</button>
        <button className="bar-action" aria-expanded={actionPanel === 'events'} onClick={() => setActionPanel((panel) => panel === 'events' ? null : 'events')}>Events</button>
      </nav>}
    </main>
  )
}

function EntryListRow({ entry, now, onEdit, onStop, onReason, editable = true }: {
  entry: Entry
  now: number
  onEdit?: () => void
  onStop?: () => void
  onReason?: () => void
  editable?: boolean
}) {
  const content = (
    <>
      <span className={`record-mark ${entryMarkClass(entry.type)}`} />
      <span className="record-info">
        <strong className={`record-type-tag ${entryMarkClass(entry.type)}`}>{entryTypeLabel(entry.type)}</strong>
        <span>{timeInIndia(entry.startAt)} – {entry.endAt ? timeInIndia(entry.endAt) : 'Running now'}</span>
        {(entry.withWho || entry.forWhat) && <small>{[entry.withWho, entry.forWhat].filter(Boolean).join(' · ')}</small>}
      </span>
      <span className="record-duration">{formatDurationForDisplay(entry, now)}</span>
    </>
  )
  return (
    <article className={`record entry-record ${entry.endAt ? '' : 'is-running'}`}>
      {editable
        ? <button className="record-content" onClick={onEdit}>{content}</button>
        : <div className="record-content">{content}</div>}
      {onReason && <button className="reason-button" onClick={onReason}>Reason</button>}
      {onStop && <button className="stop-button" onClick={onStop}>Stop</button>}
    </article>
  )
}

function NameSelector({ selected, options, onChange, onAddName, disabled = false }: {
  selected: string[]
  options: string[]
  onChange: (names: string[]) => void
  onAddName: (name: string) => string
  disabled?: boolean
}) {
  const [adding, setAdding] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')
  const known = new Set(options.map((name) => name.toLocaleLowerCase()))
  const chips = [
    ...options.filter((name) => name.toLocaleLowerCase() === ALL_NAME.toLocaleLowerCase()),
    ...selected.filter((name) => !known.has(name.toLocaleLowerCase()) && name.toLocaleLowerCase() !== ALL_NAME.toLocaleLowerCase()),
    ...options.filter((name) => name.toLocaleLowerCase() !== ALL_NAME.toLocaleLowerCase()),
  ]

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
    <div className="name-selector">
      <div className="name-chips" aria-label="Select names">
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
        <button type="button" className="name-chip add-name-button" disabled={disabled} onClick={() => {
          setAdding(true)
          setError('')
        }}>+ Add name</button>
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
    </div>
  )
}

function syncStatusLabel(snapshot: SyncSnapshot): string {
  switch (snapshot.state) {
    case 'not-configured': return 'Sync not set up'
    case 'synced': return 'Synced'
    case 'pending': return `Pending (${snapshot.pendingCount})`
    case 'offline': return 'Offline'
    case 'error': return 'Sync error'
  }
}

function SyncSettings({
  onClose,
  names,
  importableNames,
  onAddName,
  onAddNames,
  onRemoveName,
  savedPhrases,
  onAddPhrase,
  onRemovePhrase,
}: {
  onClose: () => void
  names: string[]
  importableNames: string[]
  onAddName: (name: string) => string
  onAddNames: (names: string[]) => string[]
  onRemoveName: (name: string) => void
  savedPhrases: SavedPhrases
  onAddPhrase: (type: ReasonType, phrase: string) => string
  onRemovePhrase: (type: ReasonType, phrase: string) => void
}) {
  const [token, setToken] = useState('')
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [testing, setTesting] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [nameError, setNameError] = useState('')
  const [showImport, setShowImport] = useState(false)
  const [selectedImports, setSelectedImports] = useState<string[]>([])
  const [phraseType, setPhraseType] = useState<ReasonType>('Work')
  const [phraseDraft, setPhraseDraft] = useState('')
  const [phraseError, setPhraseError] = useState('')

  useEffect(() => {
    try {
      setToken(getSyncToken())
    } catch (cause) {
      setError(`Could not read the saved token: ${String(cause)}`)
    }
  }, [])

  function saveToken() {
    try {
      saveSyncToken(token)
      setError('')
      setMessage(token.trim() ? 'Token saved on this device.' : 'Sync token removed.')
    } catch (cause) {
      setError(`Could not save the token on this device: ${String(cause)}`)
    }
  }

  async function testConnection() {
    setTesting(true)
    setMessage('')
    setError('')
    try {
      await testSyncConnection(token)
      setMessage('Connection successful.')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Connection test failed.')
    } finally {
      setTesting(false)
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
      setMessage(`${added.length} name${added.length === 1 ? '' : 's'} imported.`)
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

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <section className="editor-modal sync-settings-screen" role="dialog" aria-modal="true" aria-labelledby="sync-settings-title">
        <div className="modal-heading">
          <div><p className="eyebrow">ON-DEVICE TOKEN</p><h2 id="sync-settings-title">Sync settings</h2></div>
          <button className="icon-button" onClick={onClose} aria-label="Close settings">×</button>
        </div>
        <div className="sync-settings">
          <section className="settings-names" aria-labelledby="saved-names-title">
            <h3 id="saved-names-title">Names</h3>
            <p className="sync-message">Names are saved on this device.</p>
            <ul className="saved-name-list">
              <li><span>{ALL_NAME} <span className="built-in-name">Built-in</span></span></li>
              {names.map((name) => (
                <li key={name.toLocaleLowerCase()}>
                  <span>{name}</span>
                  <button
                    type="button"
                    className="remove-name-button"
                    aria-label={`Remove ${name}`}
                    onClick={() => onRemoveName(name)}
                  >×</button>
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
          </section>
          <section className="settings-phrases" aria-labelledby="saved-phrases-title">
            <h3 id="saved-phrases-title">Saved phrases</h3>
            <p className="sync-message">Phrases are saved on this device and included in backups.</p>
            <label className="field">
              Type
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
                    <button
                      type="button"
                      className="remove-phrase-button"
                      aria-label={`Remove ${phrase}`}
                      onClick={() => onRemovePhrase(phraseType, phrase)}
                    >×</button>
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
          <label className="field">
            Sync token
            <input
              type="password"
              autoComplete="new-password"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              placeholder="Stored only on this device"
            />
          </label>
          <div className="sync-settings-actions">
            <button className="secondary-button" onClick={saveToken}>Save token</button>
            <button className="primary-button" onClick={() => void testConnection()} disabled={testing}>
              {testing ? 'Testing…' : 'Test connection'}
            </button>
          </div>
          <p className="sync-message">The token is stored in this browser on this device only.</p>
          {message && <p className="sync-message">{message}</p>}
          {error && <p className="sync-settings-error" role="alert">{error}</p>}
        </div>
      </section>
    </div>
  )
}

function ReasonChips({ type, records, now, phrases, hidden, onHideRecent, onSelect }: {
  type: ReasonType
  records: readonly LogRecord[]
  now: number
  phrases: SavedPhrases
  hidden: HiddenReasons
  onHideRecent: (type: ReasonType, phrase: string) => void
  onSelect: (phrase: string) => void
}) {
  const recent = getRecentReasons(records, type, now, hidden[type] ?? [])
  return (
    <>
      {recent.length > 0 && (
        <div className="quick-fill-group">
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
        </div>
      )}
      {phrases[type].length > 0 && (
        <div className="quick-fill-group">
          <span className="quick-fill-label">Saved phrases</span>
          {phrases[type].map((phrase) => (
            <button type="button" className="reason-chip-wrap reason-chip" key={`saved-${phrase.toLocaleLowerCase()}`} onClick={() => onSelect(phrase)}>
              {phrase}
            </button>
          ))}
        </div>
      )}
    </>
  )
}

function QuickFillField({ type, label, value, onChange, records, now, phrases, hidden, onHideRecent }: {
  type: ReasonType
  label: string
  value: string
  onChange: (value: string) => void
  records: readonly LogRecord[]
  now: number
  phrases: SavedPhrases
  hidden: HiddenReasons
  onHideRecent: (type: ReasonType, phrase: string) => void
}) {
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
      />
    </div>
  )
}

function ReasonSheet({ record, records, now, phrases, hidden, onHideRecent, onClose, onSave }: {
  record: LogRecord
  records: readonly LogRecord[]
  now: number
  phrases: SavedPhrases
  hidden: HiddenReasons
  onHideRecent: (type: ReasonType, phrase: string) => void
  onClose: () => void
  onSave: (value: string) => Promise<void>
}) {
  const [value, setValue] = useState('forWhat' in record ? record.forWhat ?? '' : '')
  return (
    <section className="reason-sheet" role="dialog" aria-modal="false" aria-label={`Reason for ${record.type}`}>
      <div className="quick-reason-heading">
        <strong>Reason · {record.type}</strong>
        <button type="button" onClick={onClose}>Close</button>
      </div>
      <QuickFillField
        type={record.type}
        label="For what"
        value={value}
        onChange={setValue}
        records={records}
        now={now}
        phrases={phrases}
        hidden={hidden}
        onHideRecent={onHideRecent}
      />
      <div className="reason-sheet-actions">
        <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
        <button type="button" className="primary-button" onClick={() => void onSave(value)}>Save reason</button>
      </div>
    </section>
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

interface EntryEditorProps {
  entry?: Entry
  endOnly?: boolean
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
  onDelete: (entry: Entry) => Promise<void>
}

function EntryEditor({
  entry,
  endOnly = false,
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
  onDelete,
}: EntryEditorProps) {
  const [date, setDate] = useState(entry?.date ?? selectedDate)
  const [endDate, setEndDate] = useState(entry?.endAt
    ? dateInIndia(new Date(entry.endAt))
    : entry && entry.date < today ? today : entry?.date ?? selectedDate)
  const [type, setType] = useState<EntryType>(entry?.type ?? 'Work')
  const currentTime = timeInIndia(new Date(now))
  const [start, setStart] = useState(entry ? timeInIndia(entry.startAt) : currentTime)
  const [end, setEnd] = useState(entry?.endAt ? timeInIndia(entry.endAt) : currentTime)
  const [running, setRunning] = useState(entry?.endAt === null && !endOnly)
  const [selectedNames, setSelectedNames] = useState(splitNames(entry?.withWho ?? ''))
  const [forWhat, setForWhat] = useState(entry?.forWhat ?? '')
  const [exactTimesCleared, setExactTimesCleared] = useState(endOnly)
  const [validationError, setValidationError] = useState('')
  const hasNames = NAME_ENTRY_TYPE_SET.has(type)
  const hasDescription = !['Break', 'Washroom', 'Lunch'].includes(type)

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const startAt = endOnly && entry ? entry.startAt : indiaTimeToIso(date, start)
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
    if (!endOnly && hasDescription && forWhat.trim().length > 200) {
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
      ...(!exactTimesCleared && entry?.startedAtExact !== undefined
        ? { startedAtExact: entry.startedAtExact }
        : {}),
      ...(!exactTimesCleared && running === (entry?.endAt === null) && entry?.endedAtExact !== undefined
        ? { endedAtExact: entry.endedAtExact }
        : {}),
    }, entry)
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose()
    }}>
      <section className="editor-modal" role="dialog" aria-modal="true" aria-labelledby="editor-title">
        <div className="modal-heading">
          <div><p className="eyebrow">{entry ? 'EDIT ENTRY' : 'ADD TO YOUR LOG'}</p><h2 id="editor-title">{endOnly ? 'Set end time' : entry ? 'Edit entry' : 'Add past entry'}</h2></div>
          <button className="icon-button" onClick={onClose} aria-label="Close">×</button>
        </div>
        <form onSubmit={(event) => void submit(event)}>
          {!endOnly && <>
            <label className="field">Start date<input type="date" value={date} min={today} max={today} onChange={(event) => {
              setDate(event.target.value)
              setEndDate((current) => current < event.target.value ? event.target.value : current)
              setExactTimesCleared(true)
            }} required /></label>
            <label className="field">Type<select value={type} onChange={(event) => {
              const nextType = event.target.value as EntryType
              setType(nextType)
              setSelectedNames(nextType === 'Status call' ? [ALL_NAME] : [])
            }}>{ENTRY_TYPES.map((item) => <option key={item} value={item}>{entryTypeLabel(item)}</option>)}</select></label>
            <label className="field">Start<input type="time" value={start} max={date === today ? currentTime : undefined} onChange={(event) => {
              setStart(event.target.value)
              setExactTimesCleared(true)
            }} required /></label>
          </>}
          <label className="field">End date<input type="date" value={endDate} min={endOnly ? entry?.date : date} max={today} onChange={(event) => {
            setEndDate(event.target.value)
            setExactTimesCleared(true)
          }} disabled={running} required={!running} /></label>
          <label className="field">End<input type="time" value={end} max={endDate === today ? currentTime : undefined} onChange={(event) => {
            setEnd(event.target.value)
            setExactTimesCleared(true)
          }} disabled={running} required={!running} /></label>
          {!endOnly && entry && <label className="check-field"><input type="checkbox" checked={running} onChange={(event) => setRunning(event.target.checked)} /> Keep running</label>}
          {!endOnly && entry && <p className="helper-text">Duration: {formatDurationForDisplay(entry, now)}</p>}
          {entry && !exactTimesCleared && running === (entry.endAt === null) && exactDurationSeconds(entry, Date.now()) !== undefined && (
            <p className="helper-text">Exact: {exactDurationSeconds(entry, Date.now())}s</p>
          )}
          {!endOnly && hasNames && <NameSelector selected={selectedNames} options={nameOptions} onChange={setSelectedNames} onAddName={onAddName} />}
          {!endOnly && hasDescription && (
            <QuickFillField
              type={type}
              label="For what"
              value={forWhat}
              onChange={setForWhat}
              records={records}
              now={now}
              phrases={phrases}
              hidden={hiddenReasons}
              onHideRecent={onHideRecent}
            />
          )}
          {validationError && <p className="form-error" role="alert">{validationError}</p>}
          <div className="modal-actions">
            {entry && !endOnly && <button type="button" className="delete-button" onClick={() => void onDelete(entry)}>Delete</button>}
            <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
            <button type="submit" className="primary-button">Save entry</button>
          </div>
        </form>
      </section>
    </div>
  )
}

export default App

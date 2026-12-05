import { TASK_TYPES, type Entry, type TaskType } from './model'

export interface PauseTransition {
  endedTask: Entry
  pausedEntry: Entry
}

export interface ResumeTransition {
  pausedEntry: Entry
  reopenedTask?: Entry
  resumedTask?: Entry
}

export function isPausableType(type: Entry['type']): type is TaskType {
  return (TASK_TYPES as readonly string[]).includes(type)
}

export function createPauseTransition(
  task: Entry,
  pausedId: string,
  taskGroupId: string,
  at: string,
  exactAt: number,
  date: string,
): PauseTransition {
  if (!isPausableType(task.type)) throw new Error('This entry type cannot be paused.')
  const endedTask: Entry = {
    ...task,
    taskGroupId,
    endAt: at,
    endedAtExact: exactAt,
    updatedAt: at,
  }
  const pausedEntry: Entry = {
    id: pausedId,
    kind: 'entry',
    date,
    startAt: at,
    endAt: null,
    type: 'Paused',
    withWho: task.withWho,
    forWhat: task.forWhat,
    taskGroupId,
    pausedType: task.type,
    startedAtExact: exactAt,
    createdAt: at,
    createdAtExact: exactAt,
    updatedAt: at,
    deleted: false,
  }
  return { endedTask, pausedEntry }
}

export function createResumeTransition(
  paused: Entry,
  previousTask: Entry | undefined,
  resumedId: string,
  at: string,
  exactAt: number,
  date: string,
): ResumeTransition {
  if (paused.type !== 'Paused' || !paused.taskGroupId || !paused.pausedType) {
    throw new Error('This paused entry is missing its task details.')
  }
  const isSameMinute = Date.parse(paused.startAt) === Date.parse(at)
  if (isSameMinute) {
    if (!previousTask || previousTask.taskGroupId !== paused.taskGroupId) {
      throw new Error('The task segment to resume could not be found.')
    }
    const reopenedTask: Entry = { ...previousTask, endAt: null, updatedAt: at, deleted: false }
    delete reopenedTask.endedAtExact
    return {
      pausedEntry: { ...paused, endAt: paused.startAt, endedAtExact: exactAt, updatedAt: at, deleted: true },
      reopenedTask,
    }
  }

  const resumedTask: Entry = {
    id: resumedId,
    kind: 'entry',
    date,
    startAt: at,
    endAt: null,
    type: paused.pausedType,
    withWho: paused.withWho,
    forWhat: paused.forWhat,
    taskGroupId: paused.taskGroupId,
    startedAtExact: exactAt,
    createdAt: at,
    createdAtExact: exactAt,
    updatedAt: at,
    deleted: false,
  }
  return {
    pausedEntry: { ...paused, endAt: at, endedAtExact: exactAt, updatedAt: at },
    resumedTask,
  }
}

export function stopPausedTransition(paused: Entry, at: string, exactAt: number): Entry {
  if (paused.type !== 'Paused') throw new Error('This entry is not paused.')
  const sameMinute = Date.parse(paused.startAt) === Date.parse(at)
  return {
    ...paused,
    endAt: sameMinute ? paused.startAt : at,
    endedAtExact: exactAt,
    updatedAt: at,
    deleted: sameMinute,
  }
}

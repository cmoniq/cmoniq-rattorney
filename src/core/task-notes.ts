import type { TaskNote } from "./work-model.js"

/**
 * The notes of a task after one more note was written.
 *
 * A note that repeats the last note of the task - the same kind and the same text - counts
 * on that last note instead of joining it: the count and the moment of the latest repeat say
 * how often the note was written, and a run that writes the same note a hundred times leaves
 * one note behind (SRQ-RAT-189).
 *
 * Only the last note is compared: a note that repeats an earlier note of the task is a new
 * note, because the note before it says something else.
 */
export function appendNote(notes: readonly TaskNote[], note: TaskNote): TaskNote[] {
  const last = notes[notes.length - 1]
  if (last && last.kind === note.kind && last.text === note.text) {
    return [
      ...notes.slice(0, -1),
      { ...last, count: (last.count ?? 1) + 1, lastRepeatAt: note.at },
    ]
  }
  return [...notes, note]
}

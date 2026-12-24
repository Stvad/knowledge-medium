import { ChangeScope, seedProperty, seedType } from '@/data/api'

/** Tags that mark a line as a record. By NAME rather than by page reference:
 *  a line that says plain `log` counts as well as one linking `[[log]]`, and
 *  the default has to protect records before anyone sets anything. */
export const recordTagsProp = seedProperty({
  seedKey: 'system:daily-notes/property/record-tags',
  revision: 1,
  name: 'dailyNotes:recordTags',
  preset: 'string-list',
  defaultValue: ['log'],
  changeScope: ChangeScope.UserPrefs,
})

/** Tags that may sit beside the date on a line that still holds only a date.
 *  Empty by default: without the tag here such a line is left alone, which is
 *  the harmless mistake. */
export const dateLineTagsProp = seedProperty({
  seedKey: 'system:daily-notes/property/date-line-tags',
  revision: 1,
  name: 'dailyNotes:dateLineTags',
  preset: 'string-list',
  defaultValue: [],
  changeScope: ChangeScope.UserPrefs,
})

export const dailyNotesPrefsType = seedType({
  seedKey: 'system:daily-notes/type/daily-notes-prefs',
  revision: 1,
  id: 'daily-notes-prefs',
  label: 'Daily notes',
  properties: [recordTagsProp, dateLineTagsProp],
})

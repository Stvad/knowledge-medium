import { ChangeScope, INFRASTRUCTURE_TYPE_DISPLAY, seedProperty, seedType } from '@/data/api'

export const RECURRING_EVENT_TYPE = 'recurring-event'
export const OCCURRENCE_TYPE = 'recurring-event:occurrence'

/** Text `parseRule` reads. Kept as typed when it can't. */
export const ruleProp = seedProperty({
  seedKey: 'system:recurring-events/property/rule',
  revision: 1,
  name: 'recurring-event:rule',
  preset: 'string',
  defaultValue: '',
  changeScope: ChangeScope.BlockDefault,
})

/** Days of warning before the event. Unset means no reminder. */
export const noticeDaysProp = seedProperty({
  seedKey: 'system:recurring-events/property/notice-days',
  revision: 1,
  name: 'recurring-event:notice-days',
  preset: 'optional-number',
  defaultValue: undefined,
  changeScope: ChangeScope.BlockDefault,
})

/** The day the app wrote in a line's text, at UTC midnight. Only lines the app
 *  maintains have it; one whose text now names another day was moved by hand. */
export const writtenDayProp = seedProperty({
  seedKey: 'system:recurring-events/property/written-day',
  revision: 1,
  name: 'recurring-event:written-day',
  preset: 'date',
  defaultValue: undefined,
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

export const recurringEventType = seedType({
  seedKey: 'system:recurring-events/type/recurring-event',
  revision: 1,
  id: RECURRING_EVENT_TYPE,
  label: 'Recurring event',
  description: 'Happens again and again on a date, like a birthday or a weekly call',
  properties: [ruleProp, noticeDaysProp],
})

/** One day an event falls on. It happens then and is never due. */
export const occurrenceType = seedType({
  seedKey: 'system:recurring-events/type/occurrence',
  revision: 1,
  id: OCCURRENCE_TYPE,
  label: 'Recurring event day',
  ...INFRASTRUCTURE_TYPE_DISPLAY,
  properties: [],
})

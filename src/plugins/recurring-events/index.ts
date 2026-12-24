import { definePropertyEditorOverride } from '@/data/api'
import { propertyEditorOverridesFacet } from '@/data/facets'
import type { AppExtension } from '@/facets/facet.js'
import { systemToggle } from '@/facets/togglable.js'
import { todoDataExtension } from '@/plugins/todo/dataExtension.js'
import { recurringEventsDataExtension } from './dataExtension.ts'
import { ruleEditorOverride } from './RuleEditor.tsx'
import { recurringEventsEffectContribution } from './schedule.ts'
import { noticeDaysProp } from './schema.ts'

const SOURCE = 'recurring-events'

const noticeDaysOverride = definePropertyEditorOverride(noticeDaysProp, {label: 'Days of notice'})

export const recurringEventsPlugin: AppExtension = systemToggle({
  id: 'system:recurring-events',
  name: 'Recurring events',
  description: 'Birthdays, renewals and weekly calls: writes each event’s next date, and a reminder ahead of it.',
}).of([
  recurringEventsDataExtension,
  // Reminders are todos, whether or not the Todo plugin is on.
  todoDataExtension,
  propertyEditorOverridesFacet.of(ruleEditorOverride, {source: SOURCE}),
  propertyEditorOverridesFacet.of(noticeDaysOverride, {source: SOURCE}),
  recurringEventsEffectContribution,
])

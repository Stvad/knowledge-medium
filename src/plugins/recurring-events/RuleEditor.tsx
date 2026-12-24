import { definePropertyEditorOverride, type PropertyEditorProps } from '@/data/api'
import { StringPropertyEditor } from '@/components/propertyEditors/defaults'
import { dailyNoteTitle, todayIso } from '@/plugins/daily-notes/dailyNotes.js'
import { nextOccurrence, parseRule } from './rule.ts'
import { ruleProp } from './schema.ts'

const EXAMPLES = 'yearly on Mar 12, monthly on 1, weekly on Wed, or every 6 weeks from 2026-03-02'

const hintFor = (text: string): string => {
  if (!text.trim()) return `For example: ${EXAMPLES}`
  const rule = parseRule(text)
  if (!rule) return `Can’t read this rule. Try ${EXAMPLES}`
  const next = nextOccurrence(rule, todayIso())
  return next ? `Next: ${dailyNoteTitle(next)}` : 'Never happens again'
}

export function RuleEditor(props: PropertyEditorProps<string>) {
  return (
    <div>
      <StringPropertyEditor {...props} onChange={next => props.onChange(String(next))}/>
      <div className="pb-1 text-xs text-muted-foreground">{hintFor(props.value ?? '')}</div>
    </div>
  )
}

export const ruleEditorOverride = definePropertyEditorOverride(ruleProp, {label: 'Rule', Editor: RuleEditor})

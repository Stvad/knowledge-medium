import { useState } from 'react'
import { EARLIEST_SINCE, isUsableSince } from './schema.ts'

interface SinceFieldProps {
  since: string
  today: string
  disabled: boolean
  onChange: (since: string) => void
}

/** The first day shown. Keeps what is being typed until it makes a usable day:
 *  a date input reports `0002-03-15` on the way to a year, and putting the old
 *  value back would wipe the digits typed so far. */
export const SinceField = ({since, today, disabled, onChange}: SinceFieldProps) => {
  const [draft, setDraft] = useState<string | null>(null)
  return (
    <label className="flex items-center gap-1 text-xs text-muted-foreground">
      since
      <input
        type="date"
        value={draft ?? since}
        min={EARLIEST_SINCE}
        max={today}
        disabled={disabled}
        className="rounded-sm border border-border bg-transparent px-1 text-xs"
        onChange={({target: {value}}) => {
          setDraft(value)
          if (isUsableSince(value)) onChange(value)
        }}
        onBlur={() => setDraft(null)}
      />
    </label>
  )
}

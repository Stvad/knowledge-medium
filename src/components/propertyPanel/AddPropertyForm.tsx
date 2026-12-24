/** AddPropertyForm — the panel's "add a field" entry point. Wraps the
 *  shared PropertyPicker with the panel's row layout (3-column grid),
 *  the +Field toggle button, and the focus-after-add bridge. The form
 *  either adopts an existing schema or asks UserSchemasService.addSchema
 *  to create a new one (default preset: 'ref') before the caller shows
 *  an unset row for the property. */

import { useCallback, useState } from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { focusPropertyRowByNameWhenReady } from '@/utils/propertyNavigation.js'
import type { AnyPropertySchema } from '@/data/api'
import type { Block } from '@/data/block'
import { PROPERTY_ROW_GRID_STYLE } from './layout'
import {
  PropertyPicker,
  type AddPropertyArgs,
  type ConfigureNewSchemaArgs,
} from './PropertyPicker'

export type { AddPropertyArgs, ConfigureNewSchemaArgs }

export function AddPropertyForm({
  block,
  onAdd,
  onConfigureNewSchema,
}: {
  block: Block
  onAdd: (args: AddPropertyArgs) => void | Promise<void>
  /** Glyph-click handler — see PropertyPicker. */
  onConfigureNewSchema: (
    args: ConfigureNewSchemaArgs,
  ) => Promise<AnyPropertySchema | undefined>
}) {
  const blockId = block.id
  const [open, setOpen] = useState(false)

  const handleAdd = useCallback(async (args: AddPropertyArgs) => {
    await onAdd(args)
    setOpen(false)
    focusPropertyRowByNameWhenReady(blockId, args.name)
  }, [blockId, onAdd])

  if (!open) {
    return (
      <Button
        variant="ghost"
        size="sm"
        className="h-7 w-fit gap-1 px-1.5 text-xs text-muted-foreground hover:text-foreground"
        title="Add field"
        onClick={() => setOpen(true)}
      >
        <Plus className="h-3.5 w-3.5" />
        Field
      </Button>
    )
  }

  return (
    <div
      className="grid items-center gap-2 border-b border-border/40 py-0.5 text-sm"
      style={PROPERTY_ROW_GRID_STYLE}
    >
      <PropertyPicker
        onAdd={handleAdd}
        onConfigureNewSchema={onConfigureNewSchema}
        autoFocus
        onEscape={() => setOpen(false)}
        block={block}
      />
      <PropertyEmptyValue />
      <div />
    </div>
  )
}

function PropertyEmptyValue() {
  return (
    <div className="min-w-0">
      <div className="h-7 truncate py-1 text-sm text-muted-foreground/55">
        Empty
      </div>
    </div>
  )
}

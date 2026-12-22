/** The interactive half of the tutorial: what a step and a lesson draw beyond
 *  an ordinary todo and an ordinary block. */
import { useCallback, useEffect, useRef } from 'react'
import type { BlockData } from '@/data/api'
import type { Block } from '@/data/block.js'
import { hasBlockType, isCollapsedProp } from '@/data/properties'
import { Button } from '@/components/ui/button.js'
import { Kbd } from '@/components/ui/kbd.js'
import type {
  BlockBelowContentContribution,
  BlockChildrenFooterContribution,
  BlockGutterItem,
  BlockGutterItemContribution,
} from '@/extensions/blockInteraction.js'
import { useBlockQuery, useHandle, useProperty, useWorkspaceId } from '@/hooks/block.js'
import { useIsReadOnly } from '@/hooks/useIsReadOnly.js'
import { statusProp } from '@/plugins/todo/schema'
import { getActionKeyHint } from '@/shortcuts/actionKeyHints.js'
import { useEffectiveActions } from '@/shortcuts/useActionDiscovery.js'
import type { BlockRenderer } from '@/types.js'
import { usePointerCoarse } from '@/utils/react.js'
import { stepById, type Practice, type StepCheck, type TutorialStep } from './lessons.ts'
import { LESSON_TYPE, PRACTICE_TYPE, practiceProp, STEP_TYPE, stepIdProp } from './schema.ts'

/** Ticks the step when its check starts to hold, and on mount if it already
 *  does: a step off screen (folded, or on a page the learner left) has no
 *  watcher. It never unticks, and ticking follows the check rather than the
 *  status, so a box the learner clears by hand stays clear. */
const StepWatcher = ({step, practiceId, met}: {step: Block; practiceId: string; met: StepCheck['met']}) => {
  const readOnly = useIsReadOnly(step.repo)
  const select = useCallback((rows: Parameters<typeof met>[0] | undefined) => rows !== undefined && met(rows), [met])
  const holds = useHandle(step.repo.query.subtree({id: practiceId, propertyChildren: 'none'}), {selector: select})
  useEffect(() => {
    if (!holds || readOnly || step.peekProperty(statusProp) === 'done') return
    // Any undoable write empties the redo stack, so a tick made while the
    // learner is redoing would throw away the rest of their text.
    if (step.repo.undoManager.peekRedo(statusProp.changeScope)) return
    void step.set(statusProp, 'done')
  }, [holds, readOnly, step])
  return null
}

/** The compact glyphs `formatChord` prints, spelled as the keyboard prints them
 *  for someone who has not met them yet. */
const KEY_NAMES: Record<string, string> = {'⏎': 'Enter', '⇥': 'Tab', '⇧': 'Shift ', '⌃': 'Control '}
const spelled = (hint: string): string => [...hint].map(glyph => KEY_NAMES[glyph] ?? glyph).join('')

const PracticeWatcher = ({step, practice, met}: {step: Block; practice: Practice; met: StepCheck['met']}) => {
  const workspaceId = useWorkspaceId(step)
  // Newest first: a list kept from an earlier run of the tutorial still has its
  // role. Not looked up by page, since the learner may move it.
  const [row] = useBlockQuery({
    workspaceId, types: [PRACTICE_TYPE], where: {[practiceProp.name]: practice}, order: 'created-desc',
  })
  return row ? <StepWatcher step={step} practiceId={row.id} met={met}/> : null
}

const StepHint = ({step}: {step: TutorialStep}) => {
  const actions = useEffectiveActions()
  const coarse = usePointerCoarse()
  if (coarse) {
    return step.touch ? <p className="text-xs text-muted-foreground">{step.touch}</p> : null
  }
  const keys = (step.keys ?? []).flatMap(({label, context, action}) => {
    const hint = getActionKeyHint(actions, context, action)
    return hint ? [{label, hint}] : []
  })
  if (keys.length === 0) return null
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
      {keys.map(({label, hint}) => (
        <span key={label} className="inline-flex items-center gap-1.5">{label} <Kbd>{spelled(hint)}</Kbd></span>
      ))}
    </div>
  )
}

export const TutorialStepExtras: BlockRenderer = ({block}) => {
  const [id] = useProperty(block, stepIdProp)
  const step = stepById(id)
  if (!step) return null
  return (
    <div className="pb-1 pl-6">
      {step.check && <PracticeWatcher step={block} practice={step.check.watches} met={step.check.met}/>}
      <StepHint step={step}/>
    </div>
  )
}

interface Progress { done: number; total: number }

const lessonProgress = (children: readonly BlockData[] | undefined): Progress => {
  const steps = (children ?? []).filter(row => hasBlockType(row, STEP_TYPE))
  return {done: steps.filter(row => row.properties[statusProp.name] === 'done').length, total: steps.length}
}

const useLessonProgress = (lesson: Block): Progress =>
  useHandle(lesson.repo.query.children({id: lesson.id, propertyChildren: 'none'}), {selector: lessonProgress})

export const LessonCount: BlockRenderer = ({block}) => {
  const {done, total} = useLessonProgress(block)
  if (total === 0) return null
  return (
    <span className="select-none text-xs tabular-nums text-muted-foreground" aria-label={`${done} of ${total} steps done`}>
      {done === total ? '✓ done' : `${done} / ${total}`}
    </span>
  )
}

/** Folds the finished lesson and unfolds the next one, in one undo step. */
export const openNextLesson = async (lesson: Block, nextId: string): Promise<void> => {
  await lesson.repo.tx(async tx => {
    await tx.setProperty(lesson.id, isCollapsedProp, true)
    await tx.setProperty(nextId, isCollapsedProp, false)
  }, {scope: isCollapsedProp.changeScope, description: 'open next lesson'})
}

export const LessonFooter: BlockRenderer = ({block}) => {
  const {done, total} = useLessonProgress(block)
  const parentId = useHandle(block, {selector: row => row?.parentId ?? null})
  const [folded] = useProperty(block, isCollapsedProp)
  if (folded || total === 0 || done < total || !parentId) return null
  return <NextLesson lesson={block} parentId={parentId}/>
}

const NextLesson = ({lesson, parentId}: {lesson: Block; parentId: string}) => {
  const ref = useRef<HTMLDivElement>(null)
  const next = useHandle(lesson.repo.query.children({id: parentId, propertyChildren: 'none'}), {
    selector: siblings => {
      const row = siblings?.[siblings.findIndex(sibling => sibling.id === lesson.id) + 1]
      return row ? {id: row.id, content: row.content} : null
    },
  })
  const readOnly = useIsReadOnly(lesson.repo)
  if (!next || readOnly) return null

  const open = async () => {
    // The lessons' own container, so a second panel on this page stays put.
    const siblings = ref.current?.closest(`[data-block-id="${lesson.id}"]`)?.parentElement
    await openNextLesson(lesson, next.id)
    // After React has drawn the fold, which moves the next lesson up the page.
    requestAnimationFrame(() => {
      siblings?.querySelector(`[data-block-id="${next.id}"]`)?.scrollIntoView({block: 'start', behavior: 'smooth'})
    })
  }
  return (
    <div ref={ref} className="my-2 flex items-center gap-3 pl-6">
      <Button type="button" size="sm" onClick={() => void open()}>Continue: {next.content}</Button>
    </div>
  )
}

const lessonCount: BlockGutterItem = {corner: 'top-right', component: LessonCount}

export const stepExtrasContribution: BlockBelowContentContribution = ctx =>
  ctx.types.includes(STEP_TYPE) ? TutorialStepExtras : null

export const lessonCountContribution: BlockGutterItemContribution = ctx =>
  ctx.types.includes(LESSON_TYPE) ? lessonCount : null

export const lessonFooterContribution: BlockChildrenFooterContribution = ctx =>
  ctx.types.includes(LESSON_TYPE) ? LessonFooter : null

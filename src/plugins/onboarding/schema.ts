/** What the interactive tutorial stores. A lesson is a block tagged
 *  {@link LESSON_TYPE}; its {@link STEP_TYPE} children are the steps, which are
 *  also ordinary todos, so "done" is the todo's own status and a step can always
 *  be ticked by hand. */
import { ChangeScope, INFRASTRUCTURE_TYPE_DISPLAY, seedProperty, seedType } from '@/data/api'

export const LESSON_TYPE = 'tutorial:lesson'
export const STEP_TYPE = 'tutorial:step'

/** Which entry of `STEPS` (`lessons.ts`) this block is. */
export const stepIdProp = seedProperty({
  seedKey: 'system:onboarding/property/step-id',
  revision: 1,
  name: 'tutorial:stepId',
  preset: 'string',
  defaultValue: '',
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

/** The block whose subtree the step's check looks at. */
export const stepWatchesProp = seedProperty({
  seedKey: 'system:onboarding/property/step-watches',
  revision: 1,
  name: 'tutorial:watches',
  preset: 'optional-ref',
  defaultValue: undefined,
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

export const lessonType = seedType({
  seedKey: 'system:onboarding/type/lesson',
  revision: 1,
  id: LESSON_TYPE,
  label: 'Tutorial lesson',
  ...INFRASTRUCTURE_TYPE_DISPLAY,
})

export const stepType = seedType({
  seedKey: 'system:onboarding/type/step',
  revision: 1,
  id: STEP_TYPE,
  label: 'Tutorial step',
  ...INFRASTRUCTURE_TYPE_DISPLAY,
  properties: [stepIdProp, stepWatchesProp],
})

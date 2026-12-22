/** What the interactive tutorial stores. A lesson is a block tagged
 *  {@link LESSON_TYPE}; its {@link STEP_TYPE} children are the steps, which are
 *  also ordinary todos, so "done" is the todo's own status and a step can always
 *  be ticked by hand. The blocks a learner works on are tagged
 *  {@link PRACTICE_TYPE}. */
import { ChangeScope, INFRASTRUCTURE_TYPE_DISPLAY, seedProperty, seedType } from '@/data/api'

export const LESSON_TYPE = 'tutorial:lesson'
export const STEP_TYPE = 'tutorial:step'
export const PRACTICE_TYPE = 'tutorial:practice'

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

/** Which practice block this is (`Practice` in `lessons.ts`). Steps find theirs
 *  by this role. A pointer from every step would do too, but each one would
 *  show up among the learner's own references to the list. */
export const practiceProp = seedProperty({
  seedKey: 'system:onboarding/property/practice',
  revision: 1,
  name: 'tutorial:practice',
  preset: 'string',
  defaultValue: '',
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
  properties: [stepIdProp],
})

export const practiceType = seedType({
  seedKey: 'system:onboarding/type/practice',
  revision: 1,
  id: PRACTICE_TYPE,
  label: 'Tutorial practice block',
  ...INFRASTRUCTURE_TYPE_DISPLAY,
  properties: [practiceProp],
})

import {createKeyedToggleSet} from '@/utils/toggleStore.js'

/** Extensions an approval is running for, from the click to the approval write. Surfaces
 *  that nag about a pending approval step aside meanwhile. */
export const extensionsUnderReview = createKeyedToggleSet('extensionsUnderReview')

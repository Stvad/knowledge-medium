/** The horizontal clip of a scroller that hosts block rows. It goes on a
 *  wrapper ABOVE the rows, once, never on a row or on anything inside one: a
 *  one-axis clip there makes WebKit before the fix for its bug 295662 give
 *  every row that is a compositing layer a viewport-sized backing store, which
 *  kills a long page on iOS. `overflow-x: hidden` instead would make the
 *  wrapper a second scroll container. A box with definite bounds (a table
 *  cell) clips both axes instead. */
export const ROW_HOST_X_CLIP_CLASS = 'overflow-x-clip'

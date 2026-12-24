import { createContext } from 'react'

/** Which controls a pane offers, declared by the layout that holds it.
 *
 *  Its own context, not fields of the block context: these change as OTHER
 *  panes open and close, and a changed block context remounts every row
 *  under it. */
export interface PanelControls {
  canClose: boolean
  /** Whether maximizing this pane would do anything: false with a single pane
   *  (nothing to hide) and on mobile (`LayoutRenderer` already renders one pane
   *  at a time and ignores `panelMaximizedProp` there). */
  canMaximize: boolean
}

export const PanelControlsContext = createContext<PanelControls>({canClose: false, canMaximize: false})

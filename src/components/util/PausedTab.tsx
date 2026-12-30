import { useEffect } from 'react'

/** What a tab shows while paused (`@/utils/hiddenTabPause`). It is hidden by
 *  then, so this is seen only for the moment the reload takes. */
export const PausedTab = ({reload = () => window.location.reload()}: {reload?: () => void}) => {
  useEffect(() => {
    const resumeWhenVisible = () => {
      if (document.visibilityState === 'visible') reload()
    }
    document.addEventListener('visibilitychange', resumeWhenVisible)
    // The tab may have been shown between this page's boot and this effect.
    resumeWhenVisible()
    return () => document.removeEventListener('visibilitychange', resumeWhenVisible)
  }, [reload])
  return <div>Paused while you use another tab. Reopening…</div>
}

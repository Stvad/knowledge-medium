import { useEffect, useState } from 'react'

/** Past the next click of a double click, or of a click aimed at where a dialog opens. */
const ARM_DELAY_MS = 500

/** False until a confirm button may be clicked: a click already in flight when a
 *  consent dialog opens must not land on its confirm. */
export const useArmedAfterDelay = (): boolean => {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), ARM_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])
  return armed
}

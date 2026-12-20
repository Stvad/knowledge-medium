import {describe, expect, it} from 'vitest'
import {createDeliveryDedup} from '../src/deliveryDedup'

describe('delivery dedup', () => {
  it('claims an id once, so a retry during a slow dispatch is recognised', () => {
    const dedup = createDeliveryDedup()
    expect(dedup.claim('e-1')).toBe('dispatch')
    expect(dedup.claim('e-1')).not.toBe('dispatch')
  })

  it('separates "the session has it" from "someone tried"', () => {
    // The distinction is the whole point. A sender told `duplicate` treats
    // its delivery as done — a query sender then advances its cursor past
    // rows nothing ever ran, with no block left for a sweep to find.
    const dedup = createDeliveryDedup()
    dedup.claim('e-1')
    expect(dedup.claim('e-1')).toBe('unconfirmed')   // still in flight
    dedup.confirm('e-1')
    expect(dedup.claim('e-1')).toBe('delivered')     // now it is a true duplicate
  })

  it('lets a retry through once a failed dispatch releases its claim', () => {
    const dedup = createDeliveryDedup()
    dedup.claim('e-1')
    dedup.release('e-1')
    expect(dedup.claim('e-1')).toBe('dispatch')
  })

  it('lets an unidentified event through rather than collapsing them all', () => {
    const dedup = createDeliveryDedup()
    expect(dedup.claim(undefined)).toBe('dispatch')
    expect(dedup.claim(undefined)).toBe('dispatch')
  })

  const delivered = (dedup: ReturnType<typeof createDeliveryDedup>, id: string) => {
    dedup.claim(id)
    dedup.confirm(id)
  }

  it('restarts a delivery\'s window when it is CONFIRMED, not when claimed', () => {
    // `Map.set` on an existing key leaves the key where it was, so a claim
    // confirmed after others would be evicted first — and its retry, if the
    // ack was lost, runs the work again.
    const dedup = createDeliveryDedup(2)
    dedup.claim('slow')                 // claimed first, confirmed last
    delivered(dedup, 'a')
    dedup.confirm('slow')
    delivered(dedup, 'c')               // evicts the oldest confirmed, 'a'
    expect(dedup.claim('slow')).toBe('delivered')
    expect(dedup.claim('a')).toBe('dispatch')
  })

  it('bounds what it remembers, oldest confirmed delivery first', () => {
    const dedup = createDeliveryDedup(2)
    for (const id of ['a', 'b', 'c']) delivered(dedup, id)
    expect(dedup.size).toBe(2)
    expect(dedup.claim('a')).toBe('dispatch')       // forgotten, claimable again
    expect(dedup.claim('c')).toBe('delivered')
  })

  it('never evicts a claim still in flight', () => {
    // Its retry would dispatch the work a second time while the first may still land.
    const dedup = createDeliveryDedup(2)
    dedup.claim('pending')
    for (const id of ['a', 'b', 'c']) delivered(dedup, id)
    expect(dedup.claim('pending')).toBe('unconfirmed')
  })
})

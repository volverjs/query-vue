import type { Ref } from 'vue'
import type { AnyKey, StoreRepositoryHash } from './types'

// Query status follows the latest attempt. Each normalized item instead follows
// the latest successful operation on that key, including reloads and deletions.
export function createItemOrder() {
    let sequence = 0
    const active = new WeakMap<StoreRepositoryHash, number>()
    const confirmed = new Map<unknown, number>()
    let pending = 0
    const begin = (owner: StoreRepositoryHash) => {
        active.set(owner, ++sequence)
        pending++
    }
    const finish = (owner: StoreRepositoryHash) => {
        if (active.delete(owner)) {
            pending--
        }
        if (pending === 0) {
            confirmed.clear()
        }
    }
    const current = (owner: StoreRepositoryHash, key: unknown) =>
        (active.get(owner) ?? -1) >= (confirmed.get(key) ?? 0)
    const claim = (owner: StoreRepositoryHash, key: unknown) => {
        if (!current(owner, key)) {
            return false
        }
        if (pending > 1) {
            confirmed.set(key, active.get(owner)!)
        }
        return true
    }
    return { begin, finish, current, claim }
}

type DraftBatch = {
    latest: number
    pending: number
    identity?: { order: number, source: unknown, key: AnyKey }
}

// A server-assigned key belongs to the submitted object, not to every object
// that might later occupy its ref. Never merge an older response body into edits.
export function createDraftOrder<T>() {
    const batches = new WeakMap<Ref, DraftBatch>()
    return (draft: Ref, source: unknown, sync: (data: T[]) => void, reconcile: (key: AnyKey) => void) => {
        const batch: DraftBatch = batches.get(draft) ?? { latest: 0, pending: 0 }
        batches.set(draft, batch)
        const order = ++batch.latest
        batch.pending++
        return (data?: T[], createdKey?: AnyKey) => {
            if (batches.get(draft) !== batch) {
                return
            }
            batch.pending--
            if (order === batch.latest && data) {
                batches.delete(draft)
                sync(data)
                return
            }
            if (createdKey !== undefined && order > (batch.identity?.order ?? 0)) {
                batch.identity = { order, source, key: createdKey }
            }
            if (batch.pending > 0) {
                return
            }
            batches.delete(draft)
            const identity = batch.identity
            if (identity && draft.value === identity.source) {
                reconcile(identity.key)
            }
        }
    }
}

import type { Ref } from 'vue'
import type { AnyKey, StoreRepositoryHash } from './types'
import { getCurrentScope, watch } from 'vue'

type Confirmation<T> = { revision: number, row: T | undefined }

// Query status follows the latest attempt. Normalized rows follow the latest
// successful operation on each key, even if its query was swept in the meantime.
export function createItemOrder<T>() {
    let sequence = 0
    const revisions = new WeakMap<StoreRepositoryHash, number>()
    const pending = new Set<number>()
    const confirmed = new Map<unknown, Confirmation<T>>()
    let oldest: number | undefined

    const begin = (owner: StoreRepositoryHash) => {
        const revision = ++sequence
        revisions.set(owner, revision)
        pending.add(revision)
        oldest ??= revision
    }
    const finish = (owner: StoreRepositoryHash) => {
        const revision = revisions.get(owner)
        if (revision === undefined) {
            return
        }
        revisions.delete(owner)
        pending.delete(revision)
        if (oldest !== revision) {
            return
        }
        oldest = pending.values().next().value
        if (oldest === undefined) {
            confirmed.clear()
            return
        }
        // A busy store may never become idle. Drop rows as soon as no older
        // response could need them, rather than waiting for every request.
        for (const [key, version] of confirmed) {
            if (version.revision <= oldest) {
                confirmed.delete(key)
            }
        }
    }
    const newer = (owner: StoreRepositoryHash, key: unknown) => {
        const version = confirmed.get(key)
        return version && version.revision > (revisions.get(owner) ?? -1) ? version : undefined
    }
    const claim = (owner: StoreRepositoryHash, key: unknown, row: T | undefined) => {
        const revision = revisions.get(owner)
        if (revision === undefined || newer(owner, key)) {
            return false
        }
        if (oldest !== revision) {
            confirmed.set(key, { revision, row })
        }
        return true
    }
    return { begin, finish, newer, claim }
}

type DraftBatch = {
    latest: number
    pending: number
    stop?: () => void
    identity?: { order: number, source: unknown, key: AnyKey }
}

function trackDraft(draft: Ref) {
    const scope = getCurrentScope()
    const target = draft.value
    let edited = false
    const stop = watch(draft, () => {
        edited = true
    }, { deep: true, flush: 'sync', once: true })
    // Once the scope stops, Vue can no longer report edits made by another editor.
    const unchanged = () => !edited && scope?.active !== false && draft.value === target
    return { stop, unchanged }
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
        batch.stop?.()
        const { stop, unchanged } = trackDraft(draft)
        batch.stop = stop
        return (data?: T[], createdKey?: AnyKey) => {
            if (batches.get(draft) !== batch) {
                return
            }
            batch.pending--
            if (order === batch.latest) {
                batch.stop?.()
                batch.stop = undefined
            }
            if (order === batch.latest && data) {
                batches.delete(draft)
                if (unchanged()) {
                    sync(data)
                }
                else if (createdKey !== undefined && draft.value === source) {
                    reconcile(createdKey)
                }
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

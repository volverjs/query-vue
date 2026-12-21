import type { Ref } from 'vue'
import type { AnyKey, StoreRepositoryHash } from './types'
import { effectScope, getCurrentScope, toRaw, watch } from 'vue'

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
    return { begin, finish, newer, claim, has: (key: unknown) => confirmed.has(key) }
}

type DraftBatch = {
    latest: number
    pending: number
    stop?: () => void
    identities: WeakMap<object, { order: number, key: AnyKey, reconcile: (key: AnyKey) => void }>
}

function trackDraft(draft: Ref) {
    const owner = getCurrentScope()
    const target = draft.value
    let edited = false
    // The editor can pause while another component continues editing the ref.
    // This one-shot observer belongs to the request, not the editor's lifecycle.
    const scope = effectScope(true)
    scope.run(() => watch(draft, () => {
        edited = true
    }, { deep: true, flush: 'sync', once: true }))
    const unchanged = () => !edited && owner?.active !== false && draft.value === target
    return { stop: () => scope.stop(), unchanged }
}

function restoreIdentity(batch: DraftBatch, draft: Ref) {
    const identity = batch.identities.get(toRaw(draft.value))
    if (identity) {
        identity.reconcile(identity.key)
    }
}

// Response bodies compete for the ref, but generated IDs belong to individual
// records. A form may switch from A to B and back while both are being saved.
export function createDraftOrder<T>() {
    const batches = new WeakMap<Ref, DraftBatch>()
    return (draft: Ref, source: object, sync: (data: T[]) => void, reconcile: (key: AnyKey) => void) => {
        const batch: DraftBatch = batches.get(draft) ?? { latest: 0, pending: 0, identities: new WeakMap() }
        batches.set(draft, batch)
        const record = toRaw(source)
        const order = ++batch.latest
        batch.pending++
        batch.stop?.()
        const { stop, unchanged } = trackDraft(draft)
        batch.stop = stop
        return (data?: T[], createdKey?: AnyKey) => {
            batch.pending--
            const latest = order === batch.latest
            if (latest) {
                stop()
                batch.stop = undefined
            }
            if (!batch.pending) {
                batches.delete(draft)
            }
            if (createdKey !== undefined && order > (batch.identities.get(record)?.order ?? 0)) {
                batch.identities.set(record, { order, key: createdKey, reconcile })
            }
            if (latest && data && unchanged()) {
                sync(data)
            }
            else if (!batch.pending || (latest && data && toRaw(draft.value) === record)) {
                restoreIdentity(batch, draft)
            }
        }
    }
}

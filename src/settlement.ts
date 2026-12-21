import type { Ref } from 'vue'
import type { AnyKey, StoreRepositoryHash } from './types'
import { effectScope, toRaw, watch } from 'vue'

type Confirmation<T> = { revision: number, row: T | undefined }
type Attempt = { revision: number, removed?: AnyKey[] }

// A DELETE can only touch its own keys. It needs to know if a newer operation
// succeeded on those keys, but never needs to keep the response bodies alive.
function trackRemovals() {
    const keys = new Map<AnyKey, { pending: number, latest: number }>()
    const begin = (selection: AnyKey[]) => {
        for (const key of selection) {
            const state = keys.get(key) ?? { pending: 0, latest: 0 }
            state.pending++
            keys.set(key, state)
        }
    }
    const finish = (selection: AnyKey[]) => {
        for (const key of selection) {
            const state = keys.get(key)!
            state.pending--
            if (!state.pending) {
                keys.delete(key)
            }
        }
    }
    const claim = (key: AnyKey, revision: number) => {
        const state = keys.get(key)
        if (!state) {
            return true
        }
        if (state.latest > revision) {
            return false
        }
        state.latest = revision
        return true
    }
    return { begin, finish, claim }
}

// Query status follows the latest attempt. Normalized rows follow the latest
// successful operation on each key, even if its query was swept in the meantime.
export function createItemOrder<T>() {
    let sequence = 0
    const attempts = new WeakMap<StoreRepositoryHash, Attempt>()
    const pending = new Set<number>()
    const confirmed = new Map<unknown, Confirmation<T>>()
    const removals = trackRemovals()
    let oldest: number | undefined

    const begin = (owner: StoreRepositoryHash, removed?: AnyKey[]) => {
        const revision = ++sequence
        attempts.set(owner, { revision, removed })
        if (removed) {
            removals.begin(removed)
            return
        }
        pending.add(revision)
        oldest ??= revision
    }
    const finish = (owner: StoreRepositoryHash) => {
        const attempt = attempts.get(owner)
        if (!attempt) {
            return
        }
        attempts.delete(owner)
        const { revision, removed } = attempt
        if (removed) {
            removals.finish(removed)
            return
        }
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
        return version && version.revision > (attempts.get(owner)?.revision ?? -1) ? version : undefined
    }
    const claim = (owner: StoreRepositoryHash, key: AnyKey, row: T | undefined) => {
        const revision = attempts.get(owner)?.revision
        if (revision === undefined || newer(owner, key) || !removals.claim(key, revision)) {
            return false
        }
        if (oldest !== undefined && oldest < revision) {
            confirmed.set(key, { revision, row })
        }
        return true
    }
    return { begin, finish, newer, claim, has: (key: unknown) => confirmed.has(key) }
}

// A parent may copy an emitted v-model value before passing it back. Compare
// ordinary data only; custom objects have their own equality semantics.
export function isModelEcho(previous: unknown, incoming: unknown, seen = new WeakMap<object, object>()): boolean {
    const a = toRaw(previous)
    const b = toRaw(incoming)
    if (Object.is(a, b)) {
        return true
    }
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
        return false
    }
    if (seen.has(a)) {
        return seen.get(a) === b
    }
    const prototype = Object.getPrototypeOf(a)
    if (prototype !== Object.getPrototypeOf(b) || (prototype !== Object.prototype && prototype !== null && !Array.isArray(a))) {
        return false
    }
    seen.set(a, b)
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every(key =>
        Object.hasOwn(b, key) && isModelEcho(Reflect.get(a, key), Reflect.get(b, key), seen),
    )
}

type DraftRecord = {
    latest: number
    pending: number
    stop?: () => void
    identity?: { order: number, key: AnyKey }
}

// Resetting a form may leave defaults (for example quantity: 1) untouched.
// A new object remains the unambiguous signal for switching to another record.
function trackClear(source: object) {
    const fields = Object.entries(source)
    return () => {
        let cleared = false
        for (const [name, initial] of fields) {
            const current = Reflect.get(source, name)
            if (Object.is(current, initial)) {
                continue
            }
            if (current != null && current !== '' && !(Array.isArray(current) && !current.length)) {
                return false
            }
            cleared = true
        }
        return cleared
    }
}

// Vue can register effects before a throwing accessor interrupts traversal.
// Dispose the partial registration and skip only the optional observation.
export function observeDraft(register: () => void, detached = false) {
    const scope = effectScope(detached)
    try {
        scope.run(register)
        return () => scope.stop()
    }
    catch {
        scope.stop()
        return undefined
    }
}

function trackDraft(draft: Ref) {
    const target = draft.value
    const source = target && typeof target === 'object' ? toRaw(target) : draft
    let cleared: (() => boolean) | undefined
    let edited = false
    // An editor can pause while another component continues editing the ref.
    const stop = observeDraft(() => {
        cleared = source === draft || Array.isArray(source) ? undefined : trackClear(source)
        watch(draft, () => {
            edited = true
        }, { deep: true, flush: 'sync', once: true })
    }, true)
    const unchanged = () => !edited && draft.value === target
    return stop && { source, cleared, stop, unchanged }
}

function rememberKey(record: DraftRecord, order: number, key?: AnyKey) {
    if (key !== undefined && order > (record.identity?.order ?? 0)) {
        record.identity = { order, key }
    }
}

function restoreKey(record: DraftRecord, cleared: (() => boolean) | undefined, reconcile: (key: AnyKey) => boolean) {
    const identity = record.identity
    if (identity && (cleared?.() || !reconcile(identity.key))) {
        record.identity = undefined
    }
}

// Both the ref and the object matter: a form can switch records, and two
// editors can share a source object without sharing their write-back policy.
export function createDraftOrder<T>() {
    const drafts = new WeakMap<Ref, WeakMap<object, DraftRecord>>()
    const keyFor = (draft: Ref) => {
        const record = drafts.get(draft)?.get(toRaw(draft.value))
        return record?.pending === 0 ? record.identity?.key : undefined
    }
    const begin = (draft: Ref, sync: (data: T[]) => void, reconcile: (key: AnyKey) => boolean) => {
        const tracking = trackDraft(draft)
        if (!tracking) {
            return undefined
        }
        const { source, cleared, stop, unchanged } = tracking
        const records = drafts.get(draft) ?? new WeakMap<object, DraftRecord>()
        drafts.set(draft, records)
        const record: DraftRecord = records.get(source) ?? { latest: 0, pending: 0 }
        records.set(source, record)
        const order = ++record.latest
        record.pending++
        record.stop?.()
        record.stop = stop
        return (data?: T[], createdKey?: AnyKey) => {
            record.pending--
            const latest = order === record.latest
            if (latest) {
                stop()
                record.stop = undefined
            }
            rememberKey(record, order, createdKey)
            try {
                if (latest && data && unchanged()) {
                    sync(data)
                    return
                }
                const settled = !record.pending || (latest && data)
                if (settled && toRaw(draft.value) === source) {
                    restoreKey(record, cleared, reconcile)
                }
            }
            catch {
                // The repository already settled. A throwing model setter cannot
                // invalidate its result or the state visible to other consumers.
            }
        }
    }
    return { begin, keyFor }
}

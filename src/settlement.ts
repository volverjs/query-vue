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

function enumerableKeys(value: object) {
    return Reflect.ownKeys(value).filter(key => Object.prototype.propertyIsEnumerable.call(value, key))
}

function bytes(value: object) {
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    }
    return value instanceof ArrayBuffer ? new Uint8Array(value) : undefined
}

function sameNativeValue(a: object, b: object) {
    const left = bytes(a)
    if (left) {
        const right = bytes(b)
        return left.length === right?.length && left.every((value, i) => value === right[i])
    }
    if (a instanceof RegExp && b instanceof RegExp) {
        return a.source === b.source && a.flags === b.flags
    }
    if (a instanceof URL && b instanceof URL) {
        return a.href === b.href
    }
    if (a instanceof URLSearchParams && b instanceof URLSearchParams) {
        return a.toString() === b.toString()
    }
    if (typeof Headers !== 'undefined' && a instanceof Headers && b instanceof Headers) {
        const keys = Array.from(a.keys())
        return keys.length === Array.from(b.keys()).length && keys.every(key => a.get(key) === b.get(key))
    }
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
}

type Comparison = { pairs: WeakMap<object, object>, matched: WeakSet<object> }

function sameValue(previous: unknown, incoming: unknown, seen: Comparison): boolean {
    const a = toRaw(previous)
    const b = toRaw(incoming)
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
        return Object.is(a, b)
    }
    // Two distinct nodes must not match the same node in the other graph.
    if (seen.pairs.has(a) || seen.matched.has(b)) {
        return seen.pairs.get(a) === b
    }
    seen.pairs.set(a, b)
    seen.matched.add(b)
    if (a === b) {
        return true
    }
    const prototype = Object.getPrototypeOf(a)
    if (prototype !== Object.getPrototypeOf(b)) {
        return false
    }
    // Adapters can use iteration order when building a destination. Register
    // the collection before descending so self-references also compare safely.
    if (a instanceof Map && b instanceof Map) {
        return a.size === b.size && sameValue([...a], [...b], seen)
    }
    if (a instanceof Set && b instanceof Set) {
        return a.size === b.size && sameValue([...a], [...b], seen)
    }
    if (prototype === Object.prototype || prototype === null || Array.isArray(a)) {
        return sameFields(a, b, seen)
    }
    return sameNativeValue(a, b)
}

function sameFields(a: object, b: object, seen: Comparison) {
    if (Array.isArray(a) && (!Array.isArray(b) || a.length !== b.length)) {
        return false
    }
    const keys = enumerableKeys(a)
    return keys.length === enumerableKeys(b).length && keys.every(key =>
        Object.prototype.propertyIsEnumerable.call(b, key) && sameValue(Reflect.get(a, key), Reflect.get(b, key), seen),
    )
}

// A comparison is optional. If the draft cannot be inspected, do not
// associate the submitted data with it or suppress a parent edit as an echo.
export function isModelEcho(previous: unknown, incoming: unknown): boolean {
    try {
        return sameValue(previous, incoming, { pairs: new WeakMap(), matched: new WeakSet() })
    }
    catch {
        return false
    }
}

type DraftRecord = {
    latest: number
    pending: number
    stop?: () => void
    identity?: { order: number, key: AnyKey, target: unknown }
}

// Resetting a form may leave defaults (for example quantity: 1) untouched.
// A new object remains the unambiguous signal for switching to another record.
function trackClear(source: object, baseline = source) {
    const fields = Object.entries(baseline)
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

function trackDraft(draft: Ref, queued?: object) {
    const target = draft.value
    const source = target && typeof target === 'object' ? toRaw(target) : draft
    let cleared: (() => boolean) | undefined
    let edited = queued !== undefined
    // An editor can pause while another component continues editing the ref.
    const stop = observeDraft(() => {
        cleared = source === draft || Array.isArray(source) ? undefined : trackClear(source, queued)
        watch(draft, () => {
            edited = true
        }, { deep: true, flush: 'sync', once: true })
    }, true)
    const unchanged = () => !edited && draft.value === target
    return stop && { source, cleared, stop, unchanged }
}

function rememberKey(record: DraftRecord, order: number, target: unknown, key?: AnyKey) {
    if (key !== undefined && order > (record.identity?.order ?? 0)) {
        record.identity = { order, key, target }
    }
}

function restoreKey(record: DraftRecord, target: unknown, cleared: (() => boolean) | undefined, reconcile: (key: AnyKey) => void) {
    const identity = record.identity
    if (!identity || !isModelEcho(identity.target, target)) {
        return
    }
    if (cleared?.()) {
        record.identity = undefined
        return
    }
    reconcile(identity.key)
}

// Both the ref and the object matter: a form can switch records, and two
// editors can share a source object without sharing their write-back policy.
export function createDraftOrder<T>() {
    const drafts = new WeakMap<Ref, WeakMap<object, DraftRecord>>()
    const identityFor = (draft: Ref, includePending = false) => {
        const record = drafts.get(draft)?.get(toRaw(draft.value))
        return includePending || !record?.pending ? record?.identity : undefined
    }
    // Preserve the origin of a generated ID across a write-back or equivalent
    // parent echo. Replacing the draft with a different record starts fresh.
    const inherit = (draft: Ref, replacement: unknown) => {
        const records = drafts.get(draft)
        const identity = records?.get(toRaw(draft.value))?.identity
        if (records && identity && replacement && typeof replacement === 'object' && !records.has(toRaw(replacement))) {
            records.set(toRaw(replacement), { latest: identity.order, pending: 0, identity })
        }
    }
    const begin = (draft: Ref, target: unknown, sync: (data: T[]) => void, reconcile: (key: AnyKey) => void, queued?: object) => {
        const tracking = trackDraft(draft, queued)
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
            rememberKey(record, order, target, createdKey)
            try {
                if (latest && data && unchanged()) {
                    sync(data)
                    return
                }
                const settled = !record.pending || (latest && data)
                if (settled && toRaw(draft.value) === source) {
                    restoreKey(record, target, cleared, reconcile)
                }
            }
            catch {
                // The repository already settled. A throwing model setter cannot
                // invalidate its result or the state visible to other consumers.
            }
        }
    }
    return { begin, identityFor, inherit }
}

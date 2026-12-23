import type { Ref } from 'vue'
import type { AnyKey, StoreRepositoryHash } from './types'
import { effectScope, toRaw, watch } from 'vue'
import { StoreRepositoryAction } from './constants'

// `revision`: a read when it started, a write when it was confirmed.
// `written`: when the last confirmed write started.
type Confirmation<T> = { revision: number, written: number, row: T | undefined }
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

// Query status follows the latest attempt. Normalized rows follow the confirmed
// writes in the order they started, even if a query was swept in the meantime. A
// read yields to later reads and to any write confirmed after it started: it can
// have seen the row before that write.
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
    const isRead = (owner: StoreRepositoryHash) => owner.action === StoreRepositoryAction.read
    const newer = (owner: StoreRepositoryHash, key: unknown) => {
        const version = confirmed.get(key)
        const latest = isRead(owner) ? version?.revision : version?.written
        return latest !== undefined && latest > (attempts.get(owner)?.revision ?? -1) ? version : undefined
    }
    const claim = (owner: StoreRepositoryHash, key: AnyKey, row: T | undefined) => {
        const revision = attempts.get(owner)?.revision
        const read = isRead(owner)
        if (revision === undefined || newer(owner, key) || (!read && !removals.claim(key, revision))) {
            return false
        }
        if (oldest !== undefined) {
            confirmed.set(key, read
                ? { revision, written: confirmed.get(key)?.written ?? 0, row }
                : { revision: ++sequence, written: revision, row })
        }
        return true
    }
    return { begin, finish, newer, claim, has: (key: unknown) => confirmed.has(key) }
}

function enumerableKeys(value: object) {
    return Reflect.ownKeys(value).filter(key => Object.prototype.propertyIsEnumerable.call(value, key))
}

function sameNativeValue(a: object, b: object) {
    if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
        const right = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
        return a.byteLength === b.byteLength
            && new Uint8Array(a.buffer, a.byteOffset, a.byteLength).every((value, i) => value === right[i])
    }
    if (a instanceof URL && b instanceof URL) {
        return a.href === b.href
    }
    return a instanceof Date && b instanceof Date ? Object.is(a.getTime(), b.getTime()) : undefined
}

function sameValue(previous: unknown, incoming: unknown, seen: WeakMap<object, object>, copies?: WeakMap<object, unknown>): boolean {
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
    if (prototype !== Object.getPrototypeOf(b)) {
        return false
    }
    seen.set(a, b)
    if ((a instanceof Map && b instanceof Map) || (a instanceof Set && b instanceof Set)) {
        return sameValue([...a], [...b], seen, copies)
    }
    if (prototype !== Object.prototype && prototype !== null && !Array.isArray(a)) {
        // Two instances can differ in a private field. Only the emitted object, passed
        // back by the parent, stands for its copy.
        return sameNativeValue(a, b) ?? copies?.get(b) === a
    }
    if (Array.isArray(a) && (!Array.isArray(b) || a.length !== b.length)) {
        return false
    }
    const keys = enumerableKeys(a)
    return keys.length === enumerableKeys(b).length && keys.every(key =>
        Object.prototype.propertyIsEnumerable.call(b, key) && sameValue(Reflect.get(a, key), Reflect.get(b, key), seen, copies),
    )
}

// A parent may copy an emitted v-model value before passing it back. If the
// value cannot be inspected, treat it as a parent edit rather than an echo.
// An unrecognized echo saves again and loops, so native values must compare too.
export function isModelEcho(previous: unknown, incoming: unknown, copies?: WeakMap<object, unknown>): boolean {
    try {
        return sameValue(previous, incoming, new WeakMap(), copies)
    }
    catch {
        return false
    }
}

// A form emptied in place starts a new record. Emptying one field is an edit.
function isBlank(draft: object) {
    return Object.values(draft).every(value => value == null || value === '' || (Array.isArray(value) && !value.length))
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

// Settles a save on the draft it was made from. An untouched draft takes the
// whole response. A draft edited or switched meanwhile only takes its new ID.
export function createDraftSync<T>() {
    const latest = new WeakMap<object, object>()
    return (payload: Ref, draft: unknown, write: (rows?: T[]) => void, adopt: (key: AnyKey) => boolean) => {
        const source = draft && typeof draft === 'object' ? toRaw(draft) : payload
        const isShown = () => toRaw(payload.value) === toRaw(draft)
        const token = {}
        let edited = !isShown()
        // An editor can pause while another component continues editing the ref.
        const stop = observeDraft(() => {
            watch(payload, () => {
                edited = true
            }, { deep: true, flush: 'sync', once: true })
        }, true)
        if (!stop) {
            return undefined
        }
        latest.set(source, token)
        return (rows?: T[], createdKey?: AnyKey) => {
            stop()
            try {
                const adopted = createdKey !== undefined && !isBlank(source) && adopt(createdKey)
                // Overlapping updates end with the last one sent. Overlapping creates
                // are different records: the form takes the first one confirmed.
                if (rows && !edited && isShown() && (createdKey !== undefined || latest.get(source) === token)) {
                    write(rows)
                }
                else if (adopted && isShown()) {
                    write()
                }
            }
            catch {
                // The repository already settled. A throwing model setter cannot
                // invalidate its result or the state visible to other consumers.
            }
        }
    }
}

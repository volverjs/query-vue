import type { Ref } from 'vue'
import type { AnyKey, StoreRepositoryHash } from './types'
import { computed, toRaw } from 'vue'
import { StoreRepositoryAction, StoreRepositoryStatus } from './constants'
import { createItemOrder } from './settlement'

export type Rows<T> = { keys: AnyKey[], data: T[] }

export function createPublication<T>(items: Ref<Map<unknown, T>>, hashes: Ref<Map<string, StoreRepositoryHash>>) {
    const order = createItemOrder<T>()
    const current = (hashKey: string) => toRaw(hashes.value.get(hashKey))
    const pending = new WeakMap<StoreRepositoryHash, AnyKey[]>()
    const referencedKeys = () => {
        const keys = new Set<unknown>()
        for (const hash of hashes.value.values()) {
            hash.keys?.forEach(key => keys.add(key))
            pending.get(toRaw(hash))?.forEach(key => keys.add(key))
        }
        return keys
    }

    const finish = (owner: StoreRepositoryHash) => {
        pending.delete(owner)
        order.finish(owner)
    }
    const retireRead = (owner?: StoreRepositoryHash) => {
        // A swept or replaced read will only settle its callers. It cannot publish rows.
        if (owner?.action === StoreRepositoryAction.read) {
            finish(toRaw(owner))
        }
    }
    const setRow = (key: AnyKey, row: T | undefined) => {
        if (row === undefined) {
            items.value.delete(key)
        }
        else {
            items.value.set(key, row)
        }
    }

    // Synchronous watchers may start a refresh in the middle of a page. Its
    // fallback must come from the last committed page, not the partial write.
    const before = new Map<unknown, T | undefined>()
    const committed = (key: unknown) => before.has(key) ? before.get(key) : items.value.get(key)
    const rollback = () => {
        const referenced = referencedKeys()
        for (const [key, row] of before) {
            if (row !== undefined && items.value.has(key)) {
                items.value.set(key, row)
            }
            // Never undo a deletion or let an orphan mask a swept confirmation.
            // Brand-new, unreferenced keys follow normal idle cleanup.
            else if (row === undefined && (referenced.has(key) || order.has(key))) {
                items.value.delete(key)
            }
        }
    }
    const writePage = (hashKey: string, owner: StoreRepositoryHash, { data, keys }: Rows<T>) => {
        pending.set(owner, keys)
        for (const [i, key] of keys.entries()) {
            if (current(hashKey) !== owner) {
                break
            }
            const newer = order.newer(owner, key)
            if (newer) {
                setRow(key, newer.row)
            }
            else {
                if (!before.has(key)) {
                    before.set(key, items.value.get(key))
                }
                items.value.set(key, data[i])
            }
        }
    }
    const read = (
        hashKey: string,
        owner: StoreRepositoryHash,
        hash: StoreRepositoryHash | undefined,
        rows: Rows<T> | undefined,
        capture: () => void,
    ) => {
        try {
            if (hash && rows && current(hashKey) === owner) {
                writePage(hashKey, owner, rows)
            }
            // A row watcher can join during writePage; a status watcher can reset
            // the entire query. Capture all callers between these notifications.
            capture()
            if (!hash || current(hashKey) !== owner) {
                rollback()
                return
            }
            rows?.keys.forEach((key, i) => order.claim(owner, key, rows.data[i]))
            before.clear()
            hashes.value.set(hashKey, hash)
        }
        finally {
            before.clear()
            finish(owner)
        }
    }

    const save = (hashKey: string, owner: StoreRepositoryHash, { data, keys }: Rows<T>) => {
        // A live page can still reference a deleted row. A synchronous watcher
        // can also remove that page between rows of a bulk response.
        const referenced = computed(referencedKeys)
        pending.set(owner, keys)
        for (const [i, key] of keys.entries()) {
            const ownsHash = current(hashKey) === owner
            if (order.claim(owner, key, data[i])) {
                if (ownsHash || items.value.has(key) || referenced.value.has(key)) {
                    items.value.set(key, data[i])
                }
            }
            else if (ownsHash) {
                setRow(key, order.newer(owner, key)?.row)
            }
        }
    }
    const remove = (owner: StoreRepositoryHash, selection: AnyKey | AnyKey[]) => {
        for (const key of Array.isArray(selection) ? selection : [selection]) {
            if (order.claim(owner, key, undefined)) {
                items.value.delete(key)
            }
        }
    }
    const mutation = (hashKey: string, owner: StoreRepositoryHash, hash: StoreRepositoryHash | undefined, rows: Rows<T> | undefined, selection?: AnyKey | AnyKey[]) => {
        if (rows) {
            save(hashKey, owner, rows)
        }
        else if (selection !== undefined) {
            remove(owner, selection)
        }
        if (hash && current(hashKey) === owner) {
            hashes.value.set(hashKey, hash)
        }
    }
    const begin = (owner: StoreRepositoryHash) => {
        if (!owner.directory && owner.status === StoreRepositoryStatus.loading) {
            order.begin(owner)
        }
    }
    return { current, begin, finish, retireRead, referencedKeys, committed, read, mutation }
}

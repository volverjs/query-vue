import type { Ref } from 'vue'
import type { AnyKey, StoreRepositoryHash } from './types'
import { computed, toRaw } from 'vue'
import { StoreRepositoryAction, StoreRepositoryStatus } from './constants'
import { createItemOrder } from './settlement'

export type Rows<T> = { keys: AnyKey[], data: T[] }

export function createPublication<T>(items: Ref<Map<unknown, T>>, hashes: Ref<Map<string, StoreRepositoryHash>>, keyPropertyName: string) {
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
    // A synchronous cache hit from an item watcher sees the last complete page.
    const before = new Map<unknown, T | undefined>()
    let writing = false
    const committed = (key: unknown) => writing && before.has(key) ? before.get(key) : items.value.get(key)
    const setRow = (key: AnyKey, row: T | undefined) => {
        if (!before.has(key)) {
            before.set(key, items.value.get(key))
        }
        if (row === undefined) {
            items.value.delete(key)
        }
        else {
            items.value.set(key, row)
        }
    }

    const endWrite = () => {
        writing = false
        before.clear()
    }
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
            setRow(key, newer ? newer.row : data[i])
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
                writing = true
                writePage(hashKey, owner, rows)
                writing = current(hashKey) !== owner
            }
            // A row watcher can join during writePage; a status watcher can reset
            // the entire query. Capture all callers between these notifications.
            capture()
        }
        finally {
            const publish = hash && current(hashKey) === owner
            if (publish) {
                rows?.keys.forEach((key, i) => order.claim(owner, key, rows.data[i]))
            }
            else if (before.size) {
                rollback()
            }
            endWrite()
            finish(owner)
            if (publish) {
                hashes.value.set(hashKey, hash)
            }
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
                    setRow(key, data[i])
                }
            }
            else if (ownsHash) {
                setRow(key, order.newer(owner, key)?.row)
            }
        }
    }
    const selection = (owner: StoreRepositoryHash): AnyKey[] => {
        const value = owner.params[keyPropertyName]
        return Array.isArray(value) ? value : [value]
    }
    const remove = (owner: StoreRepositoryHash) => {
        for (const key of selection(owner)) {
            if (order.claim(owner, key, undefined)) {
                setRow(key, undefined)
            }
        }
    }
    const mutation = (hashKey: string, owner: StoreRepositoryHash, hash: StoreRepositoryHash | undefined, rows: Rows<T> | undefined, removed: boolean) => {
        try {
            writing = true
            if (rows) {
                save(hashKey, owner, rows)
            }
            else if (removed) {
                remove(owner)
            }
        }
        finally {
            endWrite()
        }
        if (hash && current(hashKey) === owner) {
            hashes.value.set(hashKey, hash)
        }
    }
    const begin = (owner: StoreRepositoryHash) => {
        if (!owner.directory && owner.status === StoreRepositoryStatus.loading) {
            order.begin(owner, owner.action === StoreRepositoryAction.remove ? selection(owner) : undefined)
        }
    }
    return { current, begin, finish, retireRead, referencedKeys, committed, read, mutation }
}

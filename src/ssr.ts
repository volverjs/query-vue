import type { Pinia, StateTree } from 'pinia'
import type { AnyKey, StoreRepositoryHash } from './types'
import { toRaw } from 'vue'
import { StoreRepositoryAction, StoreRepositoryStatus } from './constants'

type SavedRead = Pick<StoreRepositoryHash<AnyKey>, 'keys' | 'params' | 'metadata' | 'directory'> & { data?: unknown[] }
type SavedStore = { items: [AnyKey, unknown][], hashes: [string, SavedRead][] }

// JSON turns a symbol, NaN or Infinity into null: the read would lose its rows.
const isJsonKey = (key: unknown) => typeof key === 'string' || Number.isFinite(key)

function saveReads(items: Map<AnyKey, unknown>, hashes: Map<string, StoreRepositoryHash<AnyKey>>): SavedStore {
    const saved: SavedStore = { items: [], hashes: [] }
    const used = new Set<AnyKey>()
    for (const [hashKey, { action, status, keys, data, params, metadata, directory }] of hashes) {
        if (action === StoreRepositoryAction.read && status === StoreRepositoryStatus.success && (keys ?? []).every(isJsonKey)) {
            saved.hashes.push([hashKey, { keys, data, params, metadata, directory }])
            keys?.forEach(key => used.add(key))
        }
    }
    saved.items = [...items].filter(([key]) => used.has(key))
    return saved
}

/**
 * Prepares `pinia.state.value` for `JSON.stringify()` after a server render.
 * A repository store keeps only its successful reads and their items, any other
 * store passes through. In the browser, assign the parsed object to
 * `pinia.state.value` before the first `useStore()`.
 * The result is not escaped for HTML and contains whole items, including the
 * fields the page does not show.
 */
export function dehydrateState(state: Record<string, StateTree>): Record<string, StateTree> {
    return Object.fromEntries(Object.entries(state).map(([name, store]) => {
        // `rest` is what Pinia plugins add to every store.
        const { queries, items, hashes, ...rest } = store ?? {}
        return [name, [queries, items, hashes].every(value => value instanceof Map)
            ? { ...rest, ...saveReads(toRaw(items), toRaw(hashes)) }
            : store]
    }))
}

/** The caches saved by `dehydrateState()`, or `undefined` for any other state. */
export function restoreReads<TResponse>(state?: StateTree) {
    if (!Array.isArray(state?.hashes)) {
        return undefined
    }
    const { items, hashes } = toRaw(state) as SavedStore
    // The page can come from a cache older than the persistence: count from now.
    const timestamp = Date.now()
    return {
        items: new Map(items as [unknown, TResponse][]),
        hashes: new Map(hashes.map(([hashKey, read]): [string, StoreRepositoryHash] => [hashKey, {
            ...read,
            storeQueries: new Set(),
            timestamp,
            status: StoreRepositoryStatus.success,
            action: StoreRepositoryAction.read,
        }])),
    }
}

const requestScopes = new WeakMap<Pinia, string>()
let piniaCount = 0

/**
 * The prefix of the request keys of a Pinia. A repository joins requests in
 * flight by key, and a server shares it between the Pinia of every visitor. The
 * first Pinia, the only one in a browser, keeps the plain key.
 */
export function requestScope(pinia: Pinia) {
    let scope = requestScopes.get(pinia)
    if (scope === undefined) {
        scope = piniaCount ? `${piniaCount}:` : ''
        piniaCount++
        requestScopes.set(pinia, scope)
    }
    return scope
}

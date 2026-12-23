import type { Pinia, StateTree } from 'pinia'
import type { AnyKey, StoreRepositoryHash } from './types'
import { isClient } from '@vueuse/core'
import { getCurrentInstance, toRaw } from 'vue'
import { StoreRepositoryAction, StoreRepositoryStatus } from './constants'
import { getRandomValues } from './utilities'

type SavedRead = Pick<StoreRepositoryHash<AnyKey>, 'keys' | 'params' | 'metadata' | 'directory'> & { data?: unknown[] }
type SavedStore = { items: [AnyKey, unknown][], hashes: [string, SavedRead][] }

// Marks the hashes of a repository store. A server can load two copies of this
// module, one in the bundle of the app, so the symbol is shared between them.
const REPOSITORY = Symbol.for('@volverjs/query-vue')

/** The map of the hashes of a store, which `dehydrateState()` recognizes. */
export function createHashes(hashes = new Map<string, StoreRepositoryHash>()) {
    return Object.defineProperty(hashes, REPOSITORY, { value: true })
}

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
        return [name, toRaw(hashes)?.[REPOSITORY]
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

/** Whether the current component is adopting the HTML of the server. */
export function isHydrating() {
    const instance = getCurrentInstance()
    // Vue sets the element of a component before its setup only when it hydrates.
    return !!instance && !instance.isMounted && !!instance.vnode.el
}

const requestScopes = new WeakMap<Pinia, string>()
let piniaCount = 0

// The first Pinia of a browser has no prefix. On a server the random part tells
// apart two copies of this module, and a key set by hand from a prefixed one.
function requestScope(pinia: Pinia) {
    let scope = requestScopes.get(pinia)
    if (scope === undefined) {
        scope = piniaCount || !isClient ? `${piniaCount}:${getRandomValues()}:` : ''
        piniaCount++
        requestScopes.set(pinia, scope)
    }
    return scope
}

/**
 * The key of a request, to spread after the options of the caller. A repository
 * joins requests in flight by key, and a server shares it between the Pinia of
 * every visitor: a key, also one set by the caller, stays within its Pinia.
 * `readScope` changes when a read must not join the requests in flight.
 */
export function scopeKey(pinia: Pinia, readScope: string, hashKey: string, key?: string | number | boolean) {
    const scope = requestScope(pinia) + readScope
    if (!scope || key === false) {
        return {}
    }
    // Quotes tell the string '7' from the number 7.
    const own = typeof key === 'string' && key ? JSON.stringify(key) : key
    // The repository hashes the parameters itself when the key is empty or `true`.
    return { key: `${scope}${own && own !== true ? own : hashKey}` }
}

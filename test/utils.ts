import type { Repository } from '@volverjs/data'
import type { Pinia } from 'pinia'
import type { Component } from 'vue'
import { createTestingPinia } from '@pinia/testing'
import { mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { beforeEach, vi } from 'vitest'
import createFetchMock from 'vitest-fetch-mock'
import { toRaw } from 'vue'
import { dehydrateState } from '../src/index'

/** Shared fetch mock for the test file that imports it. */
export const fetchMock = createFetchMock(vi)

/** The last path segment of a request, the `:id` of an `':id?'` template. */
export function requestedId(request: Request) {
    return new URL(request.url).pathname.split('/').pop()
}

type ManualResponse<T> = {
    ok: boolean
    aborted?: boolean
    data?: T[]
    metadata?: Record<string, unknown>
}

/**
 * A repository whose requests settle only when the test calls
 * `respond[i](response)` or `fail[i](error)`, in the order they were sent.
 * With `abortable`, a request has an `abort()` that settles it as aborted.
 */
export function manualRepository<T>({ abortable = true } = {}) {
    const respond: ((response: ManualResponse<T>) => void)[] = []
    const fail: ((error: unknown) => void)[] = []
    const request = () => {
        let settle!: (response: ManualResponse<T>) => void
        const responsePromise = new Promise<ManualResponse<T>>((resolve, reject) => {
            settle = resolve
            fail.push(reject)
        })
        respond.push(settle)
        return {
            responsePromise,
            abort: abortable ? () => settle({ ok: false, aborted: true }) : undefined,
        }
    }
    const repository = {
        read: request,
        create: request,
        update: request,
        remove: request,
    } as unknown as Repository<T>
    return { repository, respond, fail }
}

/** A repository that answers every request with its own copy of `data`. */
export function readyRepository<T>(data: T[], metadata?: Record<string, unknown>) {
    const request = vi.fn(() => ({
        responsePromise: Promise.resolve({ ok: true, data: structuredClone(data), metadata }),
    }))
    const repository = { read: request, create: request, update: request, remove: request } as unknown as Repository<T>
    return { repository, request }
}

/** The Pinia a browser builds from the state a server wrote in the page. */
export function resumePinia(server: Pinia) {
    const pinia = createPinia()
    pinia.state.value = JSON.parse(JSON.stringify(dehydrateState(server.state.value)))
    return pinia
}

/** The requests sent to the fetch mock so far, an aborted one included. */
export function sentRequests(): { id?: string, aborted: boolean }[] {
    // the HTTP client calls `fetch` with a `Request`
    return fetchMock.mock.calls.map(([request]: [Request]) => ({
        id: requestedId(request),
        aborted: request.signal.aborted,
    }))
}

/** Mounts a component with a fresh testing pinia instance. */
export function mountWithPinia(component: Component) {
    return mount(component, {
        global: {
            plugins: [createTestingPinia({ stubActions: false })],
        },
    })
}

/**
 * Provides an active testing pinia (via a dummy mount) for direct
 * `useStore()` calls and registers a `beforeEach` that (re)enables and
 * resets the fetch mocks. Call it once inside a `describe` body.
 */
export function setupStoreTest() {
    mountWithPinia({ template: '<div></div>' })
    beforeEach(() => {
        fetchMock.enableMocks()
        fetchMock.resetMocks()
    })
}

/**
 * Every raw value held by the store state: the hashes, the queries and the
 * items, plus the fields of each hash and query.
 */
export function storeStateValues(store: {
    hashes: Map<string, object>
    queries: Map<string, object>
    items: Map<unknown, unknown>
}) {
    const entries = [...store.hashes.values(), ...store.queries.values()]
    return [
        ...entries,
        ...entries.flatMap(entry => Object.values(toRaw(entry))),
        ...store.items.values(),
    ].map(value => toRaw(value))
}

/**
 * Thenables held by the store state other than native promises: an action's
 * awaitable would be one, the repository `responsePromise` of a read is not.
 */
export function foreignThenables(store: Parameters<typeof storeStateValues>[0]) {
    return storeStateValues(store).filter(value =>
        typeof value?.then === 'function' && !(value instanceof Promise),
    )
}

import type { EventFilter, IgnoredUpdater } from '@vueuse/core'
import type { Ref, WatchStopHandle } from 'vue'
import type {
    ParamMap,
    StoreRepositoryReadOptions,
    StoreRepositorySubmitOptions,
} from './types'
import {
    debounceFilter,
    tryOnScopeDispose,
    useDocumentVisibility,
    useWindowFocus,
    watchIgnorable,
} from '@vueuse/core'
import {
    computed,
    isRef,
    ref,
    toRaw,
    unref,
    watch,
    watchEffect,
} from 'vue'
import { StoreRepositoryStatus } from './constants'

// A query can mix raw response rows with Vue proxies from earlier pages.
// structuredClone alone rejects proxies, while JSON loses dates and rejects BigInt.
function copyValue(input: unknown, seen: WeakMap<object, unknown>): unknown {
    if (input === null || typeof input !== 'object') {
        return input
    }
    const value = toRaw(input)
    if (seen.has(value)) {
        return seen.get(value)
    }
    if (value instanceof Map || value instanceof Set) {
        return copyCollection(value, seen)
    }
    if ('clone' in value && typeof value.clone === 'function') {
        try {
            const copy = value.clone()
            seen.set(value, copy)
            return copy
        }
        catch {
            // A custom clone failure must not turn a confirmed write into a failed request.
        }
    }
    if (value instanceof Date || value instanceof RegExp || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        const copy = structuredClone(value)
        seen.set(value, copy)
        return copy
    }
    return copyFields(value, seen)
}

function copyFields(value: object, seen: WeakMap<object, unknown>): object {
    const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value))
    if (Array.isArray(value)) {
        copy.length = value.length
    }
    seen.set(value, copy)
    for (const key of Reflect.ownKeys(value)) {
        if (Object.prototype.propertyIsEnumerable.call(value, key)) {
            Object.defineProperty(copy, key, {
                value: copyValue(Reflect.get(value, key), seen),
                enumerable: true,
                configurable: true,
                writable: true,
            })
        }
    }
    return copy
}

function copyCollection(value: Map<unknown, unknown> | Set<unknown>, seen: WeakMap<object, unknown>) {
    if (value instanceof Map) {
        const copy = new Map()
        seen.set(value, copy)
        value.forEach((v, k) => copy.set(copyValue(k, seen), copyValue(v, seen)))
        return copy
    }
    const copy = new Set()
    seen.set(value, copy)
    value.forEach(v => copy.add(copyValue(v, seen)))
    return copy
}

export function clone<T>(value: T): T {
    return copyValue(value, new WeakMap()) as T
}

export function initStatus() {
    const status = ref<StoreRepositoryStatus>(StoreRepositoryStatus.idle)
    const isLoading = computed(
        () => status.value === StoreRepositoryStatus.loading,
    )
    const isError = computed(() => status.value === StoreRepositoryStatus.error)
    const isSuccess = computed(
        () => status.value === StoreRepositoryStatus.success,
    )
    const error = ref<Error | undefined>()
    watchEffect(() => {
        if (status.value === StoreRepositoryStatus.loading) {
            error.value = undefined
        }
    })
    return { status, isLoading, isError, isSuccess, error }
}

/**
 * Makes the value returned by an action awaitable, like VueUse's `useFetch`.
 * Awaiting it settles on the execution started by the action call itself and
 * resolves to the plain snapshot that `execute()` resolves to. When the call
 * started no execution (`immediate: false`, or `executeWhen` false at call
 * time), it resolves at once to the current snapshot.
 * `then` never starts a request, so `Promise.resolve()` or a `return` from an
 * async function can call it any number of times and the action still runs once.
 * `release`, passed when no effect scope owns the action (an event handler, a
 * plain async function), runs once the awaited execution settles: awaiting
 * hands the result over as a plain snapshot and nothing else would clean up.
 * Only `then`, never `catch` or `finally`: Vue treats a value with both `then`
 * and `catch` as a promise, so `setup() { return read() }` would become an
 * async setup and `@click="remove(...)"` handlers would get a rejection handler.
 */
export function toAwaitable<TState extends object, TSnapshot>(
    state: TState,
    execution: Promise<TSnapshot> | undefined,
    snapshot: () => TSnapshot,
    release?: () => void,
): TState & PromiseLike<TSnapshot> {
    return Object.assign(new ActionAwaitable(execution, snapshot, release), state)
}

/**
 * The intentional thenable behind `toAwaitable()`. `then` is an own arrow
 * function field, not a prototype method, so it survives destructuring,
 * spreading and reactive proxies. Its state lives in `#` fields, which stay
 * out of the object the action returns.
 */
class ActionAwaitable<TSnapshot> implements PromiseLike<TSnapshot> {
    readonly #execution: Promise<TSnapshot> | undefined
    readonly #snapshot: () => TSnapshot
    readonly #release: (() => void) | undefined
    #released = false

    constructor(
        execution: Promise<TSnapshot> | undefined,
        snapshot: () => TSnapshot,
        release?: () => void,
    ) {
        this.#execution = execution
        this.#snapshot = snapshot
        this.#release = release
    }

    readonly then: PromiseLike<TSnapshot>['then'] = (onFulfilled, onRejected) => {
        if (!this.#execution) {
            return Promise.resolve(this.#snapshot()).then(onFulfilled, onRejected)
        }
        if (this.#release && !this.#released) {
            this.#released = true
            this.#execution.then(this.#release, this.#release)
        }
        return this.#execution.then(onFulfilled, onRejected)
    }
}

export type RequestLease = {
    readonly hashKey: string
    readonly request: PendingRequest
    released: boolean
    release: () => void
}

/**
 * A request in flight and the queries waiting on it, one lease each. A query
 * that moves to other params releases its own lease, and the request is
 * aborted once no lease is left: a `read()` with the same params joins the
 * request of another query, so that request must keep running for it.
 * Cleaning up a query keeps its lease, a clean up never aborts a request.
 */
export class PendingRequest {
    #leases = 0
    #aborted = false
    readonly #abort: ((reason?: string) => void) | undefined

    constructor(abort?: (reason?: string) => void) {
        this.#abort = abort
    }

    /** Whether the request was aborted, even if it has not settled yet. */
    get aborted() {
        return this.#aborted
    }

    /**
     * Adds a query waiting on the request. The returned lease is released at
     * most once, when that query no longer waits on it.
     */
    lease(hashKey: string): RequestLease {
        this.#leases++
        const lease: RequestLease = {
            hashKey,
            request: this,
            released: false,
            release: () => {
                if (lease.released) {
                    return
                }
                lease.released = true
                this.#leases--
                if (this.#leases === 0 && !this.#aborted && this.#abort) {
                    this.#aborted = true
                    this.#abort()
                }
            },
        }
        return lease
    }
}

function createAutoExecuteFilter(delay: number | Ref<number>) {
    const debounce = debounceFilter(delay)
    let stopped = false
    const cancel = () => {
        stopped = true
        // VueUse 14.3 has no cancel method, so the callback must also check stopped.
        if ('cancel' in debounce && typeof debounce.cancel === 'function') {
            debounce.cancel()
        }
    }
    tryOnScopeDispose(cancel)
    const eventFilter: EventFilter = (invoke, options) => debounce(() => stopped ? undefined : invoke(), options)
    return { eventFilter, cancel }
}

export function initAutoExecuteReadHandlers<TResult>(
    params: Ref<ParamMap> | ParamMap,
    execute: (
        newValue?: ParamMap,
        oldValue?: ParamMap,
    ) => Promise<TResult>,
    options: StoreRepositoryReadOptions = {},
) {
    const {
        immediate = true,
        executeWhen = () => true,
        autoExecute = false,
        autoExecuteDebounce = 0,
        autoExecuteOnWindowFocus = false,
        autoExecuteOnDocumentVisibility = false,
    } = options
    let ignoreUpdates: IgnoredUpdater | undefined
    let stopHandler: WatchStopHandle | undefined
    let executeOnFocusStopHandler: WatchStopHandle | undefined
    let documentVisibilityStopHandler: WatchStopHandle | undefined
    const normalizedParams = isRef(params)
        ? (params as Ref<ParamMap>)
        : computed<ParamMap>(() => params)
    const normalizedExecuteWhen = isRef(executeWhen)
        ? executeWhen
        : computed(() => executeWhen(unref(params) as ParamMap))
    const { eventFilter, cancel } = createAutoExecuteFilter(autoExecuteDebounce)
    // the handlers below do not await: `execute()` never rejects, a failure
    // lands in the query state
    // execute on params  change
    if (autoExecute) {
        const { stop: watchStopHandler, ignoreUpdates: watchIgnoreUpdates }
            = watchIgnorable(
                [normalizedParams, normalizedExecuteWhen],
                ([newParams, newWhen]) => {
                    if (newWhen) {
                        void execute(newParams)
                    }
                },
                { eventFilter, deep: true },
            )
        ignoreUpdates = watchIgnoreUpdates
        stopHandler = watchStopHandler
    }
    else {
        const { stop: watchStopHandler, ignoreUpdates: watchIgnoreUpdates }
            = watchIgnorable(
                normalizedExecuteWhen,
                (newWhen, oldWhen) => {
                    if (newWhen && !oldWhen) {
                        void execute(unref(params) as ParamMap)
                    }
                },
                { eventFilter, deep: true },
            )
        ignoreUpdates = watchIgnoreUpdates
        stopHandler = watchStopHandler
    }

    // execute on window focus
    if (autoExecuteOnWindowFocus) {
        const focused = useWindowFocus()
        executeOnFocusStopHandler = watch(focused, (isFocused) => {
            if (isFocused && normalizedExecuteWhen.value) {
                void execute()
            }
        })
    }
    // execute on document visibility
    if (autoExecuteOnDocumentVisibility) {
        const visibility = useDocumentVisibility()
        documentVisibilityStopHandler = watch(visibility, (visibilityState) => {
            if (visibilityState === 'visible' && normalizedExecuteWhen.value) {
                void execute()
            }
        })
    }
    const stop = () => {
        cancel()
        stopHandler?.()
        executeOnFocusStopHandler?.()
        documentVisibilityStopHandler?.()
    }
    // The first execution can synchronously dispose the scope that owns these watchers.
    const execution = immediate && normalizedExecuteWhen.value
        ? execute(unref(params) as ParamMap)
        : undefined
    return { stop, ignoreUpdates, execution }
}

export function initAutoExecuteSubmitHandlers<TRequest, TResult>(
    payload: Ref<TRequest | TRequest[] | undefined> | TRequest | TRequest[] | undefined,
    params: Ref<ParamMap> | ParamMap,
    resubmit: (
        item?: TRequest | TRequest[],
        params?: ParamMap,
    ) => Promise<TResult>,
    options: StoreRepositorySubmitOptions<TRequest> = {},
) {
    const {
        immediate = true,
        executeWhen = () => true,
        autoExecute = false,
        autoExecuteDebounce = 0,
        autoExecuteOnWindowFocus = false,
        autoExecuteOnDocumentVisibility = false,
    } = options
    let ignoreUpdates: IgnoredUpdater | undefined
    let stopHandler: WatchStopHandle | undefined
    let executeOnFocusStopHandler: WatchStopHandle | undefined
    let documentVisibilityStopHandler: WatchStopHandle | undefined
    const normalizedPayload = isRef(payload) ? payload : computed(() => payload)
    const normalizedParams = isRef(params)
        ? (params as Ref<ParamMap>)
        : computed(() => params)
    const normalizedExecuteWhen = isRef(executeWhen)
        ? executeWhen
        : computed(() => executeWhen(unref(payload), unref(params) as ParamMap))
    const { eventFilter, cancel } = createAutoExecuteFilter(autoExecuteDebounce)
    // the handlers below do not await: `execute()` never rejects, a failure
    // lands in the query state
    // auto-submit on item or params change
    if (autoExecute) {
        const { stop: watchStopHandler, ignoreUpdates: watchIgnoreUpdates }
            = watchIgnorable(
                [normalizedPayload, normalizedParams, normalizedExecuteWhen],
                ([newPayload, newParams, newWhen], _) => {
                    if (newWhen) {
                        void resubmit(newPayload, newParams)
                    }
                },
                { eventFilter, deep: true },
            )
        ignoreUpdates = watchIgnoreUpdates
        stopHandler = watchStopHandler
    }
    else {
        const { stop: watchStopHandler, ignoreUpdates: watchIgnoreUpdates }
            = watchIgnorable(
                normalizedExecuteWhen,
                (newWhen, oldWhen) => {
                    if (newWhen && !oldWhen) {
                        void resubmit(unref(payload), unref(params) as ParamMap)
                    }
                },
                { eventFilter, deep: true },
            )
        ignoreUpdates = watchIgnoreUpdates
        stopHandler = watchStopHandler
    }

    // execute on window focus
    if (autoExecuteOnWindowFocus) {
        const focused = useWindowFocus()
        executeOnFocusStopHandler = watch(focused, (isFocused) => {
            if (isFocused && normalizedExecuteWhen.value) {
                void resubmit()
            }
        })
    }
    // execute on document visibility
    if (autoExecuteOnDocumentVisibility) {
        const visibility = useDocumentVisibility()
        documentVisibilityStopHandler = watch(visibility, (visibilityState) => {
            if (visibilityState === 'visible' && normalizedExecuteWhen.value) {
                void resubmit()
            }
        })
    }
    const stop = () => {
        cancel()
        stopHandler?.()
        executeOnFocusStopHandler?.()
        documentVisibilityStopHandler?.()
    }
    // A watcher of the initial submission can dispose this scope before resubmit returns.
    const execution = immediate && normalizedExecuteWhen.value
        ? resubmit(unref(payload), unref(params) as ParamMap)
        : undefined
    return { stop, ignoreUpdates, execution }
}

export function getRandomValues() {
    const array = new Uint32Array(1)
    return crypto.getRandomValues(array)[0]
}

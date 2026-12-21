import type { Raw, Ref } from 'vue'
import type { StoreRepositoryAction, StoreRepositoryStatus } from './constants'

export type ParamMap<T extends string | number | symbol = string> = Record<
    T,
    any
>

export type AnyKey = string | number | symbol

export type StoreRepositoryOptions<T> = {
    keyProperty?: keyof T | ((value: T) => AnyKey) | { name: string, get: ((value: T) => AnyKey) }
    defaultPersistence?: number
    defaultDebounce?: number | Ref<number>
    defaultParameters?: ParamMap
    hashFunction?: (str: string) => number
    /**
     * Interval (in ms) used to schedule the store clean up on idle.
     * Pass `0` or `false` to disable the automatic clean up.
     */
    cleanUpEvery?: number | false
}

export type StoreRepositoryHash<T = unknown> = {
    keys?: T[]
    data?: T[]
    error?: Error
    metadata?: ParamMap
    promise?: Promise<unknown>
    abort?: (reason?: string) => void
    timestamp: number
    params: ParamMap
    storeQueries: Set<string>
    status: StoreRepositoryStatus
    directory: boolean
    action: StoreRepositoryAction
}

export type StoreRepositoryQuery = {
    storeHashes: Set<string>
    enabled: boolean
}

export type StoreRepositoryReadOptions<
    RepositoryReadOptions = Record<string, unknown>,
> = {
    name?: string
    group?: boolean
    directory?: boolean
    keepAlive?: boolean
    immediate?: boolean
    persistence?: number
    executeWhen?: Ref<boolean> | ((params?: ParamMap) => boolean)
    resetWhen?:
        | Ref<boolean>
        | ((params?: ParamMap, oldParams?: ParamMap) => boolean)
    autoExecute?: boolean
    autoExecuteDebounce?: number | Ref<number>
    autoExecuteOnWindowFocus?: boolean
    autoExecuteOnDocumentVisibility?: boolean
    repositoryOptions?: Ref<RepositoryReadOptions> | RepositoryReadOptions
}

/**
 * The actions `submit()` can perform. `read` and `remove` are intentionally
 * excluded: a submit always maps to a `create` (POST) or an `update` (PUT).
 */
type SubmitActionEnum = StoreRepositoryAction.create | StoreRepositoryAction.update
export type StoreRepositorySubmitAction = SubmitActionEnum | `${SubmitActionEnum}`

export type StoreRepositorySubmitOptions<
    T,
    RepositorySubmitOptions = Record<string, unknown>,
> = {
    name?: string
    keepAlive?: boolean
    immediate?: boolean
    executeWhen?:
        | Ref<boolean>
        | ((payload?: T | T[], params?: ParamMap) => boolean)
    autoExecute?: boolean
    autoExecuteDebounce?: number | Ref<number>
    autoExecuteOnWindowFocus?: boolean
    autoExecuteOnDocumentVisibility?: boolean
    disablePayloadSync?: boolean
    /** Associate a transformed, keyless execute() payload with the bound new draft. */
    bindCreatePayload?: boolean
    /** A queued edit could not safely reuse the confirmed create ID. No request was sent. */
    onAutosaveSkipped?: (reason: 'target-mismatch' | 'missing-key', data: T | T[], params: ParamMap) => void
    action?: Ref<StoreRepositorySubmitAction> | StoreRepositorySubmitAction
    repositoryOptions?: Ref<RepositorySubmitOptions> | RepositorySubmitOptions
}

export type StoreRepositoryRemoveOptions<
    RepositoryRemoveOptions = Record<string, unknown>,
> = {
    name?: string
    keepAlive?: boolean
    immediate?: boolean
    repositoryOptions?: Ref<RepositoryRemoveOptions> | RepositoryRemoveOptions
}

export type GetInnerRaw<X> = X extends Raw<infer I> ? I : never

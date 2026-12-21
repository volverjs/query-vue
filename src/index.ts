import type { Repository, RepositoryHttp } from '@volverjs/data'
import type { PropType, Raw, Ref } from 'vue'
import type { Rows } from './publication'
import type {
    AnyKey,
    GetInnerRaw,
    ParamMap,
    StoreRepositoryHash,
    StoreRepositoryOptions,
    StoreRepositoryQuery,
    StoreRepositoryReadOptions,
    StoreRepositoryRemoveOptions,
    StoreRepositorySubmitOptions,
} from './types'
import type { RequestLease } from './utilities'
import { Hash } from '@volverjs/data/hash'
import { tryOnScopeDispose, useIdle } from '@vueuse/core'
import { defineStore } from 'pinia'
import {
    computed,
    defineComponent,
    getCurrentScope,
    isRef,
    markRaw,
    nextTick,
    onBeforeUnmount,
    ref,
    shallowRef,
    toRaw,
    toRefs,
    unref,
    watch,
} from 'vue'
import { StoreRepositoryAction, StoreRepositoryStatus } from './constants'
import { createPublication } from './publication'
import { createDraftOrder, isModelEcho, observeDraft } from './settlement'
import {
    clone,
    getRandomValues,
    initAutoExecuteReadHandlers,
    initAutoExecuteSubmitHandlers,
    PendingRequest,
    toAwaitable,
} from './utilities'

function snapshotQuery<Q extends { data: unknown[], params: ParamMap, metadata: ParamMap, storeHashes: Set<string> }>(query: Q | undefined): Q | undefined {
    if (!query) {
        return undefined
    }
    const { data, params, metadata, storeHashes } = query
    // Errors retain their original identity and cause.
    return { ...query, ...clone({ data, params, metadata }), storeHashes: new Set(storeHashes) }
}

function mergeMetadata(previous: ParamMap, metadata?: ParamMap) {
    try {
        return { ...previous, ...metadata }
    }
    catch {
        // An adapter may expose optional metadata through throwing accessors.
        return { ...previous, ...clone(metadata) }
    }
}

function requestFailure(reason: unknown) {
    const status = StoreRepositoryStatus.error
    try {
        if (reason instanceof Error) {
            return { status, error: reason }
        }
    }
    catch {
        // A revoked proxy can throw even when inspecting its prototype.
    }
    const message = typeof reason === 'string' && reason ? reason : 'Repository request failed'
    return { status, error: new Error(message, { cause: reason }) }
}

export function defineStoreRepository<TRequest, TResponse = TRequest>(repository: Repository<TRequest, TResponse> | RepositoryHttp<TRequest, TResponse>, name: string, options: StoreRepositoryOptions<TResponse> = {}) {
    const defaultPersistence = options.defaultPersistence ?? 60 * 60 * 1000
    const defaultDebounce = options.defaultDebounce ?? 0
    const defaultParameters = options.defaultParameters ?? {}
    const cleanUpEvery = options.cleanUpEvery ?? 3 * 1000

    // hash function
    const hashFunction = options.hashFunction ?? Hash.cyrb53
    function _hashParams(
        params: ParamMap | Ref<ParamMap>,
        action: StoreRepositoryAction,
        options?: { directory?: boolean },
    ) {
        const prefix = options?.directory ? 'directory-' : ''
        return `${prefix}${action}-${hashFunction(
            JSON.stringify(unref(params)),
        )}`
    }

    // key property and key value
    const keyProperty = options.keyProperty ?? ('id' as keyof TResponse)
    let keyPropertyName: string
    if (typeof keyProperty === 'object') {
        keyPropertyName = keyProperty.name
    }
    else if (typeof keyProperty === 'function') {
        keyPropertyName = 'id'
    }
    else {
        keyPropertyName = String(keyProperty)
    }

    function _getKeyValue(
        item: unknown,
    ): AnyKey {
        if (typeof keyProperty === 'object') {
            return keyProperty.get(item as TResponse)
        }
        if (typeof keyProperty === 'function') {
            return keyProperty(item as TResponse)
        }
        return (item as TResponse)[keyProperty] as AnyKey
    }

    function _checkKeyValue(value: unknown) {
        return value !== undefined && value !== null && value !== ''
    }

    return defineStore(name, () => {
        const storeQueries: Ref<Map<string, StoreRepositoryQuery>> = ref(
            new Map(),
        )
        const storeItems: Ref<Map<unknown, TResponse>> = ref(new Map())
        const storeHashes: Ref<Map<string, StoreRepositoryHash>> = ref(
            new Map(),
        )
        // reads in flight by response promise, so that a read joining one
        // takes a lease on it
        const readRequests = new WeakMap<Promise<unknown>, PendingRequest>()

        const _getHash = (
            hash?: string,
            options?: StoreRepositoryReadOptions<
                Parameters<typeof repository.read>[1]
            >,
        ): StoreRepositoryHash | undefined => {
            if (!hash) {
                return undefined
            }
            // get store hash
            const storeHash = storeHashes.value.get(hash)
            if (!storeHash) {
                return undefined
            }
            const persistence = options?.persistence ?? defaultPersistence
            // if store hash is not set
            if (storeHash.timestamp + persistence > Date.now()) {
                return storeHash
            }
            return undefined
        }

        // Names can be reused. An action can release only the link it published.
        type QueryOwner = { name: string, link?: StoreRepositoryQuery, stop?: () => void }
        const publication = createPublication(storeItems, storeHashes, keyPropertyName)
        const _currentHash = publication.current
        const drafts = createDraftOrder<TResponse>()
        const groups = new WeakMap<Set<string>, symbol>()
        const pendingLinks = new Map<string, { owner: QueryOwner, query: StoreRepositoryQuery }>()
        const _linkedHashes = (name: string) =>
            (pendingLinks.get(name)?.query ?? storeQueries.value.get(name))?.storeHashes
        const _prepareLink = (owner: QueryOwner, hashKey: string, group?: boolean) => {
            // A synchronous watcher can append a page before the first link is visible.
            const previous = _linkedHashes(owner.name)
            const hashes = new Set(group ? previous : undefined).add(hashKey)
            // Names and page keys can both be reused after reset. Only pages of
            // the same uninterrupted group may appear in an awaited result.
            if (group) {
                const prior = previous?.size ? groups.get(toRaw(previous)) : undefined
                groups.set(hashes, prior ?? Symbol('page group'))
            }
            return {
                owner,
                hashKey,
                previous: group ? undefined : previous,
                query: { enabled: true, storeHashes: hashes },
                timestamp: Date.now(),
            }
        }
        const _detachPrevious = (queryName: string, previous: Set<string>) => {
            for (const key of previous) {
                if (!_linkedHashes(queryName)?.has(key)) {
                    storeHashes.value.get(key)?.storeQueries.delete(queryName)
                }
            }
        }
        const _linkQuery = (link: ReturnType<typeof _prepareLink>, next?: StoreRepositoryHash) => {
            const { owner, hashKey, previous, query, timestamp } = link
            const queryName = owner.name
            pendingLinks.set(queryName, link)
            try {
                if (next) {
                    publication.retireRead(_currentHash(hashKey))
                    storeHashes.value.set(hashKey, next)
                }
                else {
                    // Joining must not retrigger a synchronous watcher of the entry's identity.
                    const existing = storeHashes.value.get(hashKey)
                    if (!existing) {
                        return
                    }
                    existing.storeQueries.add(queryName)
                    // A synchronous subscriber may already have renewed this entry.
                    existing.timestamp = Math.max(existing.timestamp, timestamp)
                }
                // A query watcher can run cleanUp synchronously when the new link appears.
                if (previous) {
                    _detachPrevious(queryName, previous)
                }
                if (pendingLinks.get(queryName) !== link) {
                    return
                }
            }
            finally {
                pendingLinks.delete(queryName)
            }
            owner.link = query
            storeQueries.value.set(queryName, query)
        }

        type HashUpdate = Partial<Omit<StoreRepositoryHash<TResponse>, 'keys'>> & {
            owner?: QueryOwner
            keys?: AnyKey[]
        }
        const _prepareHash = (
            current: StoreRepositoryHash | undefined,
            {
                owner,
                data,
                keys,
                timestamp,
                params,
                metadata,
                directory,
                status,
                error,
                action = current?.action ?? StoreRepositoryAction.read,
                abort,
                promise,
            }: HashUpdate,
        ) => {
            const isDirectory = directory ?? current?.directory ?? false
            const saved = status === StoreRepositoryStatus.success && action !== StoreRepositoryAction.read
            const subscribers = current?.storeQueries ?? new Set<string>()
            const storeHash: StoreRepositoryHash = {
                storeQueries: owner && !subscribers.has(owner.name)
                    ? new Set(subscribers).add(owner.name)
                    : subscribers,
                timestamp: timestamp ?? Date.now(),
                params: params ?? current?.params ?? {},
                metadata: saved ? metadata : metadata ?? current?.metadata,
                status: status ?? current?.status ?? StoreRepositoryStatus.idle,
                action,
                directory: isDirectory,
                keys: keys ?? current?.keys,
                data: isDirectory ? data ?? current?.data : undefined,
                abort,
                error,
                promise,
            }
            return storeHash
        }

        const _appendRows = (rows: TResponse[], source: { keys?: unknown[], data?: TResponse[] }, committed = false) => {
            for (const key of source.keys ?? []) {
                const row = committed ? publication.committed(key) : storeItems.value.get(key)
                if (row !== undefined) {
                    rows.push(row)
                }
            }
            for (const row of source.data ?? []) {
                rows.push(row)
            }
        }

        type ActionResult = Pick<StoreRepositoryHash<TResponse>, 'status' | 'data' | 'metadata' | 'error'>
        type QuerySnapshot = ActionResult & Pick<StoreRepositoryHash, 'params' | 'timestamp' | 'directory'> & {
            hashKey: string
            query?: StoreRepositoryQuery
        }
        const _cachedRows = (hash: StoreRepositoryHash | undefined) => {
            const data: TResponse[] = []
            if (hash) {
                _appendRows(data, hash as StoreRepositoryHash<TResponse>, true)
            }
            return { data, metadata: hash?.metadata }
        }
        const _prepareRows = (owner: StoreRepositoryHash, data?: TResponse[]): Rows<TResponse> | undefined => {
            if (owner.directory || !data) {
                return undefined
            }
            const keys = data.map(_getKeyValue)
            if (!keys.every(_checkKeyValue)) {
                const method = owner.action === StoreRepositoryAction.read ? 'read' : 'submit'
                throw new Error(`${method}: response must contain a ${keyPropertyName} property`)
            }
            return { keys, data }
        }
        // Validation and result construction cannot notify watchers. Only the
        // publication step may touch the shared row cache and terminal status.
        const _prepareResult = (
            hashKey: string,
            owner: StoreRepositoryHash,
            result: ActionResult,
            fallback: ReturnType<typeof _cachedRows>,
        ) => {
            const rows = _prepareRows(owner, result.data)
            const hash = _currentHash(hashKey) === owner
                ? _prepareHash(owner, { ...result, keys: rows?.keys })
                : undefined
            if (result.data) {
                const metadata = owner.action === StoreRepositoryAction.read
                    ? result.metadata ?? fallback.metadata
                    : result.metadata
                return { hash, rows, result: { ...result, metadata } }
            }
            const cached = hash ? _cachedRows(hash) : fallback
            return { hash, rows, result: { ...result, ...cached } }
        }

        type Settlement = ReturnType<typeof _prepareResult>
        type ReadPromise = ReturnType<typeof repository.read>['responsePromise']
        type ReadListener = (snapshot: QuerySnapshot | undefined) => void
        type ReadCompletion = { listeners: Set<ReadListener>, done: Promise<void>, cancelled: QuerySnapshot }
        // A repository can reuse a displaced promise. Only the exact loading
        // entry owns the cache write; the promise still owns the shared abort.
        const readCompletions = new WeakMap<StoreRepositoryHash, ReadCompletion>()
        const _publishRead = (
            hashKey: string,
            owner: StoreRepositoryHash,
            listeners: Set<ReadListener>,
            { hash, rows, result }: Settlement,
        ) => {
            // An item watcher can edit a row in place or join the read. Preserve
            // the response graph now, but deliver it after all rows are written.
            const receipt = rows && hash ? clone({ data: result.data, metadata: result.metadata, params: owner.params }) : undefined
            const snapshot = result.status === StoreRepositoryStatus.idle
                ? undefined
                : { ...result, params: owner.params, ...receipt, hashKey, directory: owner.directory, timestamp: hash?.timestamp ?? Date.now() }
            publication.read(hashKey, owner, hash, rows, () => {
                for (const capture of listeners) {
                    capture(snapshot)
                }
                listeners.clear()
            })
        }
        const _completeRead = async (
            hashKey: string,
            owner: StoreRepositoryHash,
            promise: ReadPromise,
            listeners: Set<ReadListener>,
            fallback: ReturnType<typeof _cachedRows>,
        ) => {
            let settlement: Settlement
            try {
                const { data, metadata, aborted } = await promise
                if (!aborted && !data) {
                    throw new Error('read: empty response is not allowed')
                }
                const result = aborted
                    ? { status: StoreRepositoryStatus.idle }
                    : { status: StoreRepositoryStatus.success, data, metadata }
                settlement = _prepareResult(hashKey, owner, result, fallback)
            }
            catch (error) {
                settlement = _prepareResult(hashKey, owner, requestFailure(error), fallback)
            }
            _publishRead(hashKey, owner, listeners, settlement)
        }

        const _beginRead = (hashKey: string, loading: StoreRepositoryHash, promise: ReadPromise): ReadCompletion => {
            const listeners = new Set<ReadListener>()
            const fallback = _cachedRows(loading)
            return {
                listeners,
                done: _completeRead(hashKey, loading, promise, listeners, fallback),
                cancelled: {
                    ...fallback,
                    hashKey,
                    status: StoreRepositoryStatus.idle,
                    params: loading.params,
                    timestamp: loading.timestamp,
                    directory: loading.directory,
                    query: { enabled: false, storeHashes: new Set([hashKey]) },
                },
            }
        }

        const _discardPending = (name: string, query: StoreRepositoryQuery) => {
            pendingLinks.delete(name)
            // Removing a previous subscription can itself dispose the replacement.
            // Restore only the pages that still belong to the committed query.
            const current = storeQueries.value.get(name)
            if (current?.enabled) {
                for (const key of current.storeHashes) {
                    if (_linkedHashes(name)?.has(key)) {
                        storeHashes.value.get(key)?.storeQueries.add(name)
                    }
                }
            }
            _detachPrevious(name, query.storeHashes)
        }

        const _disableQuery = (owner: QueryOwner) => {
            const { name, link } = owner
            const pending = pendingLinks.get(name)
            const current = toRaw(storeQueries.value.get(name))
            if (pending?.owner === owner) {
                if (current?.enabled && current !== link) {
                    _discardPending(name, pending.query)
                    return
                }
                pending.query.enabled = false
            }
            if (link && current === link) {
                storeQueries.value.set(name, { ...link, enabled: false })
            }
        }

        const _createOwner = (name?: string, keepAlive?: boolean) => {
            const owner: QueryOwner = { name: name ?? getRandomValues().toString() }
            const cleanup = () => {
                if (!keepAlive) {
                    owner.stop?.()
                    _disableQuery(owner)
                }
            }
            // Even the first loading notification can dispose the creating scope.
            const owned = tryOnScopeDispose(cleanup)
            return { owner, cleanup, release: owned ? undefined : cleanup }
        }

        const _cleanUpQueries = () => {
            pendingLinks.forEach(({ query }, name) => {
                if (!query.enabled) {
                    _discardPending(name, query)
                }
            })
            storeQueries.value.forEach((item, name) => {
                if (item.enabled) {
                    return
                }
                // A loading watcher can sweep the disabled link while its replacement
                // already owns the same hash. Only detach subscriptions no longer used.
                if (!pendingLinks.has(name)) {
                    storeQueries.value.delete(name)
                }
                _detachPrevious(name, item.storeHashes)
            })
        }

        const _cleanUpHashes = () => {
            // During rollback a committed page may not have its reverse link back yet.
            const retained = new Set<string>()
            for (const query of storeQueries.value.values()) {
                if (query.enabled) {
                    query.storeHashes.forEach(key => retained.add(key))
                }
            }
            storeHashes.value.forEach((item, key) => {
                if (item.storeQueries.size === 0 && !retained.has(key)) {
                    publication.retireRead(item)
                    storeHashes.value.delete(key)
                }
            })
        }

        const _cleanUpItems = () => {
            const referencedKeys = publication.referencedKeys()
            storeItems.value.forEach((_item, key) => {
                if (!referencedKeys.has(key)) {
                    storeItems.value.delete(key)
                }
            })
        }

        const cleanUp = () => {
            _cleanUpQueries()
            _cleanUpHashes()
            _cleanUpItems()
        }

        if (cleanUpEvery) {
            const { idle } = useIdle(cleanUpEvery)
            watch(idle, (isIdle) => {
                if (isIdle) {
                    cleanUp()
                }
            })
        }

        const getItemByKey = (key?: AnyKey | Ref<AnyKey | undefined>) =>
            computed(() => storeItems.value.get(unref(key)))

        const getItemsByKeys = (keys: AnyKey[] | Ref<AnyKey[]>) =>
            computed(() => {
                return unref(keys).reduce((acc: TResponse[], key) => {
                    const item = storeItems.value.get(key)
                    if (item) {
                        acc.push(item)
                    }
                    return acc
                }, [])
            })

        const _queryByName = (name: string | Ref<string>, snapshot?: QuerySnapshot) =>
            computed(() => {
                const linked = snapshot?.query ?? storeQueries.value.get(unref(name))
                // An item watcher can unlink the read even before its status is published.
                // A detached snapshot must not reattach the query or use its successor.
                const query = snapshot && !linked?.storeHashes.has(snapshot.hashKey)
                    ? { enabled: false, storeHashes: new Set([snapshot.hashKey]) }
                    : linked
                if (query) {
                    const {
                        directoryRows,
                        normalizedRows,
                        metadata,
                        timestamp,
                        params,
                        isError,
                        isLoading,
                        isSuccess,
                        errors,
                    } = [...query.storeHashes].reduce<{
                        directoryRows: TResponse[]
                        normalizedRows: TResponse[]
                        metadata: ParamMap
                        params: ParamMap
                        timestamp: number
                        isLoading: boolean
                        isError: boolean
                        isSuccess: boolean
                        errors: Error[]
                    }>(
                        (acc, item) => {
                            const source = snapshot?.hashKey === item
                                ? snapshot
                                : storeHashes.value.get(item) as StoreRepositoryHash<TResponse> | undefined
                            if (!source) {
                                return acc
                            }
                            const { timestamp, params, metadata, status, error } = source
                            // Mixed groups put directory rows first, even for snapshots without keys.
                            _appendRows(source.directory ? acc.directoryRows : acc.normalizedRows, source, !!snapshot)
                            acc.metadata = mergeMetadata(acc.metadata, metadata)
                            if (acc.timestamp < timestamp) {
                                acc.timestamp = timestamp
                                acc.params = params
                            }
                            acc.isLoading ||= status === StoreRepositoryStatus.loading
                            acc.isError ||= status === StoreRepositoryStatus.error
                            acc.isSuccess ||= status === StoreRepositoryStatus.success
                            if (status === StoreRepositoryStatus.error && error) {
                                acc.errors.push(error)
                            }
                            return acc
                        },
                        {
                            directoryRows: [],
                            normalizedRows: [],
                            metadata: {},
                            params: {},
                            timestamp: 0,
                            isLoading: false,
                            isError: false,
                            isSuccess: false,
                            errors: [],
                        },
                    )
                    return {
                        ...query,
                        isLoading,
                        isError,
                        isSuccess,
                        errors,
                        metadata,
                        data: directoryRows.length ? directoryRows.concat(normalizedRows) : normalizedRows,
                        timestamp,
                        params,
                    }
                }
                return undefined
            })

        const getQueryByName = (name: string | Ref<string>) => _queryByName(name)

        const _capture = (name: string, snapshot: QuerySnapshot): ReturnType<typeof _queryByName>['value'] => {
            try {
                return snapshotQuery(_queryByName(name, snapshot).value)
            }
            catch {
                // A caller's group may contain unreadable data from another page.
                // Deliver this attempt without blocking the other subscribers.
                return {
                    enabled: snapshot.query?.enabled ?? false,
                    storeHashes: new Set([snapshot.hashKey]),
                    isLoading: false,
                    isError: snapshot.status === StoreRepositoryStatus.error,
                    isSuccess: snapshot.status === StoreRepositoryStatus.success,
                    errors: snapshot.error ? [snapshot.error] : [],
                    data: clone(snapshot.data) ?? [],
                    params: clone(snapshot.params) ?? {},
                    metadata: clone(snapshot.metadata) ?? {},
                    timestamp: snapshot.timestamp,
                }
            }
        }

        const resetQuery = (name: string) => {
            const query = storeQueries.value.get(name)
            const pending = pendingLinks.get(name)
            if (!query && !pending) {
                return
            }
            // Unlike owner cleanup, an explicit reset clears both links by name.
            const previous = new Set(query?.storeHashes)
            pending?.query.storeHashes.forEach(key => previous.add(key))
            pendingLinks.delete(name)
            query?.storeHashes.clear()
            _detachPrevious(name, previous)
            cleanUp()
        }

        const _queryStatus = (storeQuery: ReturnType<typeof getQueryByName>) =>
            computed(() => {
                if (storeQuery.value?.isLoading)
                    return StoreRepositoryStatus.loading
                if (storeQuery.value?.isError)
                    return StoreRepositoryStatus.error
                if (storeQuery.value?.isSuccess)
                    return StoreRepositoryStatus.success
                return StoreRepositoryStatus.idle
            })

        type MutationRequest = ReturnType<Repository<TRequest, TResponse>['create']>
        const _mutationResult = (
            action: StoreRepositoryAction,
            { aborted, data, metadata }: Awaited<MutationRequest['responsePromise']>,
        ): ActionResult => {
            if (aborted) {
                return { status: StoreRepositoryStatus.idle }
            }
            if (action === StoreRepositoryAction.remove) {
                return { status: StoreRepositoryStatus.success }
            }
            if (!data) {
                throw new Error('submit: empty response is not allowed')
            }
            return { status: StoreRepositoryStatus.success, data, metadata }
        }

        const _mutationSnapshot = (
            name: string,
            hashKey: string,
            params: ParamMap,
            result: ActionResult,
            timestamp: number,
            enabled: boolean,
        ) => ({
            aborted: result.status === StoreRepositoryStatus.idle,
            query: _capture(name, {
                ...result,
                hashKey,
                params,
                timestamp,
                directory: false,
                query: { enabled, storeHashes: new Set([hashKey]) },
            }),
        })

        const _publishMutation = (name: string, hashKey: string, loading: StoreRepositoryHash, { hash, rows, result }: Settlement) => {
            const current = storeQueries.value.get(name)
            const enabled = !!current?.enabled && current.storeHashes.has(hashKey)
            const snapshot = _mutationSnapshot(name, hashKey, loading.params, result, hash?.timestamp ?? Date.now(), enabled)
            const removed = loading.action === StoreRepositoryAction.remove && result.status === StoreRepositoryStatus.success
            publication.mutation(hashKey, loading, hash, rows, removed)
            return snapshot
        }

        const _createMutation = (owner: QueryOwner) => {
            // Cancellation belongs to the action, not to other callers of the same hash.
            let lease: RequestLease | undefined
            const dispatch = (hashKey: string, loading: StoreRepositoryHash, send: () => MutationRequest) => {
                const prior = _currentHash(hashKey)
                const link = _linkedHashes(owner.name)
                const { abort, responsePromise } = send()
                const own = new PendingRequest(abort).lease(hashKey)
                if (_currentHash(hashKey) === prior) {
                    lease = own
                    Object.assign(loading, { abort, promise: responsePromise })
                    _linkQuery(_prepareLink(owner, hashKey), loading)
                }
                else if (_linkedHashes(owner.name) === link) {
                    // A nested submit acquired the hash, but this name still needs
                    // a subscription to its live state, not ownership of the write.
                    lease = own
                    _linkQuery(_prepareLink(owner, hashKey))
                }
                return { own, responsePromise }
            }
            return async (
                action: StoreRepositoryAction,
                params: ParamMap,
                send: () => MutationRequest,
                finishDraft?: ReturnType<typeof drafts.begin>,
            ) => {
                const hashKey = _hashParams(params, action)
                if (lease && lease.hashKey !== hashKey) {
                    lease.release()
                    lease = undefined
                }
                const current = _currentHash(hashKey)
                const loading = _prepareHash(current, { owner, params, action, status: StoreRepositoryStatus.loading })
                const fallback = _cachedRows(loading)
                // Repository adapters may synchronously start another operation.
                publication.begin(loading)
                let own: RequestLease | undefined
                try {
                    let settlement: Settlement
                    try {
                        const request = dispatch(hashKey, loading, send)
                        own = request.own
                        const result = _mutationResult(action, await request.responsePromise)
                        settlement = _prepareResult(hashKey, loading, result, fallback)
                    }
                    catch (error) {
                        if (!own && _currentHash(hashKey) === current) {
                            const hash = _prepareHash(loading, requestFailure(error))
                            const result = { status: hash.status, error: hash.error, ...fallback }
                            const snapshot = _mutationSnapshot(owner.name, hashKey, params, result, hash.timestamp, true)
                            _linkQuery(_prepareLink(owner, hashKey), hash)
                            finishDraft?.()
                            return snapshot
                        }
                        settlement = _prepareResult(hashKey, loading, requestFailure(error), fallback)
                    }
                    const snapshot = _publishMutation(owner.name, hashKey, loading, settlement)
                    const { rows } = settlement
                    const created = action === StoreRepositoryAction.create && rows?.keys.length === 1
                    finishDraft?.(rows?.data, created ? rows.keys[0] : undefined)
                    return snapshot
                }
                finally {
                    publication.finish(loading)
                    if (lease === own) {
                        lease = undefined
                    }
                }
            }
        }

        const read = (
            params: Ref<ParamMap> | ParamMap = {},
            {
                repositoryOptions,
                ...options
            }: StoreRepositoryReadOptions<
                Parameters<typeof repository.read>[1]
            > = {},
        ) => {
            const { owner, cleanup, release } = _createOwner(options.name, options.keepAlive)
            const storeQuery = getQueryByName(owner.name)
            const executeReturn = (aborted = false, snapshot?: QuerySnapshot) => {
                const query = snapshot ? _capture(owner.name, snapshot) : snapshotQuery(storeQuery.value)
                return {
                    query,
                    data: query?.data ?? [],
                    item: query?.data?.[0],
                    metadata: query?.metadata,
                    errors: query?.errors ?? [],
                    error: query?.errors?.[0],
                    isSuccess: query?.isSuccess ?? false,
                    isError: query?.isError ?? false,
                    aborted,
                }
            }
            // Cache hits and request construction failures have no pending completion.
            // Capture the incoming group before publishing either side of the link.
            const immediateSnapshot = (hashKey: string, hash: StoreRepositoryHash) => {
                const link = _prepareLink(owner, hashKey, options.group)
                const cached = hash.status === StoreRepositoryStatus.success
                const result = executeReturn(false, {
                    ...hash as StoreRepositoryHash<TResponse>,
                    hashKey,
                    query: link.query,
                    timestamp: cached ? link.timestamp : hash.timestamp,
                })
                _linkQuery(link, cached ? undefined : hash)
                return result
            }
            const reset = () => {
                resetQuery(owner.name)
            }
            // the requests this query waits on, sent by it or joined: one
            // without `group`, which keeps every hash it reads
            const leases = new Set<RequestLease>()
            const releaseLeases = (keep?: (lease: RequestLease) => boolean) => {
                leases.forEach((lease) => {
                    if (!keep?.(lease)) {
                        lease.release()
                        leases.delete(lease)
                    }
                })
            }
            const snapshotLink = (hashKey: string, group?: symbol) => {
                const current = storeQueries.value.get(owner.name)
                const linked = current?.storeHashes.has(hashKey) ? current : undefined
                if (linked && group && groups.get(toRaw(linked.storeHashes)) === group) {
                    return linked
                }
                return { enabled: linked?.enabled ?? false, storeHashes: new Set([hashKey]) }
            }
            const settledSnapshot = async (completion: ReadCompletion, own?: RequestLease, loading?: StoreRepositoryHash) => {
                const { hashKey } = completion.cancelled
                const link = _prepareLink(owner, hashKey, options.group)
                const group = groups.get(link.query.storeHashes)
                let snapshot: ReturnType<typeof executeReturn> | undefined
                completion.listeners.add((result) => {
                    if (own) {
                        leases.delete(own)
                    }
                    snapshot = !result || own?.released
                        ? executeReturn(true, completion.cancelled)
                        : executeReturn(false, { ...result, query: snapshotLink(hashKey, group) })
                })
                _linkQuery(link, loading)
                await completion.done
                return snapshot ?? executeReturn(true, completion.cancelled)
            }
            // execute function
            const execute = async (
                newParamsOrForceExecute?: ParamMap | boolean,
                newRepositoryOptionsOrForceExecute?: Parameters<
					typeof repository.read
                >[1] | boolean,
            ) => {
                let newParams: ParamMap | undefined
                let newRepositoryOptions:
                    | Parameters<typeof repository.read>[1]
                    | undefined
                let forceExecute = false
                if (typeof newParamsOrForceExecute === 'boolean') {
                    forceExecute = newParamsOrForceExecute
                }
                else {
                    newParams = newParamsOrForceExecute
                }
                if (typeof newRepositoryOptionsOrForceExecute === 'boolean') {
                    forceExecute = newRepositoryOptionsOrForceExecute
                }
                else {
                    newRepositoryOptions = newRepositoryOptionsOrForceExecute
                }
                if (!newParams && isRef(params)) {
                    newParams = params
                }
                if (!newParams && storeQuery.value) {
                    newParams = storeQuery.value.params
                }
                if (!newParams) {
                    newParams = params ?? {}
                }
                newParams = unref(newParams)
                newParams = clone({ ...defaultParameters, ...newParams })
                // reset query
                if (
                    options?.resetWhen
                    && ((isRef(options.resetWhen) && options.resetWhen.value)
                        || (typeof options.resetWhen === 'function'
                            && options.resetWhen(
                                newParams,
                                storeQuery.value?.params,
                            )))
                ) {
                    reset()
                }
                // create hash
                const hashKey = _hashParams(
                    newParams,
                    StoreRepositoryAction.read,
                    options,
                )
                // release the requests of the old params: each one is aborted
                // unless another query waits on it
                if (!options?.group) {
                    releaseLeases(lease => lease.hashKey === hashKey)
                }
                // a request aborted but not settled yet cannot be joined, and
                // the repository may still hand it back for the same key
                const current = _currentHash(hashKey)
                const inFlight = current?.promise
                const replacesAborted = !!inFlight && readRequests.get(inFlight)?.aborted === true
                const pending = current && readCompletions.get(current)
                const storeHash = _getHash(hashKey, options)
                // check if hash is already set
                if (
                    storeHash
                    && !replacesAborted
                    && ((storeHash.status === StoreRepositoryStatus.loading && pending)
                        || (storeHash.status === StoreRepositoryStatus.success
                            && !forceExecute))
                ) {
                    const promise = storeHash.promise
                    if (!promise || !pending) {
                        return immediateSnapshot(hashKey, storeHash)
                    }
                    // join the request in flight: with a lease of this query,
                    // the query that sent it can no longer abort it alone
                    const request = readRequests.get(promise)
                    let own = [...leases].find(lease => lease.request === request)
                    if (!own && request) {
                        own = request.lease(hashKey)
                        // an older request on this hash (expired persistence),
                        // released once this query waits on the new one
                        if (!options?.group) {
                            releaseLeases()
                        }
                        leases.add(own)
                    }
                    return settledSnapshot(pending, own)
                }
                const repositoryReadOptions = newRepositoryOptions ?? unref(repositoryOptions)
                const loading = _prepareHash(current, {
                    owner,
                    params: newParams,
                    directory: options.directory,
                    status: StoreRepositoryStatus.loading,
                })
                publication.begin(loading)
                let request: ReturnType<typeof repository.read>
                try {
                    request = repository.read(newParams, {
                        key: hashKey,
                        ...repositoryReadOptions,
                        // without a key, a new request instead of the aborted one
                        ...(replacesAborted ? { key: false } : {}),
                    })
                }
                catch (error) {
                    publication.finish(loading)
                    const hash = _prepareHash(loading, requestFailure(error))
                    if (_currentHash(hashKey) !== current) {
                        return executeReturn(false, { ...hash as StoreRepositoryHash<TResponse>, hashKey, query: snapshotLink(hashKey) })
                    }
                    return immediateSnapshot(hashKey, hash)
                }
                const { responsePromise, abort } = request
                // a repository may hand back a request in flight for the same
                // key: its leases are counted on the same pending request
                let pendingRequest = readRequests.get(responsePromise)
                if (!pendingRequest) {
                    pendingRequest = new PendingRequest(abort)
                    readRequests.set(responsePromise, pendingRequest)
                }
                const own = pendingRequest.lease(hashKey)
                // an older request on this hash (expired persistence), released
                // once this query waits on the new one: the two may share their
                // fetch, or be the same request
                if (!options?.group) {
                    releaseLeases()
                }
                leases.add(own)
                if (responsePromise === inFlight && pending) {
                    publication.finish(loading)
                    return settledSnapshot(pending, own)
                }
                Object.assign(loading, { abort, promise: responsePromise })
                const completion = _beginRead(hashKey, loading, responsePromise)
                if (_currentHash(hashKey) !== current) {
                    publication.retireRead(loading)
                    return settledSnapshot(completion, own)
                }
                readCompletions.set(loading, completion)
                return settledSnapshot(completion, own, loading)
            }
            const { stop, ignoreUpdates, execution } = initAutoExecuteReadHandlers(
                params,
                execute,
                {
                    ...options,
                    autoExecuteDebounce:
						options?.autoExecuteDebounce ?? defaultDebounce,
                },
            )
            owner.stop = stop
            return toAwaitable({
                query: storeQuery,
                status: _queryStatus(storeQuery),
                isLoading: computed(() => storeQuery.value?.isLoading ?? false),
                isError: computed(() => storeQuery.value?.isError ?? false),
                isSuccess: computed(() => storeQuery.value?.isSuccess ?? false),
                error: computed(() => storeQuery.value?.errors?.[0]),
                errors: computed(() => storeQuery.value?.errors ?? []),
                data: computed(() => storeQuery.value?.data ?? []),
                item: computed(() => storeQuery.value?.data?.[0]),
                metadata: computed(() => storeQuery.value?.metadata),
                execute,
                stop,
                ignoreUpdates,
                cleanup,
                reset,
            }, execution, executeReturn, release)
        }

        const ReadProvider = markRaw(
            defineComponent({
                name: 'StoreRepositoryReadProvider',
                props: {
                    params: {
                        type: Object as PropType<ParamMap>,
                        default: undefined,
                    },
                    options: {
                        type: Object as PropType<
                            StoreRepositoryReadOptions<
                                Parameters<typeof repository.read>[1]
                            >
                        >,
                        default: undefined,
                    },
                },
                setup(props, { slots, expose }) {
                    const { params, options } = toRefs(props)
                    // not thenable: an async function returning the component
                    // instance would resolve to the snapshot instead
                    const { then: _then, ...toExpose } = read(params, options.value)
                    expose(toExpose)
                    onBeforeUnmount(() => {
                        toExpose.cleanup()
                    })
                    return () => {
                        const slot = slots.default?.({
                            status: toExpose.status.value,
                            isLoading: toExpose.isLoading.value,
                            isError: toExpose.isError.value,
                            isSuccess: toExpose.isSuccess.value,
                            error: toExpose.error.value,
                            errors: toExpose.errors.value,
                            query: toExpose.query.value,
                            data: toExpose.data.value,
                            item: toExpose.item.value,
                            metadata: toExpose.metadata.value,
                            execute: toExpose.execute,
                            stop: toExpose.stop,
                            ignoreUpdates: toExpose.ignoreUpdates,
                            cleanup: toExpose.cleanup,
                            reset: toExpose.reset,
                        })
                        return slot ?? slots.default
                    }
                },
            }),
        )

        type SubmitPayload = TRequest | TRequest[]
        const submit = (
            payload: Ref<SubmitPayload | undefined> | SubmitPayload | undefined,
            params: Ref<ParamMap> | ParamMap = {},
            {
                repositoryOptions,
                ...options
            }: StoreRepositorySubmitOptions<
                TRequest,
                Parameters<typeof repository.create>[2]
            > = {},
        ) => {
            const { owner, cleanup, release } = _createOwner(options.name, options.keepAlive)
            const storeQuery = getQueryByName(owner.name)

            const executeReturn = (aborted = false, query = snapshotQuery(storeQuery.value)) => ({
                query,
                data: query?.data ?? [],
                item: query?.data?.[0],
                metadata: query?.metadata,
                errors: query?.errors ?? [],
                error: query?.errors?.[0],
                isSuccess: query?.isSuccess ?? false,
                isError: query?.isError ?? false,
                aborted,
            })
            const mutate = _createMutation(owner)
            // Manual and debounced executions need not run in the editor's scope.
            const editor = getCurrentScope()
            type RequestOptions = Parameters<typeof repository.create>[2]
            const destination = (target = unref(params) as ParamMap, requestOptions = unref(repositoryOptions)) => ({
                params: { ...defaultParameters, ...target },
                explicitKey: _checkKeyValue(target?.[keyPropertyName]),
                requestOptions,
            })
            type Destination = ReturnType<typeof destination>
            const writePayload = (value: SubmitPayload | undefined, target: Destination) => {
                if (editor?.active !== false && isRef(payload) && isModelEcho(target, destination())) {
                    drafts.inherit(payload, value)
                    // SubmitProvider emits update:modelValue through the ref setter.
                    // eslint-disable-next-line ts/no-use-before-define
                    ignoreUpdates(() => {
                        payload.value = value
                    })
                }
            }
            // A getter's name is a request parameter, not a writable path.
            const field = typeof keyProperty === 'function' || typeof keyProperty === 'object' ? undefined : keyProperty
            const matchesDraft = (draft: SubmitPayload | undefined, data: SubmitPayload) => {
                if (draft === undefined || toRaw(data) === toRaw(draft)) {
                    return true
                }
                if (Array.isArray(data) || Array.isArray(draft)) {
                    return isModelEcho(draft, data)
                }
                try {
                    const key = _getKeyValue(data)
                    const original = _getKeyValue(draft)
                    if (_checkKeyValue(key) || _checkKeyValue(original)) {
                        return key === original
                    }
                    return options.bindCreatePayload === true || isModelEcho(draft, data)
                }
                catch {
                    // A valid explicit payload can outlive the form's key getter.
                    return false
                }
            }
            type WriteBack = 'full' | 'key' | 'none'
            const trackSubmission = (data: SubmitPayload, target: Destination, mode: WriteBack) => {
                if (!isRef(payload) || options.disablePayloadSync || mode === 'none') {
                    return undefined
                }
                if (mode === 'full' && !matchesDraft(payload.value, data)) {
                    return undefined
                }
                const draft = payload.value
                const sync = (rows: TResponse[]) => {
                    const value = Array.isArray(draft ?? data) ? rows : rows[0]
                    writePayload(clone(value) as unknown as SubmitPayload, target)
                }
                const reconcile = (key: AnyKey) => {
                    if (!draft || Array.isArray(draft) || field === undefined || _checkKeyValue(_getKeyValue(draft))) {
                        return
                    }
                    writePayload({ ...draft, [field]: key }, target)
                }
                const baseline = mode === 'key' && data && typeof data === 'object' ? data : undefined
                return drafts.begin(payload, target, sync, reconcile, baseline)
            }
            const withRecoveredKey = (data: SubmitPayload, target: Destination): SubmitPayload => {
                if (!isRef(payload) || options.disablePayloadSync || field === undefined || Array.isArray(data) || unref(options.action) === 'create') {
                    return data
                }
                const identity = drafts.identityFor(payload)
                if (!identity || !isModelEcho(identity.target, target) || _checkKeyValue(_getKeyValue(data)) || !matchesDraft(payload.value, data)) {
                    return data
                }
                return { ...data, [field]: identity.key }
            }

            // An ID supplied by the caller is not an inferred ID. In particular,
            // a keyed PUT in flight at A must not suppress a keyed edit at B.
            const inferredOrigin = (data: SubmitPayload | undefined, previous?: Destination) => {
                if (data == null || Array.isArray(data) || unref(options.action)) {
                    return undefined
                }
                const key = _getKeyValue(data)
                const identity = isRef(payload) ? drafts.identityFor(payload, true) : undefined
                if (!_checkKeyValue(key)) {
                    return previous ?? (identity && matchesDraft(unref(payload), data) ? identity.target : undefined)
                }
                return key === identity?.key && toRaw(data) === toRaw(unref(payload)) ? identity?.target : undefined
            }
            type SaveResult = ReturnType<typeof executeReturn>
            const pending = new WeakMap<object, { target: Destination, task: Promise<SaveResult> }>()
            const run = async (
                newData: SubmitPayload | undefined,
                target: Destination,
                mode: WriteBack,
            ) => {
                // The ID added to a request does not belong to the destination.
                const newParams = { ...target.params }
                if (
                    newData == null || newData === ''
                    || (Array.isArray(newData) && newData.length === 0)
                ) {
                    return executeReturn()
                }
                const submitted = newData
                newData = mode === 'full' ? withRecoveredKey(submitted, target) : submitted
                // A store default is a fallback, not an explicit routing override.
                if (!target.explicitKey && !Array.isArray(newData)) {
                    const key = _getKeyValue(newData)
                    if (_checkKeyValue(key)) {
                        newParams[keyPropertyName] = key
                    }
                }
                const optionsAction = unref(options.action)
                let action: StoreRepositoryAction | undefined = optionsAction ? StoreRepositoryAction[optionsAction] : undefined
                if (!action) {
                    if (!Array.isArray(newData)) {
                        action = _checkKeyValue(_getKeyValue(newData))
                            ? StoreRepositoryAction.update
                            : StoreRepositoryAction.create
                    }
                    else {
                        action = newData.every(item =>
                            _checkKeyValue(_getKeyValue(item)),
                        )
                            ? StoreRepositoryAction.update
                            : StoreRepositoryAction.create
                    }
                }
                const send = () => action === StoreRepositoryAction.update
                    ? repository.update(newData, newParams, target.requestOptions)
                    : repository.create(newData, newParams, target.requestOptions)
                const finishDraft = trackSubmission(submitted, target, mode)
                // An edit queued before switching records must not abort a newer
                // manual write to the record now displayed in the editor.
                const save = mode === 'full' ? mutate : _createMutation(owner)
                const { aborted, query } = await save(action, newParams, send, finishDraft)
                return executeReturn(aborted, query)
            }
            const recordFor = (data?: SubmitPayload) => data && typeof data === 'object' ? toRaw(data) : owner
            const sendSave = (record: object, data: SubmitPayload | undefined, target: Destination, mode: WriteBack = 'full') => {
                const task = run(data, target, mode)
                pending.set(record, { target, task })
                const done = () => {
                    if (pending.get(record)?.task === task) {
                        pending.delete(record)
                    }
                }
                void task.then(done, done)
                return task
            }
            const submitNow = async (data = unref(payload), paramsOverride?: ParamMap, requestOptions?: RequestOptions) => {
                const target = clone(destination(paramsOverride, requestOptions))
                const origin = inferredOrigin(data)
                if (origin && !isModelEcho(origin, target)) {
                    const { aborted, query } = await mutate(StoreRepositoryAction.update, target.params, () => {
                        throw new Error('submit: the generated ID belongs to another destination')
                    })
                    return executeReturn(aborted, query)
                }
                return sendSave(recordFor(data), data, target)
            }

            const queuedInput = (data: SubmitPayload, target: Destination, result?: SaveResult, confirmed?: AnyKey) => {
                if (unref(options.action) || Array.isArray(data) || _checkKeyValue(_getKeyValue(data)) || (!result && confirmed === undefined)) {
                    return data
                }
                if (result && (!result.isSuccess || result.aborted)) {
                    return undefined
                }
                const key = result?.data.length === 1 ? _getKeyValue(result.data[0]) : confirmed
                if (field === undefined || key === undefined) {
                    options.onAutosaveSkipped?.('missing-key', data, target.params)
                    return undefined
                }
                return { ...data, [field]: key }
            }
            const queuedWriteBack = (record: object, input: SubmitPayload, live: SubmitPayload | undefined, target: Destination): WriteBack => {
                if (!isModelEcho(target, destination())) {
                    return 'none'
                }
                const keyless = input && typeof input === 'object' && !Array.isArray(input) && !_checkKeyValue(_getKeyValue(input))
                if (keyless && (record !== recordFor(live) || _checkKeyValue(_getKeyValue(live)))) {
                    return 'none'
                }
                if (isModelEcho(input, live)) {
                    return 'full'
                }
                // An ignored in-place edit predates the request watcher. Adopt
                // only the ID of this create, never the older response body.
                return keyless && unref(options.action) !== 'update' ? 'key' : 'none'
            }
            let queuedFor: object | undefined
            const prepareSave = () => {
                const source = unref(payload)
                const record = recordFor(source)
                queuedFor = record
                const data = clone(source)
                const target = clone(destination())
                const action = unref(options.action)
                const previous = pending.get(record)
                const identity = isRef(payload) ? drafts.identityFor(payload) : undefined
                // An ID is local to the destination that assigned it, even when
                // the form reuses the same object for two teams.
                const origin = inferredOrigin(source, previous?.target)
                return async (current: () => boolean) => {
                    if (!current() || data == null || action !== unref(options.action)) {
                        return
                    }
                    if (origin && !isModelEcho(origin, target)) {
                        queuedFor = undefined
                        options.onAutosaveSkipped?.('target-mismatch', data, target.params)
                        return
                    }
                    const result = previous && await previous.task
                    if (!current() || action !== unref(options.action)) {
                        return
                    }
                    queuedFor = undefined
                    const input = queuedInput(data, target, result, identity?.key)
                    if (input == null) {
                        return
                    }
                    const live = unref(payload)
                    const mode = queuedWriteBack(record, input, live, target)
                    await sendSave(mode === 'full' ? recordFor(live) : record, input, target, mode)
                }
            }
            const { stop, ignoreUpdates, execution, cancel } = initAutoExecuteSubmitHandlers(
                payload,
                params,
                submitNow,
                { ...options, autoExecuteDebounce: options.autoExecuteDebounce ?? defaultDebounce },
                prepareSave,
            )
            const execute = (newData?: SubmitPayload, newParams?: ParamMap, newRepositoryOptions?: RequestOptions) => {
                if (queuedFor === recordFor(newData ?? unref(payload))) {
                    cancel()
                    queuedFor = undefined
                }
                return submitNow(newData, newParams, newRepositoryOptions)
            }
            owner.stop = stop
            return toAwaitable({
                query: storeQuery,
                status: _queryStatus(storeQuery),
                isLoading: computed(() => storeQuery.value?.isLoading ?? false),
                isError: computed(() => storeQuery.value?.isError ?? false),
                isSuccess: computed(() => storeQuery.value?.isSuccess ?? false),
                errors: computed(() => storeQuery.value?.errors ?? []),
                error: computed(() => storeQuery.value?.errors?.[0]),
                data: computed(() => storeQuery.value?.data ?? []),
                item: computed(() => storeQuery.value?.data?.[0]),
                metadata: computed(() => storeQuery.value?.metadata),
                execute,
                stop,
                ignoreUpdates,
                cleanup,
            }, execution, executeReturn, release)
        }

        const bindSubmitModel = (
            parent: Ref<SubmitPayload | undefined>,
            params: Ref<ParamMap | undefined>,
            options: Parameters<typeof submit>[2],
            emit: (value: SubmitPayload | undefined) => void,
        ) => {
            const model = shallowRef(parent.value)
            const target = shallowRef(params.value)
            // Keep at most the last two unacknowledged values. A parent can copy
            // an emission or apply the preceding one after its successor.
            const echoes: (SubmitPayload | undefined)[] = []
            const local = computed({
                get: () => model.value,
                set: (value) => {
                    model.value = value
                    echoes.push(clone(value))
                    if (echoes.length > 2) {
                        echoes.shift()
                    }
                    emit(value)
                },
            }) as Ref<SubmitPayload | undefined>
            const { then: _then, ignoreUpdates, ...state } = submit(local, target as Ref<ParamMap>, options)
            let ignoringParent = false
            const fromParent = (update: () => void) => ignoringParent ? ignoreUpdates(update) : update()
            watch(params, value => fromParent(() => {
                target.value = value
            }), { flush: 'sync' })
            const accept = (value: SubmitPayload | undefined, previous: SubmitPayload | undefined) => {
                const echo = value === previous ? -1 : echoes.findIndex(item => isModelEcho(item, value))
                if (echo !== -1) {
                    echoes.splice(echo, 1)
                    if (isModelEcho(model.value, value)) {
                        drafts.inherit(local, value)
                        ignoreUpdates(() => {
                            model.value = value
                        })
                    }
                    return
                }
                fromParent(() => {
                    model.value = value
                })
            }
            const observed = observeDraft(() => watch(parent, accept, { deep: true, flush: 'sync' }))
            if (!observed) {
                watch(parent, accept, { flush: 'sync' })
            }
            return {
                ...state,
                ignoreUpdates: (update: () => void) => {
                    // A change made through the slot reaches props on the next render.
                    ignoreUpdates(update)
                    ignoringParent = true
                    void nextTick(() => {
                        ignoringParent = false
                    })
                },
            }
        }

        const SubmitProvider = markRaw(
            defineComponent({
                name: 'StoreRepositorySubmitProvider',
                props: {
                    modelValue: {
                        type: Object as PropType<SubmitPayload>,
                        default: undefined,
                    },
                    params: {
                        type: Object as PropType<ParamMap>,
                        default: undefined,
                    },
                    options: {
                        type: Object as PropType<
                            StoreRepositorySubmitOptions<
                                TRequest,
                                Parameters<typeof repository.create>[2]
                            >
                        >,
                        default: () => ({
                            immediate: false,
                        }),
                    },
                },
                emits: ['update:modelValue'],
                setup(props, { slots, expose, emit }) {
                    const { modelValue, params, options } = toRefs(props)
                    const toExpose = bindSubmitModel(modelValue, params, options.value, value => emit('update:modelValue', value))
                    expose(toExpose)
                    onBeforeUnmount(() => {
                        toExpose.cleanup()
                    })
                    return () => {
                        const slot = slots.default?.({
                            status: toExpose.status.value,
                            isLoading: toExpose.isLoading.value,
                            isError: toExpose.isError.value,
                            isSuccess: toExpose.isSuccess.value,
                            error: toExpose.error.value,
                            errors: toExpose.errors.value,
                            query: toExpose.query.value,
                            data: toExpose.data.value,
                            item: toExpose.item.value,
                            metadata: toExpose.metadata.value,
                            execute: toExpose.execute,
                            stop: toExpose.stop,
                            ignoreUpdates: toExpose.ignoreUpdates,
                            cleanup: toExpose.cleanup,
                        })
                        return slot ?? slots.default
                    }
                },
            }),
        )

        const remove = (
            params?: Ref<ParamMap> | ParamMap,
            {
                name,
                keepAlive,
                immediate = true,
                repositoryOptions,
            }: StoreRepositoryRemoveOptions<
                Parameters<typeof repository.remove>[1]
            > = {},
        ) => {
            const { owner, cleanup, release } = _createOwner(name, keepAlive)
            const storeQuery = getQueryByName(owner.name)
            const executeReturn = (aborted = false, query = snapshotQuery(storeQuery.value)) => ({
                query,
                metadata: query?.metadata,
                errors: query?.errors ?? [],
                error: query?.errors?.[0],
                isSuccess: query?.isSuccess ?? false,
                isError: query?.isError ?? false,
                aborted,
            })
            const mutate = _createMutation(owner)

            // execute function
            const execute = async (
                newParams?: ParamMap,
                newRepositoryOptions?: Parameters<typeof repository.remove>[1],
            ) => {
                newParams = clone({ ...defaultParameters, ...newParams ?? unref(params) })
                const repositoryRemoveOptions = newRepositoryOptions ?? unref(repositoryOptions)
                const { aborted, query } = await mutate(
                    StoreRepositoryAction.remove,
                    newParams,
                    () => repository.remove(newParams, repositoryRemoveOptions),
                )
                return executeReturn(aborted, query)
            }
            // execute immediately: awaiting the action settles on this execution
            const execution = immediate ? execute() : undefined
            return toAwaitable({
                query: storeQuery,
                status: _queryStatus(storeQuery),
                isLoading: computed(() => storeQuery.value?.isLoading ?? false),
                isError: computed(() => storeQuery.value?.isError ?? false),
                isSuccess: computed(() => storeQuery.value?.isSuccess ?? false),
                errors: computed(() => storeQuery.value?.errors ?? []),
                error: computed(() => storeQuery.value?.errors?.[0]),
                execute,
                cleanup,
            }, execution, executeReturn, release)
        }

        const RemoveProvider = markRaw(
            defineComponent({
                name: 'StoreRepositoryRemoveProvider',
                props: {
                    params: {
                        type: Object as PropType<ParamMap>,
                        default: undefined,
                    },
                    options: {
                        type: Object as PropType<
                            StoreRepositoryRemoveOptions<
                                Parameters<typeof repository.remove>[1]
                            >
                        >,
                        default: () => ({
                            immediate: false,
                        }),
                    },
                },
                setup(props, { slots, expose }) {
                    const { params, options } = toRefs(props)
                    // not thenable: an async function returning the component
                    // instance would resolve to the snapshot instead
                    const { then: _then, ...toExpose } = remove(params, options.value)
                    expose(toExpose)
                    return () => {
                        const slot = slots.default?.({
                            status: toExpose.status.value,
                            isLoading: toExpose.isLoading.value,
                            isError: toExpose.isError.value,
                            isSuccess: toExpose.isSuccess.value,
                            error: toExpose.error.value,
                            errors: toExpose.errors.value,
                            query: toExpose.query.value,
                            execute: toExpose.execute,
                            cleanup: toExpose.cleanup,
                        })
                        return slot ?? slots.default
                    }
                },
            }),
        )

        return {
            queries: storeQueries,
            items: storeItems,
            hashes: storeHashes,
            read,
            submit,
            remove,
            getQueryByName,
            getItemByKey,
            getItemsByKeys,
            cleanUp,
            resetQuery,
            ReadProvider: ReadProvider as Raw<
                /**
                 * An hack to add types to the default slot
                 */
                GetInnerRaw<typeof ReadProvider> & {

                    new (): {
                        $slots: {
                            default: (_: {
                                status: StoreRepositoryStatus
                                isLoading: boolean
                                isError: boolean
                                isSuccess: boolean
                                error: Error | undefined
                                errors: Error[]
                                query: StoreRepositoryQuery | undefined
                                data: TResponse[]
                                item: TResponse | undefined
                                metadata: ParamMap | undefined
                                execute: (
                                    newParamsOrForceExecute?:
                                        | ParamMap
                                        | boolean,
                                    newRepositoryOptionsOrForceExecute?: Parameters<
										typeof repository.read
                                    >[1] | boolean,
                                ) => Promise<{
                                    query: StoreRepositoryQuery | undefined
                                    data: TResponse[]
                                    item: TResponse | undefined
                                    metadata: ParamMap | undefined
                                    errors: Error[]
                                    error: Error | undefined
                                    isSuccess: boolean
                                    isError: boolean
                                    aborted: boolean
                                }>
                                stop: () => void
                                ignoreUpdates: (callback: () => void) => void
                                cleanup: () => void
                                reset: () => void

                            }) => any
                        }
                    }
                }
            >,
            SubmitProvider,
            RemoveProvider,
        }
    })
}

export {
    StoreRepositoryAction,
    StoreRepositoryStatus,
} from './constants'

export type {
    ParamMap,
    StoreRepositoryHash,
    StoreRepositoryOptions,
    StoreRepositoryQuery,
    StoreRepositoryReadOptions,
    StoreRepositoryRemoveOptions,
    StoreRepositorySubmitAction,
    StoreRepositorySubmitOptions,
} from './types'

import type { Repository, RepositoryHttp } from '@volverjs/data'
import type { PropType, Raw, Ref } from 'vue'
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
    isRef,
    markRaw,
    onBeforeUnmount,
    ref,
    toRaw,
    toRefs,
    unref,
    watch,
} from 'vue'
import { StoreRepositoryAction, StoreRepositoryStatus } from './constants'
import {
    clone,
    getRandomValues,
    initAutoExecuteReadHandlers,
    initAutoExecuteSubmitHandlers,
    PendingRequest,
    toAwaitable,
} from './utilities'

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
        const pendingLinks = new Map<string, { owner: QueryOwner, query: StoreRepositoryQuery }>()
        const _linkedHashes = (name: string) =>
            (pendingLinks.get(name)?.query ?? storeQueries.value.get(name))?.storeHashes
        const _prepareLink = (owner: QueryOwner, hashKey: string, group?: boolean) => {
            // A synchronous watcher can append a page before the first link is visible.
            const previous = _linkedHashes(owner.name)
            const hashes = new Set(group ? previous : undefined).add(hashKey)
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

        const _currentHash = (hashKey: string) => toRaw(storeHashes.value.get(hashKey))

        // Synchronous item watchers can sweep before the hash publishes its new keys.
        const pendingKeys = new WeakMap<StoreRepositoryHash, unknown[]>()
        const _cacheRows = (hashKey: string, owner: StoreRepositoryHash | undefined, data: TResponse[]) => {
            const keys: unknown[] = []
            if (owner) {
                pendingKeys.set(owner, keys)
            }
            try {
                for (const item of data) {
                    const key = _getKeyValue(item)
                    // Writing one row can synchronously start a replacement request.
                    if (_currentHash(hashKey) !== owner) {
                        break
                    }
                    if (_checkKeyValue(key)) {
                        keys.push(key)
                        storeItems.value.set(key, item)
                    }
                }
                return keys
            }
            finally {
                if (owner) {
                    pendingKeys.delete(owner)
                }
            }
        }

        type HashUpdate = Partial<StoreRepositoryHash<TResponse>> & {
            owner?: QueryOwner
        }
        const _prepareHash = (
            hashKey: string,
            current: StoreRepositoryHash | undefined,
            {
                owner,
                data,
                timestamp,
                params,
                metadata,
                directory,
                status,
                error,
                action,
                abort,
                promise,
            }: HashUpdate,
        ) => {
            const isDirectory = directory ?? current?.directory ?? false
            const keys = data && !isDirectory
                ? _cacheRows(hashKey, current, data)
                : current?.keys
            const subscribers = current?.storeQueries ?? new Set<string>()
            const storeHash: StoreRepositoryHash = {
                storeQueries: owner && !subscribers.has(owner.name)
                    ? new Set(subscribers).add(owner.name)
                    : subscribers,
                timestamp: timestamp ?? Date.now(),
                params: params ?? current?.params ?? {},
                metadata: metadata ?? current?.metadata,
                status: status ?? current?.status ?? StoreRepositoryStatus.idle,
                action: action ?? current?.action ?? StoreRepositoryAction.read,
                directory: isDirectory,
                keys,
                data: isDirectory ? data ?? current?.data : undefined,
                abort,
                error,
                promise,
            }
            return storeHash
        }

        const _setHash = (hashKey: string, update: HashUpdate) => {
            const current = _currentHash(hashKey)
            const hash = _prepareHash(hashKey, current, update)
            if (_currentHash(hashKey) !== current) {
                return
            }
            // Status watchers must see the rows and request handles in the same update.
            if (update.owner) {
                _linkQuery(_prepareLink(update.owner, hashKey), hash)
            }
            else {
                storeHashes.value.set(hashKey, hash)
            }
        }

        const _appendRows = (rows: TResponse[], source: { keys?: unknown[], data?: TResponse[] }) => {
            for (const key of source.keys ?? []) {
                const row = storeItems.value.get(key)
                if (row !== undefined) {
                    rows.push(row)
                }
            }
            for (const row of source.data ?? []) {
                rows.push(row)
            }
        }

        // A repository can share one promise across directory and normalized
        // reads, but each store hash validates and settles its own result.
        type ReadResult = Pick<StoreRepositoryHash<TResponse>, 'status' | 'data' | 'metadata' | 'error'>
        type ReadSnapshot = ReadResult & Pick<StoreRepositoryHash, 'params' | 'timestamp' | 'directory'> & {
            hashKey: string
            query?: StoreRepositoryQuery
        }
        const _cachedRows = (hash: StoreRepositoryHash | undefined) => {
            const data: TResponse[] = []
            if (hash) {
                _appendRows(data, hash as StoreRepositoryHash<TResponse>)
            }
            return { data, metadata: hash?.metadata }
        }
        const _prepareRead = (
            hashKey: string,
            owner: StoreRepositoryHash,
            result: ReadResult,
            fallback: ReturnType<typeof _cachedRows>,
        ) => {
            if (_currentHash(hashKey) === owner) {
                const hash = _prepareHash(hashKey, owner, result)
                if (_currentHash(hashKey) === owner) {
                    return { hash, result: { ...result, ..._cachedRows(hash) } }
                }
            }
            // A displaced refresh must not read its successor's rows or metadata.
            return {
                hash: undefined,
                result: {
                    ...result,
                    data: result.data ?? fallback.data,
                    metadata: result.metadata ?? fallback.metadata,
                },
            }
        }

        const _setAbortedHash = (hashKey: string, promise: Promise<unknown>) => {
            if (storeHashes.value.get(hashKey)?.promise === promise) {
                _setHash(hashKey, { status: StoreRepositoryStatus.idle })
            }
        }

        type ReadPromise = ReturnType<typeof repository.read>['responsePromise']
        type ReadListener = (snapshot: ReadSnapshot | undefined) => void
        type ReadCompletion = { listeners: Set<ReadListener>, done: Promise<void> }
        // A repository can reuse a displaced promise. Only the exact loading
        // entry owns the cache write; the promise still owns the shared abort.
        const readCompletions = new WeakMap<StoreRepositoryHash, ReadCompletion>()
        const _publishRead = (
            hashKey: string,
            owner: StoreRepositoryHash,
            listeners: Set<ReadListener>,
            settlement?: ReturnType<typeof _prepareRead>,
        ) => {
            // Publishing the terminal status can synchronously reset or relink
            // a named query. Its callers need their snapshots before that happens.
            const snapshot = settlement && {
                ...settlement.result,
                hashKey,
                params: owner.params,
                directory: owner.directory,
                timestamp: settlement.hash?.timestamp ?? Date.now(),
            }
            try {
                for (const capture of listeners) {
                    capture(snapshot)
                }
            }
            finally {
                listeners.clear()
                if (settlement?.hash && _currentHash(hashKey) === owner) {
                    storeHashes.value.set(hashKey, settlement.hash)
                }
            }
        }
        const _completeRead = async (
            hashKey: string,
            owner: StoreRepositoryHash,
            promise: ReadPromise,
            listeners: Set<ReadListener>,
        ) => {
            const fallback = _cachedRows(owner)
            let settlement: ReturnType<typeof _prepareRead> | undefined
            try {
                const { data, metadata, aborted } = await promise
                if (aborted) {
                    if (_currentHash(hashKey) === owner) {
                        _setHash(hashKey, { status: StoreRepositoryStatus.idle })
                    }
                    return
                }
                if (!data) {
                    throw new Error('read: empty response is not allowed')
                }
                if (!owner.directory && !data.every(item => _checkKeyValue(_getKeyValue(item)))) {
                    throw new Error(`read: response must contain a ${keyPropertyName} property`)
                }
                settlement = _prepareRead(hashKey, owner, {
                    status: StoreRepositoryStatus.success,
                    data,
                    metadata,
                }, fallback)
            }
            catch (error) {
                settlement = _prepareRead(hashKey, owner, {
                    status: StoreRepositoryStatus.error,
                    error: error as Error,
                }, fallback)
            }
            finally {
                _publishRead(hashKey, owner, listeners, settlement)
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
            // Until a replacement commits, its predecessor can still need the old pages.
            const retained = new Set<string>()
            for (const name of pendingLinks.keys()) {
                const current = storeQueries.value.get(name)
                if (current?.enabled) {
                    current.storeHashes.forEach(key => retained.add(key))
                }
            }
            storeHashes.value.forEach((item, key) => {
                if (item.storeQueries.size === 0 && !retained.has(key)) {
                    storeHashes.value.delete(key)
                }
            })
        }

        const _cleanUpItems = () => {
            // collect every key still referenced by a living hash
            const referencedKeys = new Set<unknown>()
            for (const hash of storeHashes.value.values()) {
                hash.keys?.forEach(key => referencedKeys.add(key))
                pendingKeys.get(toRaw(hash))?.forEach(key => referencedKeys.add(key))
            }
            // drop items that are no longer referenced to avoid unbounded growth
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

        const _queryByName = (name: string | Ref<string>, snapshot?: ReadSnapshot) =>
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
                            _appendRows(source.directory ? acc.directoryRows : acc.normalizedRows, source)
                            acc.metadata = { ...acc.metadata, ...metadata }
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

        /**
         * Creates a repository request. A request that cannot be built (for
         * example a missing path parameter) fails like a sent one: the query
         * gets the error and `execute()` resolves instead of rejecting.
         */
        const _createRequest = <TRequestReturn>(
            hashKey: string,
            hash: Parameters<typeof _setHash>[1],
            create: () => TRequestReturn,
        ) => {
            try {
                return create()
            }
            catch (error) {
                _setHash(hashKey, {
                    ...hash,
                    status: StoreRepositoryStatus.error,
                    error: error as Error,
                })
                return undefined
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
            const executeReturn = (aborted = false, snapshot?: ReadSnapshot) => {
                const query = snapshot ? _queryByName(owner.name, snapshot).value : storeQuery.value
                return {
                    query: query && { ...query, storeHashes: new Set(query.storeHashes) },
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
            const settledSnapshot = async (completion: ReadCompletion, own?: RequestLease) => {
                let snapshot: ReturnType<typeof executeReturn> | undefined
                completion.listeners.add((result) => {
                    if (own) {
                        leases.delete(own)
                    }
                    snapshot = !result || own?.released
                        ? executeReturn(true)
                        : executeReturn(false, result)
                })
                await completion.done
                return snapshot ?? executeReturn(true)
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
                newParams = { ...defaultParameters, ...newParams }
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
                    _linkQuery(_prepareLink(owner, hashKey, options.group))
                    return settledSnapshot(pending, own)
                }
                const repositoryReadOptions = newRepositoryOptions ?? unref(repositoryOptions)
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
                    return immediateSnapshot(hashKey, _prepareHash(hashKey, _currentHash(hashKey), {
                        owner,
                        params: newParams,
                        directory: options.directory,
                        status: StoreRepositoryStatus.error,
                        error: error as Error,
                    }))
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
                    _linkQuery(_prepareLink(owner, hashKey, options.group))
                    return settledSnapshot(pending, own)
                }
                const loading = _prepareHash(hashKey, _currentHash(hashKey), {
                    owner,
                    params: newParams,
                    directory: options?.directory,
                    status: StoreRepositoryStatus.loading,
                    abort,
                    promise: responsePromise,
                })
                // A synchronous watcher can join as soon as the loading entry is visible.
                const listeners = new Set<ReadListener>()
                const completion = {
                    listeners,
                    done: _completeRead(hashKey, loading, responsePromise, listeners),
                }
                readCompletions.set(loading, completion)
                _linkQuery(_prepareLink(owner, hashKey, options.group), loading)
                return settledSnapshot(completion, own)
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

        const submit = (
            payload: Ref<TRequest | TRequest[] | undefined> | TRequest | TRequest[] | undefined,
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

            const executeReturn = (aborted = false) => ({
                query: storeQuery.value,
                data: storeQuery.value?.data ?? [],
                item: storeQuery.value?.data?.[0],
                metadata: storeQuery.value?.metadata,
                errors: storeQuery.value?.errors ?? [],
                error: storeQuery.value?.errors?.[0],
                isSuccess: storeQuery.value?.isSuccess ?? false,
                isError: storeQuery.value?.isError ?? false,
                aborted,
            })
            // the request this query sent last
            let lease: RequestLease | undefined

            // execute function
            const execute = async (
                newData?: TRequest | TRequest[],
                newParams?: ParamMap,
                newRepositoryOptions?: Parameters<typeof repository.create>[2],
            ) => {
                newData = newData ?? unref(payload)
                // a copy: the payload key below must not leak into the caller's
                // params, the next execution would keep it
                newParams = { ...(newParams ?? unref(params)) }
                if (
                    !newData
                    || (Array.isArray(newData) && newData.length === 0)
                ) {
                    return executeReturn()
                }
                if (
                    !Array.isArray(newData)
                    && _checkKeyValue(_getKeyValue(newData))
                    && !newParams[keyPropertyName]
                ) {
                    newParams[keyPropertyName] = _getKeyValue(newData)
                }
                newParams = { ...defaultParameters, ...newParams }

                // action
                const optionsAction = unref(
                    options?.action,
                )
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
                const hashKey = _hashParams(newParams, action)

                // abort old request: the one this query sent, never the one
                // of another query with the same params
                if (lease && lease.hashKey !== hashKey) {
                    lease.release()
                    lease = undefined
                }
                // create new request
                const repositorySubmitOptions
                    = newRepositoryOptions ?? unref(repositoryOptions)
                const request = _createRequest(hashKey, {
                    owner,
                    params: newParams,
                    action,
                }, () => action === StoreRepositoryAction.update
                    ? repository.update(
                            newData,
                            newParams,
                            repositorySubmitOptions,
                        )
                    : repository.create(
                            newData,
                            newParams,
                            repositorySubmitOptions,
                        ))
                if (!request) {
                    return executeReturn()
                }
                const { responsePromise, abort } = request
                const own = new PendingRequest(abort).lease(hashKey)
                lease = own

                _setHash(hashKey, {
                    owner,
                    params: newParams,
                    status: StoreRepositoryStatus.loading,
                    action,
                    abort,
                    promise: responsePromise,
                })
                try {
                    const { data, metadata, aborted } = await responsePromise
                    if (aborted) {
                        _setAbortedHash(hashKey, responsePromise)
                        return executeReturn(true)
                    }
                    if (!data) {
                        _setHash(hashKey, {
                            status: StoreRepositoryStatus.error,
                            error: new Error(
                                `submit: empty response is not allowed`,
                            ),
                        })
                        return executeReturn()
                    }
                    if (
                        !data.every(item => _checkKeyValue(_getKeyValue(item)))
                    ) {
                        _setHash(hashKey, {
                            status: StoreRepositoryStatus.error,
                            error: new Error(
                                `submit: response must contain a ${keyPropertyName} property`,
                            ),
                        })
                        return executeReturn()
                    }
                    _setHash(hashKey, {
                        status: StoreRepositoryStatus.success,
                        data,
                        metadata,
                    })
                    if (isRef(payload) && !options?.disablePayloadSync) {
                        // eslint-disable-next-line ts/no-use-before-define
                        ignoreUpdates(() => {
                            if (Array.isArray(payload.value)) {
                                payload.value = clone<TRequest[]>(data as unknown as TRequest[])
                                return
                            }
                            payload.value = clone<TRequest>(data[0] as unknown as TRequest)
                        })
                    }
                }
                catch (error) {
                    _setHash(hashKey, {
                        status: StoreRepositoryStatus.error,
                        error: error as Error,
                    })
                }
                finally {
                    if (lease === own) {
                        lease = undefined
                    }
                }
                return executeReturn()
            }
            const { stop, ignoreUpdates, execution } = initAutoExecuteSubmitHandlers(
                payload,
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

        const SubmitProvider = markRaw(
            defineComponent({
                name: 'StoreRepositorySubmitProvider',
                props: {
                    modelValue: {
                        type: Object as PropType<TRequest | TRequest[]>,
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
                    const localItem = computed({
                        get: () => modelValue.value,
                        set: (value) => {
                            emit('update:modelValue', value)
                        },
                    }) as Ref<TRequest | TRequest[] | undefined>
                    // not thenable: an async function returning the component
                    // instance would resolve to the snapshot instead
                    const { then: _then, ...toExpose } = submit(localItem, params, options.value)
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
            const executeReturn = (aborted = false) => ({
                query: storeQuery.value,
                metadata: storeQuery.value?.metadata,
                errors: storeQuery.value?.errors ?? [],
                error: storeQuery.value?.errors?.[0],
                isSuccess: storeQuery.value?.isSuccess ?? false,
                isError: storeQuery.value?.isError ?? false,
                aborted,
            })
            // the request this query sent last
            let lease: RequestLease | undefined

            // execute function
            const execute = async (
                newParams?: ParamMap,
                newRepositoryOptions?: Parameters<typeof repository.remove>[1],
            ) => {
                newParams = newParams ?? (params ? { ...unref(params) } : {})
                newParams = { ...defaultParameters, ...newParams }
                const hashKey = _hashParams(
                    newParams,
                    StoreRepositoryAction.remove,
                )
                // abort old request: the one this query sent, never the one
                // of another query with the same params
                if (lease && lease.hashKey !== hashKey) {
                    lease.release()
                    lease = undefined
                }
                // create new request
                const repositoryRemoveOptions
                    = newRepositoryOptions ?? unref(repositoryOptions)
                const request = _createRequest(hashKey, {
                    owner,
                    params: newParams,
                    action: StoreRepositoryAction.remove,
                }, () => repository.remove(
                    newParams,
                    repositoryRemoveOptions,
                ))
                if (!request) {
                    return executeReturn()
                }
                const { responsePromise, abort } = request
                const own = new PendingRequest(abort).lease(hashKey)
                lease = own
                _setHash(hashKey, {
                    owner,
                    params: newParams,
                    action: StoreRepositoryAction.remove,
                    status: StoreRepositoryStatus.loading,
                    abort,
                    promise: responsePromise,
                })
                try {
                    const { aborted } = await responsePromise
                    if (aborted) {
                        _setAbortedHash(hashKey, responsePromise)
                        return executeReturn(true)
                    }
                    _setHash(hashKey, {
                        status: StoreRepositoryStatus.success,
                    })
                    // remove keys from store
                    const keysToRemove = Array.isArray(
                        newParams[keyPropertyName],
                    )
                        ? newParams[keyPropertyName]
                        : [newParams[keyPropertyName]]
                    keysToRemove.forEach((key: string) => {
                        storeItems.value.delete(key)
                    })
                }
                catch (error) {
                    _setHash(hashKey, {
                        status: StoreRepositoryStatus.error,
                        error: error as Error,
                    })
                }
                finally {
                    if (lease === own) {
                        lease = undefined
                    }
                }
                return executeReturn()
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

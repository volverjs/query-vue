# read()

`read(params?, options?)` fetches data (GET-style) with caching, query tracking, and the
normalized item cache. By default it executes immediately.

```ts
const result = read(params, options)
```

- `params`: a params map **or a `Ref` to one**. Passing a ref enables reactive patterns
  (`autoExecute`, `executeWhen`). Merged with the store's `defaultParameters`.

## Return value

All fields are reactive (`computed`/`ref`): bind them directly; don't read `.value` in templates.

```ts
const {
  data,        // TResponse[]: always an array (empty when nothing)
  item,        // TResponse | undefined: data[0], convenient for single-record reads
  isLoading,   // boolean
  isSuccess,   // boolean
  isError,     // boolean
  error,       // Error | undefined: first error
  errors,      // Error[]
  metadata,    // ParamMap | undefined: repository-provided metadata (pagination, etc.)
  status,      // StoreRepositoryStatus: 'idle' | 'loading' | 'success' | 'error'
  query,        // the tracked query object

  execute,     // (newParamsOrForce?, newRepositoryOptionsOrForce?) => Promise<...>
  reset,       // () => void, resets this query
  stop,        // () => void, stops the autoExecute watchers
  cleanup,     // () => void, disables the query (called automatically when its effect scope is disposed)
  ignoreUpdates, // (cb) => void, runs cb without triggering autoExecute watchers
} = read(params, options)
```

### `execute()`

Re-run the query. Flexible signature:

```ts
execute()                          // re-run with current params (served from cache if fresh)
execute(true)                      // force a network call, ignoring the cache
execute({ id: 2 })                 // run with new params
execute({ id: 2 }, { signal })     // new params + per-call repositoryOptions
```

The first argument is either new params or a boolean "force"; the second is either
repositoryOptions or a boolean "force".

### Awaiting (since 2.1.0)

The returned object is awaitable. `await read(...)` waits for the execution the call started and
resolves to the plain snapshot `execute()` resolves to: booleans and values, not refs.

```ts
const { isSuccess, isError, error, errors, data, item, metadata, query, aborted } = await read({ id: 1 })
```

- Check `!aborted && isSuccess && !isError` before using the data. Since 2.2.0 the result
  belongs to the call you awaited, even if calls overlap. An aborted read reports its own
  params and any rows already cached for them. The reactive fields follow the query.
- With `group: true`, a successful page and a failed page can set both `isSuccess` and `isError`.
- With `RepositoryHttp` from `@volverjs/data` 3.x, network errors and invalid JSON surface
  as `isError: true`. With data 2.0.x the same failures can surface as `aborted: true`.
- Throw `Error` instances in custom repositories and response adapters. Since 2.2.0 any
  other value is wrapped in an `Error` that keeps the original in `cause`. In 2.1.3 a data 3
  adapter throwing `null` can leave `error` undefined: check `isError` before using
  `error?.message` and provide a fallback message.
- Awaiting the action waits for its initial execution, not subsequent `autoExecute` runs.
  To keep observing automatic reads after `await`, create `read()` in component `setup()`
  or another active effect scope. Outside a scope, awaiting the initial execution normally
  stops the watchers when it settles, so later parameter edits do not trigger reads.
- To keep automatic reads outside a scope, use `keepAlive: true`. With this option `cleanup()`
  does nothing. Call `stop()` to prevent later edits from scheduling reads without disabling
  the query. Since 2.2.0 stopping also cancels a read still within its debounce delay, but
  not a request in flight.
- Calling `execute()` starts a manual read, which may use the cache, join a pending request
  or fetch again. Since 2.3.0 it never joins a request sent before the last `submit()` or
  `remove()` of the store ended: `await submit(...)` then `await execute(true)` returns the new row.
  For a write made elsewhere, or from inside the `read()` of a custom repository, set both
  `persistence: 0` and `repositoryOptions: { key: false }`. This works in the browser: during a
  server render `persistence` does not apply.
- If a query leaves params that are still loading and, in the same tick, another one reaches
  them after `reset()`, `resetWhen` or `cleanUp()`, the second can stay `idle` without rows.
  Move it once the aborted request has ended: with `RepositoryHttp` a later task is enough,
  for example with `setTimeout()`, but `nextTick()` is not.
- Since 2.2.0, if separate requests for the same params overlap, only the latest
  updates that query. Each caller gets independent copies of plain data, including nested
  records, parameters and metadata. Treat custom classes without `clone()` as read-only.
  A throwing getter can be omitted and a detached buffer can be `undefined` in a snapshot;
  neither changes the request outcome. Only reads started with `group: true` include other
  pages, and a reset starts a new group even if it reuses the same name.
- If the call starts nothing (`immediate: false`, or `executeWhen` false at call time), awaiting
  resolves at once to the current snapshot and sends no request.
- Awaiting never starts a request: `Promise.resolve()`, `Promise.all()` or returning the object
  from an async function do not fetch twice.
- The snapshot does not update. Keep the returned object to use both:
  `const users = read(); const { aborted, isSuccess, isError } = await users` and bind `users.data` in the template.
- Outside a scope with `keepAlive: false`, awaiting the action releases the query only once,
  after the initial execution. If there was no initial execution or you did not await the
  action, call `cleanup()` when done. A later manual `execute()` can re-enable the query:
  call `cleanup()` again after the last run, even if you awaited the initial action.
- On 2.0.x the object is not awaitable: `await read()` returns it at once and `isSuccess` is a
  `ComputedRef`, always truthy. There, use `immediate: false` and `await execute()`.

## Options

```ts
read(params, {
  /* Name the query so you can address it via getQueryByName/resetQuery. Default: generated. */
  name: undefined,

  /*
   * Accumulate results from every read() under this query instead of replacing them.
   * Use for infinite scroll / "load more": each page's items are appended to `data`.
   */
  group: false,

  /*
   * Directory mode: store the response as a standalone list on the query and DON'T normalize
   * items into the shared item cache. Use for keyless rows or lists you don't want to dedupe.
   * In directory mode the key-property validation is skipped.
   */
  directory: false,

  /* Keep the query (and its cache) alive when the component unmounts (and, with no owner, after an awaited execution). Default false. */
  keepAlive: false,

  /* Execute as soon as read() is called. Default true. */
  immediate: true,

  /* Cache TTL (ms) for this query's hash. 0 disables caching. Default: store defaultPersistence. */
  persistence: 60 * 60 * 1000,

  /*
   * Gate execution. A reactive boolean ref OR a predicate over params.
   * The action only runs when this is truthy.
   *   executeWhen: computed(() => params.value.id !== undefined)
   *   executeWhen: (p) => p?.id !== undefined
   */
  executeWhen: undefined,

  /*
   * Reset the query when this becomes true. A boolean ref OR a predicate over (newParams, oldParams).
   *   resetWhen: (newP, oldP) => newP.id !== oldP?.id
   */
  resetWhen: undefined,

  /* Re-run automatically when reactive `params` change (requires a ref params). Debounced. */
  autoExecute: false,

  /* Debounce (ms) for autoExecute. Default: store defaultDebounce (0). */
  autoExecuteDebounce: 0,

  /* Re-run on window focus / document becoming visible. Default false. */
  autoExecuteOnWindowFocus: false,
  autoExecuteOnDocumentVisibility: false,

  /* Passed straight to the repository read method (headers, signal, ...). */
  repositoryOptions: undefined,
})
```

## Patterns

### Single record by id

```ts
const { item, isLoading } = read({ id: route.params.id })
// item is data[0]; render it directly
```

### Reactive params + autoExecute (refetch on change)

```ts
const params = ref({ id: '1' })
const { data, isLoading } = read(params, { autoExecute: true })
// later: params.value.id = '2'  -> refetches automatically (debounced)
```

### Gate until ready with `executeWhen`

```ts
const params = ref<{ id?: string }>({ id: undefined })
const { item } = read(params, {
  autoExecute: true,
  executeWhen: p => p?.id !== undefined, // skips the request until id is set
})
```

### Infinite scroll with `group`

```ts
const params = ref({ page: 1, limit: 20 })
const { data, isLoading } = read(params, { group: true, autoExecute: true })
function loadMore() { params.value.page++ } // appends the next page to `data`
```

### Force refresh / bypass cache

```ts
const { data, execute } = read({ active: true })
function refresh() { execute(true) }        // ignore the persistence window
// or read({ active: true }, { persistence: 0 }) to never cache
```

### Reading from the normalized cache elsewhere

Once any read has loaded an entity, other components can grab it without a request:

```ts
const { getItemByKey } = useUsersStore()
const user = getItemByKey(selectedId) // selectedId can be a ref
```

## ReadProvider

A component that runs `read()` and exposes the result through a scoped slot, useful instead of
lifting state. It **executes immediately** (unlike Submit/Remove providers).

Props:
- `params`: the params map.
- `options`: a `read()` options object.

The default slot receives the same fields `read()` returns (`isLoading`, `isError`, `data`,
`item`, `error`, `execute`, `reset`, …).

```vue
<template>
  <ReadProvider v-slot="{ isLoading, isError, data, error }" :params="{ active: true }">
    <p v-if="isLoading">Loading…</p>
    <p v-else-if="isError">{{ error?.message }}</p>
    <ul v-else>
      <li v-for="user in data" :key="user.id">{{ user.username }}</li>
    </ul>
  </ReadProvider>
</template>
```

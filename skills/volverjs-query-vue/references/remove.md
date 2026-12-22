# remove()

`remove(params?, options?)` deletes data (DELETE) and, on success, evicts the matching items from
the normalized cache by their key. Unlike `read`/`submit`, its API is intentionally smaller (no
`autoExecute`, no `executeWhen`).

```ts
const result = remove(params, options)
```

- `params`: params map (or ref) identifying what to delete. Merged with `defaultParameters`.
  The key param (e.g. `id`) determines which cached items are evicted; it may be a single value
  or an array.

## Return value

```ts
const {
  isLoading, isSuccess, isError,
  error,      // Error | undefined
  errors,     // Error[]
  status,     // 'idle' | 'loading' | 'success' | 'error'
  query,
  execute,    // (newParams?, newRepositoryOptions?) => Promise<...>
  cleanup,    // () => void
} = remove(params, options)
```

Note: `remove()` does not expose `data`/`item` (a delete has no entity to return).

### Awaiting (since 2.1.0)

The returned object is awaitable. `await remove(...)` waits for the DELETE the call started and
resolves to the plain snapshot `execute()` resolves to: booleans and values, not refs.

```ts
const { isSuccess, isError, error, errors, aborted, query, metadata } = await remove({ id: 1 })
```

- In 2.1.3, `aborted` describes the execution. `isSuccess` and `isError` describe the
  query's current state, which may belong to a later DELETE. An earlier failure can look
  successful even with `aborted: false`. Use the flags only for isolated operations.
- The unreleased runtime copies the selection at dispatch. Changing a reactive ID array
  while a DELETE is pending cannot change which items it removes from the cache.
- For different records, call `remove({ id })` separately without a shared `name`.
  Serialize calls that share a name, an action handle or the same parameters. A repository
  may not support cancellation, so starting a second DELETE need not stop the first.
- Awaiting the action waits for its initial execution. Calling `execute()` starts another
  DELETE. To wait for a manual deletion, await the promise returned by that call.
- With `immediate: false` the call starts nothing, so awaiting resolves at once to the current
  snapshot and sends no request.
- Awaiting never starts a request: `Promise.resolve()`, `Promise.all()` or returning the object
  from an async function do not delete twice.
- Outside a scope with `keepAlive: false`, awaiting the action releases the query once if
  an initial DELETE ran. Call `cleanup()` after the last manual `execute()`, even if you
  awaited the initial action. With `keepAlive: true`, `cleanup()` does nothing.
- On 2.0.x the object is not awaitable: `await remove(...)` returns it before the DELETE ends and
  `isSuccess` is a `ComputedRef`, always truthy, so the success branch runs even on failure. There,
  use `remove(undefined, { immediate: false })` and `await execute({ id })`.

## Options

```ts
remove(params, {
  /* Name the query. Default: generated. */
  name: undefined,

  /* Keep the query alive across unmount (and, with no owner, after an awaited execution). Default false. */
  keepAlive: false,

  /* Execute immediately when remove() is called. Default true. */
  immediate: true,

  /* Passed straight to the repository remove method. */
  repositoryOptions: undefined,
})
```

## Patterns

### Delete immediately

```ts
const { remove } = useUsersStore()
const { isSuccess } = remove({ id: 1 }) // DELETE /users/1; item 1 leaves the cache on success
```

### Delete on demand (button handler)

```ts
const { remove } = useUsersStore()
const { execute, isLoading } = remove({ id: 1 }, { immediate: false })
// in template: <button :disabled="isLoading" @click="execute()">Delete</button>
```

### Delete and react to the outcome

```ts
const { remove } = useUsersStore()

async function deleteUser(id: number) {
  // outside setup(): awaiting releases the query once the DELETE settles
  const { aborted, isSuccess, isError, error } = await remove({ id })
  if (aborted) return
  if (isError) notifyError(error ?? new Error('Could not delete the user'))
  else if (isSuccess) { notifySuccess(); reload() }
}
```

### Delete records in sequence

Keep the action local to a batch. Await each `execute()` before starting the next one,
and do not start a second batch for the same records until the first finishes.

```ts
const { remove } = useUsersStore()
async function deleteUsers(ids: number[]) {
  const { execute, cleanup } = remove(undefined, { immediate: false })
  const confirmed: number[] = []
  try {
    for (const id of ids) {
      const { aborted, isSuccess, isError } = await execute({ id })
      if (!aborted && isSuccess && !isError) confirmed.push(id)
    }
    return confirmed
  } finally {
    cleanup()
  }
}
```

## RemoveProvider

A component that runs `remove()` via a scoped slot. It does **not** execute immediately (default
`options.immediate` is `false`): call the slot's `execute()`.

Props:
- `params`: params map.
- `options`: a `remove()` options object.

The slot receives `isLoading`, `isError`, `isSuccess`, `error`, `errors`, `status`, `query`,
`execute`, `cleanup`.

```vue
<script setup lang="ts">
import { useUsersStore } from '@/stores/users'

const { RemoveProvider } = useUsersStore()
</script>

<template>
  <RemoveProvider v-slot="{ execute, isLoading }" :params="{ id: 1 }">
    <button :disabled="isLoading" @click="execute()">Delete user</button>
  </RemoveProvider>
</template>
```

### Common composition: read then remove

A typical UI reads a record and, once available, lets the user delete it. Nest a
`RemoveProvider` inside a `ReadProvider`:

```vue
<template>
  <ReadProvider v-slot="{ item, isLoading }" :params="{ id: 1 }">
    <p v-if="isLoading">Loading…</p>
    <RemoveProvider
      v-else-if="item"
      v-slot="{ execute }"
      :params="{ id: item.id }"
    >
      <span>{{ item.username }}</span>
      <button @click="execute()">Delete</button>
    </RemoveProvider>
  </ReadProvider>
</template>
```

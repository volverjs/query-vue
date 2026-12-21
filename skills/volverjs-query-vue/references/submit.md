# submit()

`submit(payload, params?, options?)` creates (POST) or updates (PUT) data. Whether it's a create
or an update is **inferred from the payload's key property**, or you can force it with `action`.

```ts
const result = submit(payload, params, options)
```

- `payload`: the item, an array of items, or a **`Ref`** to either. A ref enables `autoExecute`
  and two-way sync.
- `params`: params map (or ref). In 2.2.0 a valid explicit request key (including `0`)
  takes precedence over the payload key. A payload or recovered key takes precedence
  over `defaultParameters`, so a default ID cannot redirect an update.

## Create vs. update

- **No key on the payload → create (POST).** `submit({ username: 'ada' })`
- **Key present on the payload → update (PUT).** `submit({ id: 1, username: 'ada' })`
- For an array payload: update if *every* item has a key, otherwise create.
- Override explicitly with `action: 'create' | 'update'` (only those two are valid).

## Return value

Same reactive shape as `read()`:

```ts
const {
  data,        // TResponse[]: the server response (always an array)
  item,        // TResponse | undefined: data[0]
  isLoading, isSuccess, isError,
  error, errors,
  metadata,
  status,
  query,
  execute,     // (newData?, newParams?, newRepositoryOptions?) => Promise<...>
  stop, cleanup, ignoreUpdates,
} = submit(payload, params, options)
```

### `execute()`

```ts
execute()                              // submit the current payload/params
execute({ username: 'grace' })         // submit new data
execute(newData, { team: 'x' })        // new data + params
execute(newData, params, { signal })   // + per-call repositoryOptions
```

### Awaiting (since 2.1.0)

`await submit(...)` waits for the POST or PUT and returns a snapshot of the query. In 2.1.3,
if submissions overlap, the flags and `item` can come from another submission. Use separate
unnamed actions for different records. Serialize calls that share a name, an action handle
or the same action and parameters. Two creates with different payloads can share a cache entry.

Only navigate from an isolated submission. For example, prevent another save while this one
is pending:

```ts
const { submit } = useUsersStore()
let saving = false
async function saveUser(username: string) {
  if (saving) return
  saving = true
  try {
    const { aborted, isSuccess, isError, item } = await submit({ username })
    if (!aborted && isSuccess && !isError && item?.id != null) {
      await router.push(`/users/${item.id}`)
    }
  } finally {
    saving = false
  }
}
```

- Check `aborted` before acting on `isSuccess` or `isError`. Cancellation applies to the
  execution, while the status flags describe the query. Use `error` for details when available.
- Awaiting the action waits only for its initial execution. Calling `execute()` submits again:
  `await execute()` can send a second POST or PUT and create a duplicate record. It does not
  join a pending `autoExecute` submission. For a manual submission, call `execute()` once
  and keep the returned promise if you need to await it again.
- To observe later automatic submissions through `isLoading`, `isSuccess` and `isError`
  after `await`, create `submit()` in component `setup()` or another active effect scope.
  Outside a scope, awaiting the initial execution normally stops the watchers when it
  settles, so later payload edits no longer trigger submissions.
- To keep automatic submissions outside a scope, use `keepAlive: true`. With this option
  `cleanup()` does nothing. Call `stop()` to prevent future edits from scheduling submissions
  without disabling the query. In 2.1.3 neither method cancels an in-flight request or a
  pending debounce callback. A scheduled POST or PUT can still run after cleanup.
- If the call starts nothing (`immediate: false`, or `executeWhen` false at call time), awaiting
  resolves at once to the current snapshot and sends no request.
- Awaiting never starts a request: `Promise.resolve()`, `Promise.all()` or returning the object
  from an async function do not submit twice.
- Outside a scope with `keepAlive: false`, awaiting the action releases the query only once,
  after the initial execution. If there was no initial execution or you did not await the
  action, call `cleanup()` when done. A later manual `execute()` can re-enable the query:
  call `cleanup()` again after the last run, even if you awaited the initial action.
- On 2.0.x the object is not awaitable: `await submit(...)` returns it at once and `isSuccess` is
  a `ComputedRef`, always truthy. There, use `immediate: false` and `await execute()`.

## Payload sync (two-way)

By default, `submit()` writes the successful response back to the payload ref. This is how
`SubmitProvider` updates `v-model`. Disable it with `disablePayloadSync: true`.

In the unreleased 2.2.0 runtime, a response cannot replace a draft after a reactive edit
or change of record. The scope that created `submit()` owns write-back, even when another
scope calls `execute()`. Once the owner stops, the request still settles but no response
or ID is written into the form. `keepAlive` retains the query, not the editor. If a getter
prevents deep observation, rely on the returned result instead of automatic write-back.

ID recovery requires a direct field such as `keyProperty: 'id'`. A named getter's `name`
is a request parameter, not a writable field. For getters and arrays, use the successful
call's returned data. Replace the ref's value to start a new record.

An autosave captures the eligible edit and its destination before the debounce delay.
Switching to an ineligible record through `ignoreUpdates()` does not cancel or redirect
that edit. A normal change that closes the gate, or `stop()`, cancels queued work.
If the original object changes in place before a queued create starts, only the generated
ID is applied to it. Replacing the object starts another draft, even if its fields match.
On one action, a queued edit to the same draft waits for a pending create. If the create
fails or is aborted, check the server before retrying: there is no automatic retry.

A generated ID belongs to the destination that returned it. The comparison includes
parameters after applying store defaults and the repository options. Even a change to
a per-request option such as a timeout can prevent automatic reuse. Keep these options
stable, and use a separate draft for a different destination. When a manual call would
infer an ID from another destination, it returns an error without sending a request.
A separate payload with an explicit ID is the caller's responsibility.

Binary views are compared by type and visible bytes, maps and sets by entries in
iteration order. Prefer plain data for the destination. Copies of opaque values such
as blobs or custom class instances cannot always be matched safely.

Use `onAutosaveSkipped(reason, data, params)` to retain an unsent edit. `target-mismatch`
means the destination differs; `missing-key` means there is no safe way to apply the
confirmed ID (for example a custom getter). Neither case sends a request or changes
the outcome of the original save. Verify the destination and merge the confirmed ID
into the correct field before explicitly saving the edit.

For a new record, `execute({ ...draft.value })` can write back to the same draft. If you
transform a keyless payload before sending it, set `bindCreatePayload: true` on `submit()`
only when that action always saves the bound record. Otherwise a different keyless object
is treated as unrelated. `disablePayloadSync: true` still takes precedence.

```ts
const draft = ref<User>({ username: 'ada' })
const { isSuccess } = submit(draft)
// after success: draft.value.id is populated from the response
```

`SubmitProvider` keeps watching the parent record until the parent adopts the saved model.
It recognizes the last two outstanding plain model updates, including equivalent copies,
so echoing them does not trigger another save. Apply asynchronous updates in order: a
late echo and an intentional replacement with identical data can be indistinguishable.

## Options

```ts
submit(payload, params, {
  /* Name the query. Default: generated (each call is independent). */
  name: undefined,

  /* Keep the query alive across unmount (and, with no owner, after an awaited execution). Default false. */
  keepAlive: false,

  /* Submit as soon as submit() is called. Default true. */
  immediate: true,

  /*
   * Gate execution: a boolean ref OR a predicate over (payload, params).
   *   executeWhen: (p) => !!p?.username
   */
  executeWhen: undefined,

  /* Re-submit automatically when reactive payload/params change (debounced). Default false. */
  autoExecute: false,
  autoExecuteDebounce: 0, // default: store defaultDebounce

  /* Re-submit on window focus / visibility. Default false. */
  autoExecuteOnWindowFocus: false,
  autoExecuteOnDocumentVisibility: false,

  /* In 2.2.0: receive the reason, queued payload and effective parameters of a skipped edit. */
  onAutosaveSkipped: undefined,

  /* Don't write the response back into a ref payload. Default false. */
  disablePayloadSync: false,

  /*
   * Force the operation instead of inferring it from the key.
   * Only 'create' or 'update' are valid (the enum members or the strings).
   */
  action: undefined,

  /* Passed straight to the repository create/update method. */
  repositoryOptions: undefined,
})
```

The response must contain the `keyProperty` for each item, or the query goes to `error`.

## Patterns

### Create from a form, then read the assigned id

```ts
const draft = ref<User>({ username: '' })
const { submit } = useUsersStore()
const { isLoading, isSuccess, execute } = submit(draft, undefined, { immediate: false })
function onSubmit() { execute() } // POST; draft.value.id is filled on success
```

### Update an existing record

```ts
const user = ref<User>({ id: 1, username: 'ada' })
submit(user) // PUT /users/1 (key inferred -> update)
```

### Auto-save on change

```ts
const user = ref<User>({ id: 1, username: 'ada' })
submit(user, undefined, { autoExecute: true, autoExecuteDebounce: 500 })
// edits to user.value are persisted ~500ms after the last change
```

### Force a create even though the payload has an id

```ts
submit({ id: 1, username: 'ada' }, undefined, { action: 'create' }) // POST, not PUT
```

### Submit many at once

```ts
submit([{ username: 'a' }, { username: 'b' }]) // create (no keys) -> POST with an array body
```

## SubmitProvider

A component that runs `submit()` via a scoped slot, with `v-model` for the payload.
It does **not** execute immediately (default `options.immediate` is `false`): trigger it with the
slot's `execute()`.

Props:
- `v-model` (`modelValue`): the payload; kept in sync with the server response.
- `params`: params map.
- `options`: a `submit()` options object.

```vue
<script setup lang="ts">
import { ref } from 'vue'
import { useUsersStore } from '@/stores/users'

const { SubmitProvider } = useUsersStore()
const form = ref({ username: '' })
</script>

<template>
  <SubmitProvider v-slot="{ isLoading, error, execute }" v-model="form">
    <form @submit.prevent="execute()">
      <input v-model="form.username" name="username">
      <p v-if="error">{{ error.message }}</p>
      <button type="submit" :disabled="isLoading">Save</button>
    </form>
  </SubmitProvider>
</template>
```

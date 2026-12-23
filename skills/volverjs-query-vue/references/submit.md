# submit()

`submit(payload, params?, options?)` creates (POST) or updates (PUT) data. Whether it's a create
or an update is **inferred from the payload's key property**, or you can force it with `action`.

```ts
const result = submit(payload, params, options)
```

- `payload`: the item, an array of items, or a **`Ref`** to either. A ref enables `autoExecute`
  and two-way sync.
- `params`: params map (or ref). Since 2.2.0 a valid explicit request key (including `0`)
  takes precedence over the payload key; in 2.1.3 the payload key replaces an explicit `0`.
  A payload or recovered key takes precedence over `defaultParameters`, so a default ID
  cannot redirect an update.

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

`await submit(...)` waits for the POST or PUT and returns its result. Since 2.2.0 the flags and
`item` belong to the call you awaited, even if submissions overlap. The reactive fields follow
the query. The server can still receive overlapping writes in any order, so prevent another
save while one is pending:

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

- Check `aborted` before acting on `isSuccess` or `isError`. Use `error` for details.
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
  without disabling the query. Since 2.2.0 stopping also cancels a save still within its
  debounce delay, but not a request in flight. In 2.1.3 a queued POST or PUT can still run
  after stopping.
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
`SubmitProvider` updates `v-model`. Disable it with `disablePayloadSync: true`. When a
row is a class instance (the `class` option of `RepositoryHttp`), the form receives a copy with
the same class. An instance that is frozen or has functions or accessors of its own stays
shared with the cache. A class with `#private` fields needs a `clone()` method and a form in a
`shallowRef()`.

Since 2.2.0 a response cannot replace a draft after a reactive edit or a change of record. The
scope that created `submit()` owns write-back, even when another scope calls `execute()`. Once
the owner stops, the request still settles but the response is not written into the form: the
submitted object only gets its new ID. `keepAlive` retains the query, not the editor. If a
getter prevents deep observation, rely on the returned result instead.

ID recovery requires a direct field such as `keyProperty: 'id'`. A named getter's `name`
is a request parameter, not a writable field. For getters and arrays, use the successful
call's returned data. Replace the ref's value to start a new record.

```ts
const draft = ref<User>({ username: 'ada' })
const { isSuccess } = submit(draft)
// after success: draft.value.id is populated from the response
```

### Autosave and overlapping saves

These rules apply since 2.2.0.

- An autosave belongs to the edited draft and to the params at the time of the edit. It
  sends the current content of that draft, even if `ignoreUpdates()` shows another record.
- As in any debounce, the last change wins. If the user edits a record and opens another
  within `autoExecuteDebounce`, only the last one is saved. Call `execute()` first, unless a
  create is pending: see the next point.
- Do not call `execute()` while a create is pending: it sends a second one. Edit the same draft
  in place and let the delay pass instead. The autosave then waits for the create and updates the new record, even
  after an unmount. This needs a draft that can receive its ID: see the limits below.
- Drafts shown one after the other by the same payload ref save independently, also when they
  have the same ID and different params. New params
  cancel only the previous request of the same draft. `isLoading` and `isError` follow the
  last request: a failed autosave of one draft is not shown once another one succeeds. Use
  one `submit()` per record if each error must be visible.
- `executeWhen`, `stop()` and unmounting can cancel a save only within that delay.
- An autosave waits for a pending create of the same draft, then sends an update. If the draft
  cannot receive its ID (see the limits below) it sends a second create instead: call `stop()`
  within the delay, and save the edit with the ID of the awaited result. If the
  create fails or is aborted, the waiting edit is not sent: the server may already have the
  record. The exception is an edit made by a `flush: 'sync'` watcher when `isLoading` becomes
  true: it can send a second create if the first one fails within the delay. Do not repeat an
  unconfirmed create automatically. A later edit is saved normally. Updates never wait.
- `execute()` never waits either. Disable the save button while `isLoading`: a click during
  a pending create sends a second one, and the form takes the first one confirmed. It replaces
  the queued autosave of the same draft: if it fails, the edit stays in the form until the next
  edit or save.
- The new ID is always set on the object you passed. If you edited it during the create,
  your edits stay and fields computed by the server are not copied into it.

Limits to design around:

- **One draft per destination.** A generated ID stays on the draft. If you save the same
  draft with other params (for example another team), the update uses that ID there. An edit
  that waits for a create sends the content of that moment with its own params: text typed
  after switching to another team can reach the previous team too.
- **Edit the draft in place while a create is pending.** A replacement such as
  `draft.value = { ...draft.value }` is a new record and creates a second one.
- **Do not let another form save a record whose create is pending.** If the user edits a new
  record during its create, closes the form and saves the same record from another form, the
  waiting edit is sent when the create is confirmed and overwrites the second save. This
  happens if the server shows the record in a list before it answers the create. A revision
  check on the server prevents it.
- **Assign a new object to start a new record.** A form reset in place during a create is
  recognized only if every field is empty. For the same reason, emptying every field during
  a create does not keep its ID. Fields with a symbol key do not count.
- **Arrays, `keyProperty` getters and `disablePayloadSync`** cannot receive IDs for a draft
  edited during a create, so its next save, automatic or not, creates again. Avoid
  `autoExecute` there, or merge the IDs from the awaited result.
- **`action: 'create'` creates on every save**, even after the first one succeeds. Use the
  default action, or change it to `update` once the draft has its ID.

`execute(data)` writes the response into the draft unless `data` has a different key. A
trimmed payload, a partial update or a client-generated ID therefore works. The response
replaces the draft, and a queued autosave still sends the draft as it was edited: apply a
partial change to the draft too. To save an unrelated new record without touching the form,
use another `submit()` or `disablePayloadSync: true`.

`SubmitProvider` keeps watching the parent record until the parent adopts the saved model.
It recognizes the last two outstanding plain model updates, including equivalent copies,
so echoing them does not trigger another save. Pass a class instance back as it is: with
`{ ...value }` every response is a different model, and `autoExecute` saves it again without end.
If the parent edits an instance in place before passing it back, that edit alone does not start
a save. Apply asynchronous updates in order: a late echo and an intentional replacement with
identical data can be indistinguishable.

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

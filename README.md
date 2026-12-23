<div align="center">

[![volverjs](docs/static/volverjs-query.svg)](https://volverjs.github.io/query-vue)

## @volverjs/query-vue

`repository` `pinia` `store` `vue3` `read` `submit`

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=volverjs_query-vue&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=volverjs_query-vue) [![Maintainability Rating](https://sonarcloud.io/api/project_badges/measure?project=volverjs_query-vue&metric=sqale_rating)](https://sonarcloud.io/summary/new_code?id=volverjs_query-vue) [![Security Rating](https://sonarcloud.io/api/project_badges/measure?project=volverjs_query-vue&metric=security_rating)](https://sonarcloud.io/summary/new_code?id=volverjs_query-vue) [![Depfu](https://badges.depfu.com/badges/c162afcf633a46a2af31ff3399512ef7/status.svg)](https://depfu.com) [![Depfu](https://badges.depfu.com/badges/c162afcf633a46a2af31ff3399512ef7/overview.svg)](https://depfu.com/github/volverjs/query-vue?project_id=38571)

<br>

maintained with ❤️ by

<br>

[![8 Wave](docs/static/8wave.svg)](https://8wave.it)

<br>

</div>

## Features

`@volverjs/query-vue` is a Vue 3 library that provides a simple way to sync the state of your application with a data source. It is designed to be used with [`pinia`](https://pinia.esm.dev/) and [`@volverjs/data`](https://github.com/volverjs/data) repository.

## Install

Starting with `@volverjs/query-vue` 2.1.3, you can use `@volverjs/data` 2.x or 3.x. The store API is the same with either version.

- On Node.js 22 or later, use `@volverjs/data` 3.x with `prefix` as shown below. When upgrading, also [update your ky hooks](https://github.com/volverjs/data/blob/v3.0.0/README.md#migrating-from-2x).
- Existing `@volverjs/data` 2.x clients keep `prefixUrl`. On Node.js 19 to 21, use this version with VueUse 14.3 or later on the 14.x line.

For development, use Node.js 26 LTS (`nvm use`) and pnpm 12.

```bash
# pnpm (Node.js 22+)
pnpm add @volverjs/query-vue @volverjs/data@3 @vueuse/core@15 pinia@4 vue@3

# yarn (Node.js 22+)
yarn add @volverjs/query-vue @volverjs/data@3 @vueuse/core@15 pinia@4 vue@3

# npm (Node.js 22+)
npm install @volverjs/query-vue @volverjs/data@3 @vueuse/core@15 pinia@4 vue@3

# npm (Node.js 19 to 21)
npm install @volverjs/query-vue @volverjs/data@2 @vueuse/core@^14.3.0 pinia@4 vue@3
```

## Getting started

Following examples are based on a `RepositoryHttp` instance, but you can use any [`@volverjs/data`](https://github.com/volverjs/data) repository you want.

First of all, you need to [initialize `pinia`](https://pinia.vuejs.org/getting-started.html) in your application, then you can create a store composable using `defineStoreRepository()`:

```ts
import { HttpClient, RepositoryHttp } from '@volverjs/data'
// user-store.ts
import { defineStoreRepository } from '@volverjs/query-vue'

/* Define an User type */
export type User = {
    id?: number
    username: string
}

/* With @volverjs/data 2.x use prefixUrl instead of prefix. */
const httpClient = new HttpClient({
    prefix: 'https://my-domain.com'
})

/* Create a RepositoryHttp instance */
const usersRepository = new RepositoryHttp<User>(httpClient, 'users/:id?')

/* Create a store repository composable */
export const useUsersStore = defineStoreRepository(
    usersRepository,
    // the store name
    'users'
)
```

In a component you can use the `useUsersStore()` composable to get store actions and getters.

### Store options

`defineStoreRepository()` accepts an optional third argument to configure the store defaults:

```ts
export const useUsersStore = defineStoreRepository(
    usersRepository,
    'users',
    {
        /*
         * The property (or getter) used to uniquely identify an item.
         * Can be a key of the item, a function or an object with a `name`
         * and a `get` function (default: 'id').
         * For example:
         * `keyProperty: 'uuid'`
         * `keyProperty: (item) => item.uuid`
         * `keyProperty: { name: 'uuid', get: (item) => item.uuid }`
         */
        keyProperty: 'id',
        /*
         * Default cache time (in milliseconds) for every query,
         * can be overridden per `read()` with the `persistence` option
         * (default: 60 * 60 * 1000)
         */
        defaultPersistence: 60 * 60 * 1000,
        /*
         * Default auto execute debounce (in milliseconds) for every query,
         * can be overridden per action with the `autoExecuteDebounce` option
         * (default: 0)
         */
        defaultDebounce: 0,
        /*
         * Parameters merged into every request (default: {})
         */
        defaultParameters: {},
        /*
         * The function used to hash the request parameters
         * (default: Hash.cyrb53 from `@volverjs/data`)
         */
        hashFunction: undefined,
        /*
         * Interval (in milliseconds) used to schedule the store clean up
         * on idle. Pass `0` or `false` to disable the automatic clean up
         * (default: 3 * 1000)
         */
        cleanUpEvery: 3 * 1000,
    }
)
```

## Read

`read()` action allow to read data from the repository:

```vue
<script setup lang="ts">
import { useUsersStore } from './user-store'

const { read } = useUsersStore()
/*
 * With HttpRepository `read()` execute a
 * GET request to https://my-domain.com/users
 */
const { data, isLoading, isError } = read()
</script>

<template>
    <div v-if="isLoading">
        Loading...
    </div>
    <div v-else-if="isError">
        An error occurred! 😭
    </div>
    <div v-else>
        <h1>Users</h1>
        <ul>
            <li v-for="user in data" :key="user.id">
                {{ user.username }}
            </li>
        </ul>
    </div>
</template>
```

`read()` returns an object that contains:

```ts
const {
    /* Reactive boolean that indicates if the request is loading */
    isLoading,
    /* Reactive boolean that indicates if the request has failed */
    isError,
    /* Reactive boolean that indicates if the request has succeeded */
    isSuccess,
    /* Reactive error object */
    error,
    /* Reactive array of errors */
    errors,
    /* Reactive status of the request */
    status,
    /* Reactive query object */
    query,
    /* Reactive array of data returned by the repository */
    data,
    /* Reactive metadata object returned by the repository */
    metadata,
    /* Reactive first item of the `data` array */
    item,
    /* Function to execute the `read()` action */
    execute,
    /* Function to stop `autoExecute` option */
    stop,
    /* Function to ignore reactive parameters updates */
    ignoreUpdates,
    /* Function to cleanup the store repository */
    cleanup,
    /* Function to reset the query */
    reset
} = read()
```

The returned object is also awaitable, see [Await](#await).

### Parameters

`read()` accepts an optional parameters map.

```ts
const { data } = read({
    page: 1
})
```

The parameters map can be reactive, `data` will be automatically updated on parameters change with `autoExecute` option:

```ts
const parameters = ref({
    page: 1
})
const { data } = read(parameters, {
    autoExecute: true
})

// ...

parameters.value = {
    page: 2
}
// `read()` will be re-executed
```

Use `stop()` to stop watching for further parameter changes. It also cancels a read still within its debounce delay, but not an in-flight request:

```ts
const parameters = ref({
    page: 1
})
const { data, stop } = read(parameters, {
    autoExecute: true
})

// ...

stop()
// Later parameter changes no longer schedule reads.
```

A reactive parameters update can be ignored with `ignoreUpdates` function:

```ts
const params = ref({
    page: 1
})
const { data, ignoreUpdates } = read(params, {
    autoExecute: true
})

// ...

ignoreUpdates(() => {
    params.value = {
        page: 1,
        other: 'value'
    }
})
```

### Execute

You can re-execute the `read()` action by calling the `execute()` method with a parameters map that will override the current parameters:

```ts
const { data, execute } = read({
    sort: 'name',
    order: 'asc'
})

// ...

execute({
    sort: 'name',
    order: 'desc'
})
// `read()` will be re-executed with the given parameters
```

Persistance can be ignored with the `force` option:

```ts
const { data, execute } = read({
    sort: 'name',
    order: 'asc'
})

// ...

execute(true)
// `read()` will be re-executed ignoring persistance

// ...

execute(
    {
        sort: 'name',
        order: 'desc'
    },
    true
)
// `read()` will be re-executed with the given parameters ignoring persistance
```

A `read()` can be executed later with `immediate: false` option:

```ts
const { data, execute } = read(
    {
        page: 1
    },
    {
    // `read()` will not be executed
        immediate: false
    }
)

// ...

execute()
// `read()` will be executed for the first time
```

### Execute When

A `read()` can be executed when a condition is met with `executeWhen` option:

```ts
const params = ref({
    page: undefined
})
const { data, execute } = read(params, {
    executeWhen: computed(() => params.value.page !== undefined)
})

// ...

params.value.page = 1
// `read()` will be executed
```

`executeWhen` can also be function that receives the parameters and returns a `boolean`:

```ts
const params = ref({
    page: undefined
})
const { data, execute } = read(params, {
    executeWhen: newParams => newParams.page !== undefined
})

// ...

params.value.page = 1
// `read()` will be executed
```

### Options

`read()` accepts the following options:

```ts
const {
    data
    // ...
} = read(
    /* The parameters map (default: undefined) */
    params,
    /* The options object (default: undefined) */
    {
        /*
         * The name of the query (default: undefined)
         * if not defined, the query name will be generated
         */
        name: undefined,
        /*
         * Group all queries executed by the same read() action
         * and exposes all items in `data` (default: false)
         * Can be useful when you need to display a list of items
         * (ex. inifinite scroll)
         */
        group: false,
        /*
         * Store query results in a
         * separate directory (default: false)
         */
        directory: false,
        /*
         * Keep the query alive when the component (or the effect scope)
         * that created it is disposed and, with no owner, after an awaited
         * execution (default: false)
         */
        keepAlive: false,
        /*
         * Execute the `read()` action immediately (default: true)
         */
        immediate: true,
        /*
         * The query cache time in milliseconds (default: 60 * 60 * 1000)
         */
        persistence: 60 * 60 * 1000,
        /*
         * A boolean reactive parameter (or a function) that indicates
         * when the `read()` action should be executed (default: undefined)
         * For example:
         * `executeWhen: (newParams) => newParams.id !== undefined`
         * Or:
         * `executeWhen: computed(() => parameters.value.id !== undefined)`
         */
        executeWhen: undefined,
        /*
         * A boolean reactive ref (or a function) that indicates
         * when the query should be reset (default: undefined)
         * For example:
         * `resetWhen: (newParams, oldParams) => newParams.id !== oldParams?.id`
         * Or:
         * `resetWhen: computed(() => shouldReset.value)`
         */
        resetWhen: undefined,
        /*
         * Automatically execute the `read()` action
         * on reactive parameters change (default: false)
         */
        autoExecute: false,
        /*
         * The query auto execute throttle
         * in milliseconds (default: 0)
         */
        autoExecuteDebounce: 0,
        /*
         * Automatically execute the `read()` action
         * on window focus (default: false)
         */
        autoExecuteOnWindowFocus: false,
        /*
         * Automatically execute the `read()` action
         * on document visibility change (default: false)
         */
        autoExecuteOnDocumentVisibility: false,
        /*
         * Additional options passed directly to the repository read method
         * (default: undefined)
         */
        repositoryOptions: undefined,
    }
)
```

## Submit

`submit()` action allow to create or update data from the repository. Generally, has the same behavior of `read()` action but requires a `payload` parameter.

```vue
<script setup lang="ts">
import { useUsersStore } from './user-store'

const { submit } = useUsersStore()
/*
 * With HttpRepository `submit()` execute a
 * POST request to https://my-domain.com/users
 */
const { isLoading, isError, isSuccess } = submit({
    username: 'john.doe'
})
</script>

<template>
    <div v-if="isLoading">
        Loading...
    </div>
    <div v-else-if="isError">
        An error occurred! 😭
    </div>
    <div v-else-if="isSuccess">
        Submit success! 🎉
    </div>
</template>
```

`submit()` returns an object that contains:

```ts
const {
    /* Reactive boolean that indicates if the request is loading */
    isLoading,
    /* Reactive boolean that indicates if the request has failed */
    isError,
    /* Reactive boolean that indicates if the request has succeeded */
    isSuccess,
    /* Reactive error object */
    error,
    /* Reactive array of errors */
    errors,
    /* Reactive status of the request */
    status,
    /* Reactive query object */
    query,
    /* Reactive array of data returned by the repository */
    data,
    /* Reactive metadata object returned by the repository */
    metadata,
    /* Reactive first item of the `data` array */
    item,
    /* Function to execute the `submit()` action */
    execute,
    /* Function to stop `autoExecute` option */
    stop,
    /* Function to ignore reactive parameters updates */
    ignoreUpdates,
    /* Function to cleanup the store repository */
    cleanup
} = submit()
```

The returned object is also awaitable, see [Await](#await).

### Options

`submit()` accepts the following options:

```ts
const {
    isSuccess
    // ...
} = submit(
    /* The submit payload (required) */
    payload,
    /* The parameters map (default: undefined) */
    params,
    /* The options object (default: undefined) */
    {
        /*
         * The name of the query (default: undefined)
         * if not defined, the query name will be generated
         */
        name: undefined,
        /*
         * Keep the query alive when the component (or the effect scope)
         * that created it is disposed and, with no owner, after an awaited
         * execution (default: false)
         */
        keepAlive: false,
        /*
         * Execute the `submit()` action immediately (default: true)
         */
        immediate: true,
        /*
         * A boolean reactive parameter (or a function) that indicates
         * when the `submit()` action should be executed (default: undefined)
         * For example:
         * `executeWhen: (newPayload, newParams) => newParams.id !== undefined`
         * Or:
         * `executeWhen: computed(() => parameters.value.id !== undefined)`
         */
        executeWhen: undefined,
        /*
         * Automatically execute the `submit()` action
         * on reactive parameters change (default: false)
         */
        autoExecute: false,
        /*
         * The query auto execute throttle
         * in milliseconds (default: 0)
         */
        autoExecuteDebounce: 0,
        /*
         * Automatically execute the `submit()` action
         * on window focus (default: false)
         */
        autoExecuteOnWindowFocus: false,
        /*
         * Automatically execute the `submit()` action
         * on document visibility change (default: false)
         */
        autoExecuteOnDocumentVisibility: false,
        /*
         * Force the action to be 'create' or 'update' (default: undefined)
         * If not defined, the action is inferred from the payload key property
         */
        action: undefined,
        /*
         * Disable the automatic sync of the payload
         * with the server response (default: false)
         */
        disablePayloadSync: false,
        /*
         * Additional options passed directly to the repository create/update method
         * (default: undefined)
         */
        repositoryOptions: undefined,
    }
)
```

As `read()` also `submit()` can be executed later too with `immediate: false` option:

```vue
<script setup lang="ts">
import type { User } from './user-store'
import { ref } from 'vue'
import { useUsersStore } from './user-store'

const user = ref<User>({
    username: ''
})
const { submit } = useUsersStore()
const { isLoading, isError, isSuccess, execute } = submit(user, undefined, {
    // `submit()` will not be executed immediately
    immediate: false
})
</script>

<template>
    <div v-if="isLoading">
        Loading...
    </div>
    <div v-else-if="isError">
        An error occurred! 😭
    </div>
    <div v-else-if="isSuccess">
        New user created! 🎉
    </div>
    <div v-else>
        <h1>Create User</h1>
        <form @submit.prevent="execute()">
            <input v-model="user.username" type="text" name="username" placeholder="Insert username">
            <button type="submit">
                Submit
            </button>
        </form>
    </div>
</template>
```

## Remove

`remove()` action allow to delete data from the repository:

```vue
<script setup lang="ts">
import { useUsersStore } from './user-store'

const { remove } = useUsersStore()
/*
 * With HttpRepository `remove()` execute a
 * DELETE request to https://my-domain.com/users
 */
const { isLoading, isError, isSuccess } = remove({
    // "id" or other "keyProperty" field
    id: '123-321'
})
</script>

<template>
    <div v-if="isLoading">
        Loading...
    </div>
    <div v-else-if="isError">
        An error occurred! 😭
    </div>
    <div v-else-if="isSuccess">
        Delete success! 🎉
    </div>
</template>
```

`remove()` returns an object that contains:

```ts
const {
    /* Reactive boolean that indicates if the request is loading */
    isLoading,
    /* Reactive boolean that indicates if the request has failed */
    isError,
    /* Reactive boolean that indicates if the request has succeeded */
    isSuccess,
    /* Reactive error object */
    error,
    /* Reactive array of errors */
    errors,
    /* Reactive status of the request */
    status,
    /* Reactive query object */
    query,
    /* Function to execute the `remove()` action */
    execute,
    /* Function to cleanup the store repository */
    cleanup,
} = remove({
    // ...
})
```

The returned object is also awaitable, see [Await](#await).

### Options

`remove()` accepts the following options:

```ts
const {
    isSuccess
    // ...
} = remove(
    /* The parameters map (default: undefined) */
    params,
    /* The options object (default: undefined) */
    {
        /*
         * The name of the query (default: undefined)
         * if not defined, the query name will be generated
         */
        name: undefined,
        /*
         * Keep the query alive when the component (or the effect scope)
         * that created it is disposed and, with no owner, after an awaited
         * execution (default: false)
         */
        keepAlive: false,
        /* Execute the `remove()` action immediately (default: true) */
        immediate: true,
        /*
         * Additional options passed directly to the repository remove method
         * (default: undefined)
         */
        repositoryOptions: undefined,
    }
)
```

## Await

Awaiting `read()`, `submit()` or `remove()` waits for the execution started by that call. Like `await execute()`, it returns a snapshot with plain values rather than refs.

Since 2.2.0 the result belongs to the execution you awaited, even if calls overlap, share a `name` or reuse one action's `execute()`. The reactive fields of the action follow the query instead, so they can already show a later execution.

The server can still receive overlapping writes in any order. Wait for each write to a record before you start the next one. Create a separate action for each record: a new execution with other parameters cancels the previous request of the same action. A form is the exception: when the payload is a ref, saving one draft does not cancel the save of another draft it has shown.

```ts
const { remove } = useUsersStore()

async function deleteUser(id: string) {
    const { aborted, isSuccess, isError, error } = await remove({ id })
    if (aborted) {
        return
    }
    if (isError) {
        console.error(error?.message ?? 'Could not delete the user')
        return
    }
    if (isSuccess) {
        console.log('User deleted')
    }
}
```

The snapshot contains:

```ts
const {
    /* Whether any entry in the query succeeded */
    isSuccess,
    /* Whether any entry in the query failed */
    isError,
    /* Whether this execution was cancelled or stopped waiting for a shared request */
    aborted,
    /* The first error, if any */
    error,
    /* The array of errors */
    errors,
    /* The query object */
    query,
    /* The metadata object returned by the repository */
    metadata,
    /* `read()` and `submit()` only: the data array returned by the repository */
    data,
    /* `read()` and `submit()` only: the first item of the `data` array */
    item,
} = await read()
```

Awaiting follows these rules:

- check `!aborted && isSuccess && !isError` before using the data. An aborted execution reports its own parameters and any rows already cached for them;
- with `group: true`, one page can succeed while another fails, so `isSuccess` and `isError` can both be true. Use an ungrouped query if you need a single page's outcome;
- with `RepositoryHttp` from `@volverjs/data` 3.x, network failures and invalid JSON are errors. With data 2.0.x, the same failures during `read()` can appear as `aborted: true`;
- throw `Error` instances in custom repositories and response adapters. Since 2.2.0 any other value is wrapped in an `Error` that keeps the original in `cause`;
- awaiting the action does not wait for a later `autoExecute` run. To observe later runs after `await`, create `read()` or `submit()` in an active Vue effect scope such as component `setup()`. Outside a scope, awaiting the initial execution stops the watchers when it settles unless you set `keepAlive: true`. An edit still within its debounce delay is then not sent;
- observe the reactive flags for automatic runs. Calling `execute()` starts a manual execution. Never call it just to wait for an in-flight submission: it can send another POST or PUT. For a manual run, keep and await the promise returned by the original `execute()` call;
- when the call starts no execution (`immediate: false`, or `executeWhen` false at call time), it resolves at once to the current snapshot and sends no request. A named query may already have a result;
- awaiting never starts a request, so `Promise.resolve()`, `Promise.all()` or returning the object from an `async` function do not execute the action twice.

Since 2.2.0, overlapping operations settle as follows:

- When separate `read()` requests for the same parameters overlap, only the newest updates that query. An aborted caller gets the original parameters and cached rows, not its successor's data. An ungrouped read never inherits another page. Resetting a group ends it even if the same name is reused.
- Awaited plain records, parameters and metadata are copied, including for cache hits and joined reads. Native values such as URLs, headers, dates and blobs keep their behavior. A field that cannot be read or copied does not invalidate the request. A Node.js `Buffer` becomes a `Uint8Array`, and a typed array no longer shares its memory with the other fields. The repository receives a copy of `params` too: pass an object that it must recognize by identity in `repositoryOptions`. Treat opaque instances without a `clone()` method, and views on a `SharedArrayBuffer`, as read-only: they stay shared with the cache. A form edits its row, so since 2.2.1 it receives after a save a copy of such an instance too, with the same class, when its whole state is in ordinary fields. An instance that is frozen, marked with `markRaw()`, or has functions, accessors or hidden properties of its own stays shared. `#private` fields can be neither copied nor detected, and Vue proxies cannot read them: give a class that has them a `clone()` method, and keep the form in a `shallowRef()`. A bulk `remove()` uses the selection at dispatch, even if the caller changes that array before the response arrives.
- An awaited mutation returns its own result. The latest attempt controls request status, but a failed retry does not undo a successful update or deletion. For each normalized item, confirmed writes apply in the order they started, regardless of response order. A read never replaces a write confirmed after the read started, because it can have seen the item before that write. For example, a slow page can return its original data to the caller while the live page shows a later edit. Cleanup of the edit query does not change this ordering.
- Since 2.3.0, a new read never joins a request sent before the last write of the store ended, even a failed one, because it can have reached the server. A custom repository that joins requests must do it by the `key` it receives. If the same query, without `group`, was waiting on the older request, that call ends with `aborted: true`. Reloading after every autosave can keep the list loading until the saves stop: wait for the last one. The store does not know the writes made elsewhere, for example by another store or directly with the `HttpClient`: in the browser, set both `persistence: 0` and `repositoryOptions: { key: false }` to always send a new request. The rule does not cover a write that a custom repository calls from inside its own `read()`.
- A query that moves to other params aborts its request, unless another one needs it. If in the same tick another query reaches the first params after `reset()`, `resetWhen` or `cleanUp()`, it can receive the aborted request and stay `idle` without rows. Move it once the aborted request has ended: with `RepositoryHttp` a later task is enough, for example with `setTimeout()`, but `nextTick()` is not. Without a reset it sends a new request, and the reads that follow in the store join no earlier one, as after a write.
- A save response cannot replace a draft edited, cleared or switched while the request was pending. A successful create can fill a missing ID on the same edited record. `SubmitProvider` emits the change through `update:modelValue`. For a new record, assign a new object rather than resetting the old one in place.
- For `submit()`, an explicit request key (including `0`) overrides the payload key. The payload key, including a recovered ID, overrides a store default.
- An autosave belongs to the edited draft and to its params at that time, even if `ignoreUpdates()` shows another record before it starts. As in any debounce, the last change wins: save before opening another record. It waits for a pending create of the same draft instead of creating twice. If that create fails or is aborted, the waiting edit is not sent, because the server may already have the record. The exception is an edit made by a `flush: 'sync'` watcher when `isLoading` becomes true: it can send a second create. If another form saves that record before the create is confirmed, the waiting edit overwrites it: a revision check on the server prevents this. This is not server-side deduplication.
- `execute()` never waits. Disable the save button while `isLoading`: a click during a pending create sends a second one.
- ID recovery requires a direct key field. Edit the draft in place while its create is pending: a replacement object is a new record. For arrays, custom getters or `disablePayloadSync`, merge the ID from the awaited result, or the next save creates again. Disposing the scope that created `submit()` stops form write-back, even when `execute()` ran elsewhere; the submitted object still gets its new ID.
- Use one draft per destination. A generated ID stays on its draft, so saving that draft with other params updates the same ID there. An edit that waits for a create sends the content of that moment with its own params: text typed after a change of params can reach the previous destination too.
- `execute(data)` writes the response into the draft unless `data` has a different key. Use another `submit()` or `disablePayloadSync` for an unrelated new record.

In component `setup()`, keep the action to access its reactive fields after awaiting it. The snapshot does not follow later query changes:

```ts
const users = read()
const { aborted, isSuccess, isError, data } = await users
if (!aborted && isSuccess && !isError) {
    console.log(data.length)
}
// `users.data` is still a reactive ref.
```

Before `2.1.0` awaiting an action returned the object itself at once. If your code awaits an action and then uses its refs (`data.value`, or binds them in the template after a top-level `await` in `<script setup>`), drop the `await` or keep the returned object and await it on its own as above.

To reuse an action, create it with `immediate: false` and wait for each `execute()` to finish before starting the next. Keep the handle local to the batch and do not run overlapping batches for the same records.

```ts
const { remove } = useUsersStore()

async function deleteUsers(ids: string[]) {
    const { execute, cleanup } = remove(undefined, { immediate: false })
    const confirmed: string[] = []
    try {
        for (const id of ids) {
            const { aborted, isSuccess, isError } = await execute({ id })
            if (!aborted && isSuccess && !isError) {
                confirmed.push(id)
            }
        }
        return confirmed
    }
    finally {
        cleanup()
    }
}
```

The template refs of the provider components are not awaitable. If you expose the object returned by an action with `defineExpose()`, leave `then` out the same way (`const { then, ...exposed } = read()`), otherwise an `async` function that returns the component instance resolves to the snapshot instead.

### Action lifetime

- **Inside an active Vue effect scope**, Vue stops the scope's watchers on disposal, for example when a component unmounts. By default the action also disables its query for the next store cleanup.
- **Outside a scope**, awaiting the action itself runs `cleanup()` once for its initial execution, if one started. By default this disables the query and stops its watchers. If you skip that initial execution or do not await the action, call `cleanup()` yourself when done.
- **Manual reuse:** a later `execute()` can enable the query again. Awaiting its promise or awaiting the original action again does not repeat the automatic release. For an unscoped action with `keepAlive: false`, call `cleanup()` after the last manual execution, even if you awaited the initial action.
- **With `keepAlive: true`**, `cleanup()` does nothing. Outside a scope, call `stop()` on the `read()` or `submit()` handle to stop watching future changes without disabling the retained query.

Since 2.2.0, stopping the watchers also cancels an automatic request still within its `autoExecuteDebounce` delay, whether you call `stop()` or `cleanup()` or the scope is disposed. Call `execute()` first if the last edit must be saved. Do not call it while a create is pending, because it sends a second one: edit the same draft in place and let the delay pass, and the autosave updates the new record when the create succeeds. This does not apply to `disablePayloadSync`, arrays, key getters and `action: 'create'`, where the draft does not become an update. A request in flight continues, and so does a save already waiting for a pending create.

## Components

`@volverjs/query-vue` also exposes some useful components:

### ReadProvider

`ReadProvider` is a component that allows to use `read()` action in a component tree:

```vue
<script setup lang="ts">
import { useUsersStore } from './user-store'

const { ReadProvider } = useUsersStore()
</script>

<template>
    <ReadProvider v-slot="{ isLoading, isError, data }">
        <div v-if="isLoading">
            Loading...
        </div>
        <div v-else-if="isError">
            An error occurred! 😭
        </div>
        <div v-else>
            <h1>Users</h1>
            <ul>
                <li v-for="user in data" :key="user.id">
                    {{ user.username }}
                </li>
            </ul>
        </div>
    </ReadProvider>
</template>
```

`ReadProvider` exposes all the properties returned by `read()` in the `v-slot` scope and accepts the following props:

```vue
<template>
    <ReadProvider
        v-bind="{
            /* The parameters map (default: undefined) */
            params,
            /* The `read()` options object (default: undefined) */
            options,
        }"
    />
</template>
```

### SubmitProvider

`SubmitProvider` is a component that allows to use `submit()` action in a component tree:

```vue
<script setup lang="ts">
import type { User } from './user-store'
import { ref } from 'vue'
import { useUsersStore } from './user-store'

const { SubmitProvider } = useUsersStore()
const user = ref<User>({
    username: ''
})
</script>

<template>
    <SubmitProvider v-slot="{ isLoading, isError, isSuccess, execute }" v-model="user">
        <div v-if="isLoading">
            Loading...
        </div>
        <div v-else-if="isError">
            An error occurred! 😭
        </div>
        <div v-else-if="isSuccess">
            New user created! 🎉
        </div>
        <div v-else>
            <h1>Create user</h1>
            <form @submit.prevent="execute()">
                <input
                    v-model="user.username"
                    type="text"
                    name="username"
                    placeholder="Insert username"
                >
                <button type="submit">
                    Submit
                </button>
            </form>
        </div>
    </SubmitProvider>
</template>
```

`SubmitProvider` exposes all the properties returned by `submit()` in the `v-slot` scope and accepts the following props:

```vue
<template>
    <SubmitProvider
        v-bind="{
            /* The payload (required) */
            modelValue,
            /* The parameters map (default: undefined) */
            params,
            /* The `submit()` options object (default: { immediate: false }) */
            options,
        }"
    />
</template>
```

The `v-model` directive provides a two-way binding so the reactive payload object will be updated when the `submit()` action is executed (for example with the server response).

By default `SubmitProvider` will not execute the `submit()` action immediately, but you can change this behavior with `immediate` option.

### RemoveProvider

`RemoveProvider` is a component that allows to use `remove()` action in a component tree:

```vue
<script setup lang="ts">
import { useUsersStore } from './user-store'

const { RemoveProvider } = useUsersStore()
</script>

<template>
    <RemoveProvider
        v-slot="{ isLoading, isError, isSuccess, execute }"
        :params="{ id: '123-321' }"
    >
        <div v-if="isLoading">
            Loading...
        </div>
        <div v-else-if="isError">
            An error occurred! 😭
        </div>
        <div v-else-if="isSuccess">
            Delete success! 🎉
        </div>
        <div v-else>
            <button type="button" @click="execute()">
                Delete
            </button>
        </div>
    </RemoveProvider>
</template>
```

`RemoveProvider` exposes all the properties returned by `remove()` in the `v-slot` scope and accepts the following props:

```vue
<template>
    <RemoveProvider
        v-bind="{
            /* The parameters map (required) */
            params,
            /* The `remove()` options object (default: { immediate: false }) */
            options,
        }"
    />
</template>
```

By default `RemoveProvider` will not execute the `remove()` action immediately, but you can change this behavior with `immediate` option.

## Server-side rendering

Available since 2.2.0. The server renders a page with its data, `dehydrateState()` writes the state of the stores as plain JSON, and the browser resumes it without repeating the requests.

On the server, create the app and its Pinia for every request:

```ts
import { dehydrateState } from '@volverjs/query-vue'
import { createPinia } from 'pinia'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import App from './App.vue'

export async function render() {
    const pinia = createPinia()
    const app = createSSRApp(App).use(pinia)
    const html = await renderToString(app)
    // After the render, when the reads have settled.
    // The library does not escape HTML: without this, a `</script>` in the data runs code.
    const state = JSON.stringify(dehydrateState(pinia.state.value)).replaceAll('<', '\\u003c')
    return `<div id="app">${html}</div><script id="state" type="application/json">${state}</script>`
}
```

In the browser, restore the state before any component or router guard calls `useStore()`. A store created earlier ignores it:

```ts
const pinia = createPinia()
pinia.state.value = JSON.parse(document.getElementById('state')!.textContent!)
createSSRApp(App).use(pinia).mount('#app')
```

In a component, make the server wait for the read, with `onServerPrefetch()` or with a top-level `await` inside `<Suspense>`:

```ts
const users = useUsersStore().read({ active: true })
onServerPrefetch(async () => {
    await users
})
```

`ReadProvider` makes the server wait by itself. Before 2.2.0 it rendered the loading state: a page with personal data must now stay out of a shared HTML cache. A page waits as long as its slowest read, so set a `timeout` in the HTTP client. The server does not wait for any other read, which can settle after its HTML was written as loading: the browser then resumes the data and reports a hydration mismatch.

During the render `persistence` does not apply: a component uses what the page, or a router guard, has already read. A forced execution still sends its request. The cache looks only at the parameters: reads with different credentials need different stores.

Reads share their items. If a component shows a field that only a later read brings, or changes, its HTML is already written: the browser reports a hydration mismatch and shows the new value. To avoid it, make in a router guard all the reads that share those items.

A server render never saves by itself: `submit()` with `autoExecute` created in a component starts watching in the browser. In a router guard it works on the server too, so do not use it there. `submit()` and `remove()` called in `setup()` run at once by default, on the server and again in the browser. Set `immediate: false` and call `execute()` from an event.

### What the page contains

- Only successful reads, with their items, parameters, metadata and `directory` flag. A failed or pending read is left out and the browser sends it again: if the HTML shows its error, Vue reports a hydration mismatch and renders the loading state. Do not cache such a page. Queries, `submit()` and `remove()` are never written. Other Pinia stores pass through unchanged.
- **Items and metadata are written whole, including the fields the page does not show, and so are the parameters, `defaultParameters` included.** Return only public fields from the API, send secrets as headers, and do not keep a personal page in an HTML cache shared by its visitors.
- Data follows the rules of `JSON.stringify()`: a `Date` becomes a string, a `Map` or a `Set` becomes `{}`, and a class instance becomes a plain object. A `BigInt` or a circular reference makes it throw. To keep dates, maps and `BigInt`, pass the result of `dehydrateState()` to a serializer that supports them, for example `stringify()` and `parse()` of [devalue](https://github.com/sveltejs/devalue), which also escapes `<` but throws on class instances. Item keys keep their type, number or string. A read with any other key (a `symbol`, `NaN`, `Infinity`) is left out.
- The state belongs to the user of the page, and the first `read()` accepts it without asking the server. If the browser can start with another user or other permissions, do not restore it.
- Use the same `defaultParameters`, `keyProperty` and `hashFunction` on both sides, otherwise the browser does not find the read.

### What happens in the browser

- The first `read()` with the same parameters has `success` and its data in the same tick. This also holds with `persistence: 0`: a component that hydrates gets the data of its HTML, also after a router guard has read it, unless a newer request has replaced them in the meantime. Other reads made after the first follow their `persistence` as usual. A forced execution always sends its request.
- `persistence` counts from the browser, not from the server, so a page can stay in an HTML cache for longer than that. It starts again each time a component or a guard uses the read.
- Restored reads belong to no query. The automatic clean up spares them until a component hydrates with them, or until `defaultPersistence` is over, so the chunk of a page can load slowly and a component can hydrate late. An explicit `cleanUp()` removes them at once. A component that hydrates after they are removed sends its request and can report a mismatch. After the hydration they follow the usual rules.

### Requests on the server

Stores of different Pinia instances never join each other's requests, even when they share a repository or set the same `key` in `repositoryOptions`. One exception: on a server that defines a global `window`, for example with jsdom, two loaded copies of the library must not share a repository.

A repository defined in a module is one for the whole server. If a request needs its own host or token, create its store first, with the same name. Components keep calling `useUsersStore()`:

```ts
// stores/users.ts
export function createUsersStore(client: HttpClient) {
    return defineStoreRepository(new RepositoryHttp<User>(client, 'users/:id?'), 'users')
}
export const useUsersStore = createUsersStore(new HttpClient({ prefix: 'https://my-domain.com' }))

// server, after `app.use(pinia)` and before the render
const client = new HttpClient({
    prefix: 'https://my-domain.com',
    headers: { Authorization: `Bearer ${token}` },
})
createUsersStore(client)(pinia)
```

If you serialize `pinia.state.value` with `JSON.stringify()` today, wrap it in `dehydrateState()` and empty the HTML cache when you deploy: the maps of the store were written as `{}`, and `read()` fails on them. Empty it also if you go back to an earlier version, which cannot read the new state.

## Claude Code skill

This repository ships an installable [Claude Code](https://docs.claude.com/en/docs/claude-code) skill that helps agents build Vue 3 data fetching and mutations with `@volverjs/query-vue`. It covers store scaffolding with `defineStoreRepository`, the `read`/`submit`/`remove` actions and their options, the provider components, and the caching/normalized-item-cache model.

```bash
npx skills add volverjs/query-vue
```

See [`skills/volverjs-query-vue/README.md`](skills/volverjs-query-vue/README.md) for details.

## Acknoledgements

`@volverjs/query-vue` is inspired by [`React Query`](https://react-query-v3.tanstack.com/).

## License

[MIT](http://opensource.org/licenses/MIT)

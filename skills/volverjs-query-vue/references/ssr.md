# Server-side rendering

Available since query-vue 2.2.0. `dehydrateState(pinia.state.value)` returns plain objects for
`JSON.stringify()`. The browser assigns the parsed state to `pinia.state.value` and every store
resumes its reads by itself, including stores in code-split chunks. For a complete server see
`node.md`.

```ts
// server: app, router and Pinia are new for every request
const pinia = createPinia()
const app = createSSRApp(App).use(pinia)
const html = await renderToString(app)
// after the render; escaping is up to the app
const state = JSON.stringify(dehydrateState(pinia.state.value)).replaceAll('<', '\\u003c')
// -> <script id="state" type="application/json">${state}</script>

// browser: before the first useStore(), router guards included
const pinia = createPinia()
pinia.state.value = JSON.parse(document.getElementById('state')!.textContent!)
createSSRApp(App).use(pinia).mount('#app')
```

## Reading in a component

The server must wait for the read, or the HTML shows it as loading:

```ts
const users = useUsersStore().read({ active: true })
onServerPrefetch(async () => {
  await users
})
```

A top-level `await users` inside `<Suspense>` works too. `ReadProvider` makes the server wait by
itself. Before 2.2.0 it rendered the loading state, so a page with personal data must now stay
out of a shared HTML cache.

## Rules

- **Never write in `setup()`**: `submit()` and `remove()` run at once by default, on the server and
  again in the browser. Set `immediate: false`. In a component `autoExecute` saves only in the
  browser; in a router guard it saves on the server too, so do not use it there.
- The cache looks only at the parameters: reads with different credentials need different stores.
- Reads share their items: a component that shows a field brought by a later read is already
  written, and the browser reports a mismatch. Make in a router guard all the reads that
  share those items.
- **Never pass `pinia.state.value` to `JSON.stringify()` directly.** The store keeps `Map`s: they
  become `{}` and `read()` fails in the browser.
- **Always escape `<`** (or use the escape of the server framework). The data can contain `</script>`.
- **Items and parameters are written whole**, including fields the page does not show and
  `defaultParameters`. Send secrets as headers. Do not put a personal page in a shared HTML cache.
- Only successful reads are written. The browser sends failed and pending ones again, with a
  hydration mismatch if the HTML shows the error. Do not cache such a page.
- The page waits as long as its slowest read: set a `timeout` in the HTTP client.
- Data follows `JSON.stringify()`: `Date` becomes a string, `Map` becomes `{}`, `BigInt` throws.
  To keep them use `stringify()` and `parse()` of `devalue` on the result of `dehydrateState()`.
  It throws on class instances, for example with the `class` option of `RepositoryHttp`.
  Reads with any other item key (`symbol`, `NaN`, `Infinity`) than a string or a number are left out.
- Do not restore the state if the browser can start with another user or other permissions: the
  first `read()` accepts it without asking the server.
- `defaultParameters`, `keyProperty` and `hashFunction` must match on both sides.
- `persistence` restarts in the browser. A component that hydrates gets the data of its HTML even
  with `persistence: 0`, also after a router guard has read it, unless a newer request has replaced
  them: then the browser reports a mismatch and shows the new data. Other reads made after the first
  follow their `persistence` as usual.
- During the server render `persistence` does not apply: a component uses what the page, or a
  router guard, has already read.
- The automatic clean up spares restored reads until a component hydrates with them, or until
  `defaultPersistence` is over. An explicit `cleanUp()` removes them at once. A component that
  hydrates after that sends its request and can report a mismatch.

## One repository per request

Stores of different Pinia instances never join each other's requests, not even with the same
`key` in `repositoryOptions`. For a server with two copies of the library see `node.md`. A repository in a module is still one for the whole server. When a
request has its own host or token, create its store first with the same name; components keep
calling `useUsersStore()`:

```ts
export const createUsersStore = (client: HttpClient) =>
  defineStoreRepository(new RepositoryHttp<User>(client, 'users/:id?'), 'users')
export const useUsersStore = createUsersStore(browserClient)

// server, after app.use(pinia) and before the render
createUsersStore(clientOfThisRequest)(pinia)
```

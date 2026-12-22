# Node server

A complete server render in Node, with router guards, one API client per request, an HTML cache
and failures. Read `ssr.md` first: it explains what the state contains and the hydration rules.
Requires query-vue 2.2.0. The package is ESM only in Node: `import` it, `require()` fails.

## Files

The stores. The exported one serves the browser, the factory lets the server replace its client:

```ts
// stores.ts
import type { HttpClientInstance } from '@volverjs/data'
import { HttpClient, RepositoryHttp } from '@volverjs/data'
import { defineStoreRepository } from '@volverjs/query-vue'

export type User = { id: string, name: string }
export const API = process.env.API ?? 'https://my-domain.com'

export function createUsersStore(client: HttpClientInstance) {
  return defineStoreRepository(new RepositoryHttp<User>(client, 'users/:id?'), 'users')
}
export const useUsersStore = createUsersStore(new HttpClient({ prefix: API }))
```

The app, created for every request on the server and once in the browser:

```ts
// app.ts
import type { StateTree } from 'pinia'
import { createPinia } from 'pinia'
import { createSSRApp, h } from 'vue'
import { createMemoryHistory, createRouter, createWebHistory, RouterView } from 'vue-router'
import { routes } from './routes.ts'
import { useUsersStore } from './stores.ts'

export function createApp(state?: Record<string, StateTree>) {
  const pinia = createPinia()
  if (state) {
    // browser only, before any useStore()
    pinia.state.value = state
  }
  const app = createSSRApp({ render: () => h(RouterView) }).use(pinia)
  const history = typeof window === 'undefined' ? createMemoryHistory() : createWebHistory()
  const router = createRouter({ history, routes })

  router.beforeEach(async (to) => {
    if (!to.params.id) {
      return
    }
    // outside a component, always pass the Pinia of this app
    const { error } = await useUsersStore(pinia).read({ id: to.params.id })
    if ((error as { response?: Response } | undefined)?.response?.status === 404) {
      return '/404'
    }
    if (error) {
      throw error
    }
  })
  return { app: app.use(router), router, pinia }
}
```

The render of one request:

```ts
// entry-server.ts
import type { StateTree } from 'pinia'
import { HttpClient } from '@volverjs/data'
import { dehydrateState } from '@volverjs/query-vue'
import { renderToString } from 'vue/server-renderer'
import { createApp } from './app.ts'
import { API, createUsersStore } from './stores.ts'

// A page that shows an error or a loading state must not be cached.
function allRead(state: Record<string, StateTree>) {
  return Object.values(state).every(({ hashes }) =>
    !(hashes instanceof Map) || [...hashes.values()].every(({ status }) => status === 'success'))
}

export async function render(url: string, token?: string) {
  const { app, router, pinia } = createApp()
  // before the router starts: the guards and the components get this instance
  createUsersStore(new HttpClient({
    prefix: API,
    timeout: 1000,
    retry: 0,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  }))(pinia)
  await router.push(url)
  await router.isReady()
  const html = await renderToString(app)
  return {
    html,
    state: JSON.stringify(dehydrateState(pinia.state.value)).replaceAll('<', '\\u003c'),
    status: Number(router.currentRoute.value.meta.status ?? 200),
    // never cache the page of a user for the others
    cacheable: !token && allRead(pinia.state.value),
  }
}
```

The HTTP server. Any framework works, the rules are the same:

```ts
// server.ts
import { createServer } from 'node:http'
import { render } from './entry-server.ts'

const cache = new Map<string, string>() // use a cache with a size limit and an expiry

export const server = createServer(async (req, res) => {
  const url = req.url ?? '/'
  const token = req.headers.authorization?.replace('Bearer ', '')
  try {
    let page = token ? undefined : cache.get(url)
    if (!page) {
      const { html, state, status, cacheable } = await render(url, token)
      page = `<div id="app">${html}</div><script id="state" type="application/json">${state}</script>`
      res.statusCode = status
      if (cacheable) {
        cache.set(url, page)
      }
    }
    res.setHeader('content-type', 'text/html; charset=utf-8').end(page)
  }
  catch (error) {
    console.error(error)
    res.writeHead(500).end()
  }
})
```

The browser waits for the router before it hydrates, so the first render matches the HTML:

```ts
// entry-client.ts
import { createApp } from './app.ts'

const state = document.getElementById('state')?.textContent
const { app, router } = createApp(state ? JSON.parse(state) : undefined)
await router.isReady()
app.mount('#app')
```

## Rules

- **One app, router and Pinia per request.** A Pinia in a module mixes the data of the visitors.
- **Pass the Pinia outside components**: `useUsersStore(pinia)` in guards, middleware and after an
  `await`. Without it Pinia uses the last active one, which can belong to another request.
- **Create the store of the request before `router.push()`.** Later it already exists, with the
  client of the module.
- **Stop at a failed read in a guard.** A failed read is not cached: if the navigation goes on,
  the component asks again, so the calls double and the timeouts add up.
- **Read in a component what the page can live without.** Its failure renders the error branch,
  the page still answers 200 and `allRead()` keeps it out of the cache.
- **Set `timeout` and `retry` in the client of the server.** ky waits 10 seconds and repeats a
  failed GET by default.
- A guard and a component that read the same parameters send one request, even with
  `persistence: 0`.
- **Load one copy of the library.** Call `dehydrateState()` from the same bundle as the app
  (`entry-server`), and do not share a repository between two copies.
- The library starts no timer and no listener without `window`. A server that defines a global
  `window` (jsdom, happy-dom) starts the idle clean up of every store: set `cleanUpEvery: false`.

## Without a page: scripts, workers and tests

The stores work in plain Node too. Nothing cleans them up there, because the automatic clean up
needs `window`: call `cleanUp()` in a process that lives long.

```ts
// script.ts
import { createPinia } from 'pinia'
import { useUsersStore } from './stores.ts'

const users = useUsersStore(createPinia())

export async function loadUser(id: string) {
  const { item, isError, error } = await users.read({ id })
  if (isError) {
    throw error
  }
  users.cleanUp()
  return item
}
```

## Check it

- Send concurrent requests for the same URL with different users and search each page, state
  included, for the data of the others.
- Load a page in a real browser: no hydration warning and no API call at the start. Repeat with a
  slow page chunk, and with a page from the HTML cache older than `persistence`.
- Make the API fail and hang: the server must answer within the timeout and cache nothing.

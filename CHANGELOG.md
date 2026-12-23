# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.3.0] - 2026-12-23

### Changed

- The `key` a repository receives for a read has a new prefix after each save or deletion, even a failed one, and when a read replaces an aborted request that has not ended yet. `RepositoryHttp` needs no change. A custom repository that joins requests must use `key`, not the parameters, and one that stores responses by `key` does not find the earlier ones after a write.

### Fixed

- A list reloaded after a save or a deletion, while its previous request was still in flight, sent no request and could miss the new row or show the old ones. A new read no longer joins a request sent before the last write of the store ended. If the same query, without `group`, was waiting on the older request, that call ends with `aborted: true`.
- With `persistence: 0`, when two components read the same parameters and one of them moves to others while loading, the other one receives its rows. In 2.2.0 and 2.2.1 it could stay empty.

## [2.2.1] - 2026-12-23

### Fixed

- After a save, a form no longer shares with the cache a class instance without a `clone()` method, for example with the `class` option of `RepositoryHttp`. In 2.2.0 the text typed in the form showed in the lists before the save, and stayed there if the save failed. The form now receives a copy with the same class, at any depth, when the whole state of the instance is in ordinary fields. The [README](https://github.com/volverjs/query-vue#await) lists the exceptions, among them classes with `#private` fields.
- With `autoExecute`, `SubmitProvider` no longer repeats a save without end when the row has a `clone()` method or contains an invalid date or values such as `Headers`, `URLSearchParams`, `Blob` or the dates of a library, if the parent passes the emitted model back, as `v-model` does.

## [2.2.0] - 2026-12-22

This release adds server-side rendering and changes how overlapping reads, writes and form edits settle. The peer dependencies are the same as in 2.1.3. Check the points under Changed when upgrading.

### Added

- Server-side rendering: `dehydrateState(pinia.state.value)` returns the successful reads of every store in a form ready to be serialized. The data follows the rules of `JSON.stringify()`: the [README](https://github.com/volverjs/query-vue#server-side-rendering) says how to keep dates, maps and `BigInt`. In the browser, assign the parsed state to `pinia.state.value` before any component or router guard creates a store, and the first `read()` with the same parameters has its data in the same tick, without a request, even from a page cached for longer than the persistence.

### Changed

- Awaited results belong to the execution you awaited. Their plain data is a copy: editing a result no longer edits the cache.
- A draft edited during a save keeps your edits. After a create it receives only the new ID, not the fields computed by the server.
- Stopping a `read()` or `submit()` watcher, for example when a component unmounts, now cancels an automatic request still within its debounce delay. Call `execute()` first if the last edit must be saved. Do not call it while a create is pending, because it sends a second one: edit the same draft in place and let the delay pass, and the autosave updates the new record when the create succeeds. This does not apply to `disablePayloadSync`, arrays, key getters and `action: 'create'`, where the draft does not become an update. Requests in flight, and a save already waiting for a pending create, are unaffected.
- When you use `autoExecute` on a form, use one draft per destination (for example per team) and disable the save button while `isLoading`. The [submit guide](https://github.com/volverjs/query-vue/blob/main/skills/volverjs-query-vue/references/submit.md#autosave-and-overlapping-saves) lists the limits.
- During a server render, `ReadProvider` waits for its read and renders the data instead of the loading state. If you already keep such a page in an HTML cache shared by its visitors, check that the data is the same for all of them before you upgrade.

### Fixed

- Stores of different Pinia instances no longer join each other's requests through a shared repository. On a server, two visitors reading the same parameters at the same time could receive the same response, even with different `headers` in `repositoryOptions`. A `key` set in `repositoryOptions` stays within its Pinia too. The `key` a custom repository receives now has a prefix for each Pinia, except the first one of a browser.
- `require('@volverjs/query-vue')` works on Node.js versions that can `require()` an ES module: 20.19, or 22.12 and later. It failed because it loaded the UMD build, which needs an entry that `@volverjs/data` does not export. The UMD file for script tags stays at `dist/index.umd.js`.
- `submit()` with `autoExecute` no longer sends a request when a component changes the draft or the params during a server render.
- `submit()` routes an update using the explicit request key, then the payload key, then the store default. A recovered ID also takes precedence over a default.
- A slow or interrupted read no longer brings back stale or deleted rows, even after cleanup: it never replaces a save or a deletion confirmed after it started. Directory reads, discarded pages and pending deletions no longer retain unrelated rows for ordering.
- Each awaited result has independent plain data, parameters and metadata. Native URL parameters remain usable. A copy failure no longer blocks shared readers or changes a confirmed save into a failure.
- Cache hits during a page write return a consistent snapshot. Reusing a query name after a reset no longer mixes pages from different groups.
- An autosave stays with the edited draft and its params when `ignoreUpdates()` shows another record. It waits for a pending create of the same draft instead of sending a second POST, and does not repeat an unconfirmed create. Saving another draft shown by the same payload ref no longer cancels its request, and a draft with the same ID but other params no longer receives its response. With a plain payload, saving another record still cancels the previous request. Arrays, custom key getters and `disablePayloadSync` cannot receive the new ID, so an edit made during their create can still create twice.
- Writable fields on sealed clones are copied without changing their descriptors.
- `SubmitProvider` observes parent edits before the parent adopts an emitted model. Disposing the scope that created `submit()` stops form write-back, including for manual executions.
- Primitive drafts with custom keys and drafts with unreadable optional fields no longer fail during tracking. An unreadable rejection reason no longer leaves shared readers loading.
- A synchronous cache edit no longer changes the server response returned to a read's callers, including readers joining during publication.
- A pending DELETE keeps its original selection when a reactive array changes or the repository edits its parameters. A successful save no longer inherits metadata from a previous write.
- A save response no longer replaces an edited, cleared or switched draft. For an edited create, `SubmitProvider` emits the recovered ID via `update:modelValue` without overwriting unsent fields or treating custom getters as writable keys.
- `SubmitProvider` no longer resubmits the same `v-model` update when its parent accepts a save response with `autoExecute` enabled.
- If a repository throws or rejects with a non-`Error` value, `read()`, `submit()` and `remove()` now expose an `Error` with the original value in `cause`. Existing errors retain their identity.
- When two `read()` requests for the same parameters overlap, a late result or error from the older request no longer clears the newer request's loading state or replaces its cached data. If a repository reuses a pending promise, each refresh keeps its own fallback rows and metadata on failure.
- Large result sets no longer exceed the JavaScript argument limit when assembling the rows returned by `read()`.
- A refresh started by a synchronous Vue watcher when a read succeeds or fails now updates the cache and finishes loading for all callers.
- Awaiting `submit()` or `remove()` now returns that request's outcome even if another action reuses the query name. Late responses no longer overwrite a newer result for the same action and parameters.
- Cache cleanup preserves all pages of a group when a replacement is disposed before it takes over. A synchronous cleanup during payload synchronization no longer drops the submitted row.
- An aborted read reports its original parameters and cached data instead of a later query's result. An interrupted refresh no longer mixes versions of previously cached rows.
- A failed retry no longer hides a confirmed update or deletion from other queries. For overlapping creates on the same draft, a confirmed ID can be recovered without overwriting later edits.

## [2.1.3] - 2026-12-18

### Changed

- `@volverjs/data` 3.x is now supported alongside 2.x. Existing 2.x clients can keep `prefixUrl`. When upgrading to 3.x, use Node.js 22 or later, rename `prefixUrl` to `prefix` and update ky hooks to accept a single state object.

## [2.1.2] - 2026-12-16

### Changed

- Refreshed the library build and TypeScript declarations. The published package still supports Node.js 19 with compatible peers and continues to use `@volverjs/data` 2.x. No HTTP client configuration changes are needed.

## [2.1.1] - 2026-10-01

### Changed

- A `read()` that moves to params already cached or already loading now aborts its own previous request too, as it does when it sends a new one (unless another query still waits on that request);
- the hash of a `submit()` or `remove()` in flight now holds the `promise` of its request, as the one of a `read()` does.

### Fix

- Re-executing a query with other params could abort the request of another query with the same params: that query lost its result and stayed `idle`, with no data and no error. A query now aborts only its own previous request;
- a `read()` that joins a request in flight with the same params now keeps it running when the query that sent it moves on, and gets its data: the request is aborted only when no query waits on it any more. A joining `read()` cleaned up meanwhile (for example by a component unmount) is no longer enabled again when the request ends, which kept its query in the store for ever. While it waits, the joining `read()` now shows the request as loading instead of `idle`, and if it moves to other params meanwhile it no longer switches back to the old ones when that request ends;
- two `read()` calls sharing a `name` now follow the params of the last execution, instead of switching back to the params of a request that ends later;
- with a `persistence` shorter than a request, a `read()` that sends the same request again now releases the older one, a `read()` that joins the newer one is no longer aborted by the query that sent it, and the hash no longer stays `loading` for ever when such requests overlap. A repository that hands back the request in flight for the same key is supported too: asking for it again no longer aborts it;
- a `read()` with the params of a request that was just aborted, before that request ends, now sends a new request instead of resolving as aborted;
- an aborted request no longer resets to `idle` the result of another query with the same params, also with a repository whose requests have no `abort`;
- `submit()` wrote the key of its payload into the `params` passed to it: a later `execute()` with the payload of another item still updated the first one, and with reactive `params` and `autoExecute` the same update was sent twice. The params passed to `submit()` are no longer modified.

## [2.1.0] - 2026-09-30

### Added

- `read()`, `submit()` and `remove()` now return an awaitable object (a `PromiseLike`, like VueUse's `useFetch`): awaiting it waits for the execution started by the call and resolves to the same plain snapshot `execute()` resolves to (`isSuccess`, `isError`, `error`, `aborted`, ...). `const { isSuccess } = await remove({ id })` now does what it reads: before, `await` returned the object at once, before the request ended, and `isSuccess` was a `ComputedRef`, always truthy, so the success branch also ran on failed requests;
- awaiting never rejects (a failure resolves with `isError: true`, an aborted request with `aborted: true`), settles on the execution started by the call only (the first one with `autoExecute`), resolves at once to the current snapshot when the call starts no execution (`immediate: false`, or `executeWhen` false) and never starts a request itself, so `Promise.resolve()` or a `return` from an async function cannot run the action twice;
- the reactive fields and `execute()` are unchanged, and the provider components' template refs are not thenable.

### Changed

- Code that awaited an action, or returned it from an async function, and then used its refs now gets plain values: `const { data } = await read()` followed by `data.value` is now a type error, and the same destructuring after a top-level `await` in `<script setup>` renders once and no longer updates. Drop the `await`, or keep the returned object and await it on its own (`const users = read(); await users`);
- actions are cleaned up when the effect scope that created them is disposed, instead of on component unmount only: components behave as before, and `effectScope()` and Pinia setup stores are now covered too;
- dependencies update: minor/patch updates to `@types/node`, `eslint`, `unplugin-dts`, `vite` and `vitest`; `packageManager` bumped to `pnpm@12.8.1`.

### Fix

- An action created outside any effect scope (an event handler, a plain async function) was never cleaned up, so its query, hash and items stayed in the store for ever: awaiting it now releases its query once the awaited execution settles, unless `keepAlive` is `true`;
- a request that could not be built (for example a `RepositoryHttp` template with a missing path parameter) made `execute()` reject, with an unhandled rejection on the immediate execution, and left the query idle; the query now gets the error and `execute()` resolves with `isError: true`;
- a `read()` joining an in-flight request with the same params rejected, with an unhandled rejection, when that request failed, and its query never showed the error; it now joins the query and resolves with the error state, keeps the shared error, and resolves with `aborted: true` when the shared request is aborted.

## [2.0.8] - 2026-09-17

### Changed

- Dependencies update: `@vueuse/core` `^14.3.0` -> `^15.0.0` and `vitest` `^4.1.10` -> `^5.0.1` (major bumps), plus minor/patch updates to `@antfu/eslint-config`, `@types/node`, `@vitejs/plugin-vue`, `@vue/language-core`, `@vue/shared`, `@vue/test-utils`, `eslint`, `happy-dom`, `pinia`, `unplugin-dts`, `vite`, `vue` and `vue-tsc`; `packageManager` bumped to `pnpm@12.4.2`;
- `@vueuse/core` peer dependency range widened to `^14.3.0 || ^15.0.0`, so consumers can stay on v14 or move to v15;
- peer dependency ranges normalized from the redundant `^x.y.x` form to plain `^x.y.z` (same resolved intervals).

## [2.0.7] - 2026-07-20

### Changed

- Dependencies update: `pinia` `^3.0.4` -> `^4.0.2` and `@pinia/testing` `^1.0.3` -> `^2.0.1` (major bumps), plus minor/patch updates to `@antfu/eslint-config`, `@types/node`, `@vitejs/plugin-vue`, `@vue/language-core`, `@vue/shared`, `eslint`, `happy-dom`, `vite`, `vitest`, `vue` and `vue-tsc`; `packageManager` bumped to `pnpm@11.15.1`.

## [2.0.6] - 2026-06-16

### Added

- `keepAlive` option for the `remove()` action, consistent with `read()` and `submit()`;
- `volverjs-query-vue` Claude Code plugin / agent skill (under `skills/`) that teaches AI coding agents how to use the library; installable with `/plugin marketplace add volverjs/query-vue`.

### Changed

- `submit()` `action` option is now restricted to `'create' | 'update'` (the only meaningful write operations);
- `submit().data` and the `remove()` action `errors` are now always arrays (empty instead of `undefined`), consistent with `read()`.

### Fix

- Portable type declarations: the emitted `.d.ts` referenced `@vue/shared` through a non-portable `.pnpm/…` path (TS2883), which broke type-checking for consumers; it now emits a bare `@vue/shared` specifier;
- `submit()` derived query names from `Date.now()`, so two submissions in the same millisecond could collide and overwrite each other's state; query names are now random;
- `submit()` could throw and flip to an error state on an empty response because `clone()` failed on `undefined`; `clone()` now returns `undefined`/`null` untouched;
- `cleanUpEvery` could not be disabled because of the default fallback; passing `0` or `false` now disables the automatic idle clean up;
- `cleanUp()` never evicted items from the normalized cache, so it could grow unbounded; items no longer referenced by any hash are now removed.

## [2.0.5] - 2026-03-26

### Fix

- `unplugin-dts` was generating `.d.ts` files in `dist/src/` instead of `dist/`; fixed by passing `compilerOptions: { rootDir: 'src' }` to the plugin in `vite.config.ts` and updated all type paths in `package.json` accordingly (`exports`, `types`, `typesVersions`, `afterBuild` hook).

## [2.0.4] - 2026-03-25

### Fix

- `dist/src/types.d.ts` was not generated by `unplugin-dts` when the source file only contains `export type` declarations; added an `afterBuild` hook in `vite.config.ts` that copies `src/types.ts` to `dist/src/types.d.ts` as a workaround.

## [2.0.3] - 2026-03-25

### Fix

- `dist/index.d.ts` was empty after upgrading to `unplugin-dts` v4; removed obsolete `insertTypesEntry` option and updated `package.json` types entry to `dist/src/index.d.ts`.

## [2.0.2] - 2026-03-25

### Added

- `status` computed ref exposed from `read()`, `submit()` and `remove()` actions;
- `errors` array exposed from `read()`, `submit()` and `remove()` actions;
- `ReadProvider`, `SubmitProvider` and `RemoveProvider` now expose all properties returned by their respective actions in the default slot.

### Changed

- Minimum Node.js version bumped to `>= 19.x` (global `crypto.getRandomValues` is available natively).

### Fix

- Abort of in-flight requests was broken when `persistence` was set to `0`; the abort logic now bypasses the persistence check when looking up the previous hash.

## [2.0.1] - 2025-09-16

### Added
- `keyProperty` option now can be also a function or an object with `name` and `get` properties; 

## [2.0.0] - 2025-03-26

### Changed

- `@volverjs/data@2.x.x` support;
- Hash `method` is now `action`;
- `cleanHashes` is now `cleanUp`.

### Added

- `repositoryOptions` for all methods;
- `repositoryOptions` as last parameter of all `execute()` functions;
- `submit()` support for multiple items;
- `reset()` method for `read()` action;
- `resetWhen` option for `read()` action;
- `resetQuery()` method.

## [1.0.3] - 2023-10-03

### Added

- `defaultParameters` on `StoreRepositoryOptions`

### Fix

- Status and method are properties of hash;
- `submit()` params clone;
- `submit()` action type check.

## [1.0.2] - 2023-05-15

### Fix

- Require `node:crypto` only in node environment.

## [1.0.1] - 2023-05-15

### Added

- `ReadProvider`, `SubmitProvider` and `RemoveProvider` components;
- `immediate` option to `remove()` action;
- Read `execute()` function can be forced with `force` option.

### Fix

- Read key check is not needed with directory structure;
- - All `execute()` functions return the same values;
- `isLoading` keep `true` on request update (abort and retry);
- An empty response is allowed in `read()` action.

## [1.0.0] - 2023-04-12

### Added

- Doc example with `useRepositoryHttp()`.

### Change

- Use new `@volverjs/data` version `1.0.0`.

## [0.0.3] - 2023-03-27

### Fix

- The `execute()` function has the same output in the `read` and `submit` actions.

## [0.0.2] - 2023-03-24

### Added

- `remove()` action and tests.

### Change

- `refetch()` to `execute()`.

### Fix

- `immediate` not use debounce timeout.

## 0.0.1 - 2023-03-21

### Added

- `defineStoreRepository` a function to create a store repository;
- `read` and `submit` actions;
- `getQueryByName` and `getItemByKey` getters.

[2.3.0]: https://github.com/volverjs/query-vue/compare/v2.2.1...v2.3.0
[2.2.1]: https://github.com/volverjs/query-vue/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/volverjs/query-vue/compare/v2.1.3...v2.2.0
[2.1.3]: https://github.com/volverjs/query-vue/compare/v2.1.2...v2.1.3
[2.0.6]: https://github.com/volverjs/query-vue/compare/v2.0.5...v2.0.6
[2.0.5]: https://github.com/volverjs/query-vue/compare/v2.0.4...v2.0.5
[2.0.4]: https://github.com/volverjs/query-vue/compare/v2.0.3...v2.0.4
[2.0.3]: https://github.com/volverjs/query-vue/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/volverjs/query-vue/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/volverjs/query-vue/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/volverjs/query-vue/compare/v1.0.3...v2.0.0
[1.0.3]: https://github.com/volverjs/query-vue/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/volverjs/query-vue/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/volverjs/query-vue/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/volverjs/query-vue/compare/v0.0.3...v1.0.0
[0.0.3]: https://github.com/volverjs/query-vue/compare/v0.0.2...v0.0.3
[0.0.2]: https://github.com/volverjs/query-vue/compare/v0.0.1...v0.0.2

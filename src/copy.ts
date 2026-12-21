import { toRaw } from 'vue'

// A response graph can mix Vue proxies, ordinary records and values that need
// native internal slots. Never manufacture a class instance from its prototype.
function copyNative(value: object) {
    if (value instanceof URL) {
        return new URL(value.href)
    }
    if (value instanceof URLSearchParams) {
        return new URLSearchParams(value)
    }
    if (typeof Headers !== 'undefined' && value instanceof Headers) {
        return new Headers(value)
    }
    if (typeof File !== 'undefined' && value instanceof File) {
        return new File([value], value.name, { type: value.type, lastModified: value.lastModified })
    }
    if (typeof Blob !== 'undefined' && value instanceof Blob) {
        return value.slice(0, value.size, value.type)
    }
    if (value instanceof Date || value instanceof RegExp || value instanceof Error || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        return structuredClone(value)
    }
    return undefined
}

function copyCollection(value: Map<unknown, unknown> | Set<unknown>, seen: WeakMap<object, unknown>) {
    if (value instanceof Map) {
        const copy = new Map()
        seen.set(value, copy)
        value.forEach((v, k) => copy.set(copyValue(k, seen), copyValue(v, seen)))
        return copy
    }
    const copy = new Set()
    seen.set(value, copy)
    value.forEach(v => copy.add(copyValue(v, seen)))
    return copy
}

function copyFields(value: object, copy: object, seen: WeakMap<object, unknown>) {
    seen.set(value, copy)
    for (const key of Reflect.ownKeys(value)) {
        try {
            const target = Object.getOwnPropertyDescriptor(copy, key)
            if (!Object.prototype.propertyIsEnumerable.call(value, key)) {
                // A shallow clone can also share a hidden data field. Do not
                // introduce hidden properties or replace the clone's own state.
                if (!target?.writable || typeof target.value !== 'object' || target.value !== Object.getOwnPropertyDescriptor(value, key)?.value) {
                    continue
                }
            }
            const field = copyValue(Reflect.get(value, key), seen)
            // A sealed clone can have writable but non-configurable fields.
            Object.defineProperty(copy, key, target && 'value' in target
                ? { value: field }
                : { value: field, enumerable: true, configurable: true, writable: true })
        }
        catch {
            // One unreadable accessor must not suppress the other fields.
        }
    }
    return copy
}

function copyObject(value: object, seen: WeakMap<object, unknown>): unknown {
    if (Array.isArray(value)) {
        const copy: unknown[] = []
        copy.length = value.length
        return copyFields(value, copy, seen)
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype === Object.prototype || prototype === null) {
        return copyFields(value, Object.create(prototype), seen)
    }
    if (value instanceof Map || value instanceof Set) {
        return copyCollection(value, seen)
    }
    const native = copyNative(value)
    if (native !== undefined) {
        return native
    }
    if ('clone' in value && typeof value.clone === 'function') {
        const copy = value.clone()
        if (copy && typeof copy === 'object' && copy !== value) {
            return copyFields(value, copy, seen)
        }
    }
    // Opaque instances may depend on private fields. Only their owner knows
    // how to construct another valid instance.
    return value
}

function copyValue(input: unknown, seen: WeakMap<object, unknown>): unknown {
    if (input === null || typeof input !== 'object') {
        return input
    }
    try {
        const value = toRaw(input)
        if (!seen.has(value)) {
            seen.set(value, copyObject(value, seen))
        }
        return seen.get(value)
    }
    catch {
        // A detached buffer, revoked proxy or failed user clone is unavailable
        // to this caller, not a failure of the original request.
        return undefined
    }
}

export function copyData<T>(value: T): T {
    return copyValue(value, new WeakMap()) as T
}

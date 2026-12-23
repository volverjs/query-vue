import { isReactive, reactive, toRaw } from 'vue'

// A response graph can mix Vue proxies, ordinary records and values that need
// native internal slots.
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

function copyCollection(value: Map<unknown, unknown> | Set<unknown>, seen: WeakMap<object, unknown>, rebuild: boolean) {
    if (value instanceof Map) {
        const copy = new Map()
        seen.set(value, copy)
        value.forEach((v, k) => copy.set(copyValue(k, seen, rebuild), copyValue(v, seen, rebuild)))
        return copy
    }
    const copy = new Set()
    seen.set(value, copy)
    value.forEach(v => copy.add(copyValue(v, seen, rebuild)))
    return copy
}

function copyFields(value: object, copy: object, seen: WeakMap<object, unknown>, rebuild: boolean) {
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
            const field = copyValue(Reflect.get(value, key), seen, rebuild)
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

// Whether the whole state of an instance is in ordinary fields. An own function can
// be bound to the instance. Vue does not track frozen, raw and native objects: they
// are values, not records to edit.
function canRebuild(value: object) {
    const fields = Reflect.ownKeys(value).map(key => Object.getOwnPropertyDescriptor(value, key)!)
    return isReactive(reactive(value)) && fields.length > 0
        && fields.every(field => field.enumerable && 'value' in field && typeof field.value !== 'function')
}

function copyObject(value: object, seen: WeakMap<object, unknown>, rebuild: boolean): unknown {
    if (Array.isArray(value)) {
        const copy: unknown[] = []
        copy.length = value.length
        return copyFields(value, copy, seen, rebuild)
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype === Object.prototype || prototype === null) {
        return copyFields(value, Object.create(prototype), seen, rebuild)
    }
    if (value instanceof Map || value instanceof Set) {
        return copyCollection(value, seen, rebuild)
    }
    const native = copyNative(value)
    if (native !== undefined) {
        return native
    }
    if ('clone' in value && typeof value.clone === 'function') {
        const copy = value.clone()
        if (copy && typeof copy === 'object' && copy !== value) {
            return copyFields(value, copy, seen, rebuild)
        }
    }
    // Opaque instances may depend on private fields. Only their owner knows
    // how to construct another valid instance.
    return rebuild && canRebuild(value)
        ? copyFields(value, Object.create(prototype), seen, rebuild)
        : value
}

function copyValue(input: unknown, seen: WeakMap<object, unknown>, rebuild: boolean): unknown {
    if (input === null || typeof input !== 'object') {
        return input
    }
    try {
        const value = toRaw(input)
        if (!seen.has(value)) {
            seen.set(value, copyObject(value, seen, rebuild))
        }
        return seen.get(value)
    }
    catch {
        // A detached buffer, revoked proxy or failed user clone is unavailable
        // to this caller, not a failure of the original request.
        return undefined
    }
}

/**
 * `copies` tells later which object each copy was made from. With `rebuild`, an
 * instance without `clone()` becomes a new object of the same class, if possible,
 * instead of staying shared: a form edits its rows in place.
 */
export function copyData<T>(value: T, copies = new WeakMap<object, unknown>(), rebuild = false): T {
    return copyValue(value, copies, rebuild) as T
}

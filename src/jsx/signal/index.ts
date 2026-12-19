/**
 * @module
 * Signals for Hono JSX.
 *
 * @experimental
 * `hono/jsx/signal` is an experimental feature.
 * The behavior in a component might be changed.
 */

import { SIGNAL, signalHook } from '../constants'
import type { SignalScope } from '../constants'

export interface ReadonlySignal<T> {
  readonly value: T
  /** Read the value without tracking it as a dependency. */
  peek(): T
  /**
   * Call `fn` with the current value and whenever it changes. Returns an unsubscribe function.
   * It is an effect. So in a component, it is kept and disposed like `effect()`.
   */
  subscribe(fn: (value: T) => void): () => void
  readonly [SIGNAL]: true
}

export interface Signal<T> extends ReadonlySignal<T> {
  value: T
}

// A signal has `s`. An effect and a component have `d`. A computed has both.
// The signals, the computeds and the effects are class instances, so that they share the shape and
// the methods: an object literal with an accessor gets its own hidden class per object.
type Reactive = {
  v: number // version. incremented when the value changes
  s?: Set<Reactive> // subscribers
  d?: Map<Reactive, number> // dependencies, and their versions when they were read
  n?: () => void // notify that a dependency may have changed
  r?: () => void // make the value and the version up to date. only for a computed
  h?: unknown[][] // signals, computeds and effects created in the component. only for a component
  i?: number // index of the next one to be created in the component
  c?: number // number of the ones created in the first render of the component
  p?: Reactive // source that changes whenever the component is re-rendered
}

// The renderer may swallow an error in a re-render, so log it too
const throwOrderError = (): never => {
  const error = new Error(
    'signal(), computed() and effect() must be called in the same order in every render'
  )
  console.error(error)
  throw error
}

// In a component, return the one created by the same call in the first render.
// `getArg` returns the argument of the latest render. Called only in a component: outside one, the
// callers create it directly.
const perComponent = <T, A>(kind: number, create: (getArg: () => A) => T, arg: A): T => {
  const observer = currentObserver!
  const created = observer.h!
  const index = observer.i!++
  if (observer.c !== undefined && (index >= observer.c || created[index][2] !== kind)) {
    throwOrderError()
  }
  const slot = (created[index] ||= [undefined, undefined, kind]) as [T?, A?, number?]
  slot[1] = arg
  return (slot[0] ||= create(() => slot[1] as A))
}

let currentObserver: Reactive | undefined
let globalVersion = 0 // incremented when any signal is written
let batchDepth = 0
let isScheduled = false
let isFlushing = false
let isServerRender = false
// an effect, or the re-render of a component, to run with the effects
type Runnable = { e: () => void }
const pendingEffects: Set<Runnable> = new Set()

// The value that `subscribe()` reads. A signal and a computed implement it.
type Readable<T> = { _read(): T }

// A computed subscribes to its dependencies only while it has subscribers. So a computed that
// nobody subscribes to is not referenced by its dependencies, and can be collected.
const subscribe = (source: Reactive, observer: Reactive): void => {
  if (!source.s!.size) {
    source.d?.forEach((_, dependency) => subscribe(dependency, source))
  }
  source.s!.add(observer)
}

const unsubscribe = (source: Reactive, observer: Reactive): void => {
  if (source.s!.delete(observer) && !source.s!.size) {
    source.d?.forEach((_, dependency) => unsubscribe(dependency, source))
  }
}

const track = (source: Reactive): void => {
  const observer = currentObserver
  if (observer) {
    observer.d!.set(source, source.v)
    if (!observer.s || observer.s.size) {
      subscribe(source, observer)
    }
  }
}

const untrack = (observer: Reactive): void => {
  // Map#clear() allocates a new table even if the map is empty, as it is on the first run
  if (observer.d!.size) {
    observer.d!.forEach((_, source) => unsubscribe(source, observer))
    observer.d!.clear()
  }
}

const isStale = (observer: Reactive): boolean => {
  for (const [source, version] of observer.d!) {
    source.r?.()
    if (source.v !== version) {
      return true
    }
  }
  return false
}

const runWith = <T>(observer: Reactive | undefined, fn: () => T): T => {
  const prev = currentObserver
  currentObserver = observer
  try {
    return fn()
  } finally {
    currentObserver = prev
  }
}

const flush = (): void => {
  isScheduled = false
  if (isFlushing) {
    return
  }
  isFlushing = true
  let hasError = false
  let error: unknown
  try {
    for (let i = 0; pendingEffects.size; i++) {
      if (i === 100) {
        pendingEffects.clear()
        throw new Error('Cycle detected')
      }
      for (const run of [...pendingEffects]) {
        try {
          // skip the one that was disposed or already run by the others in this loop
          if (pendingEffects.delete(run)) {
            // batch() may be called in a component or a computed, so do not track here
            const prev = currentObserver
            currentObserver = undefined
            try {
              run.e()
            } finally {
              currentObserver = prev
            }
          }
        } catch (e) {
          // run the remaining effects, then throw the first error
          if (!hasError) {
            hasError = true
            error = e
          }
        }
      }
    }
  } finally {
    isFlushing = false
  }
  if (hasError) {
    throw error
  }
}

const notify = (source: Reactive): void => {
  // the subscribers may change while they are notified, so iterate over a copy
  ;[...source.s!].forEach((observer) => observer.n!())
  if (pendingEffects.size && !batchDepth && !isScheduled && !isFlushing) {
    isScheduled = true
    queueMicrotask(flush)
  }
}

// what effect() and subscribe() return on the server
const noop = (): void => {}

const subscribeTo = <T>(source: Reactive & Readable<T>, fn: (value: T) => void): (() => void) => {
  if (isServerRender) {
    // like effect(), it does nothing on the server
    return noop
  }
  if (!currentObserver?.h) {
    const subscription = new SubscriptionImpl(source, fn)
    return () => subscription._dispose()
  }
  // In a component, it is an effect kept and disposed with the component, with `fn` of the latest render
  let initialized = false
  let prev: T
  return effect(() => {
    const value = source._read()
    if (!initialized || !Object.is(prev, value)) {
      initialized = true
      prev = value
      // untracked, without a closure per call
      const observer = currentObserver
      currentObserver = undefined
      try {
        fn(value)
      } finally {
        currentObserver = observer
      }
    }
  })
}

// A subscription by `subscribe()` outside a component. It depends only on its source, so it is linked
// to the source directly, without an effect, the map of its dependencies and the closures for them.
// It runs with the effects and calls `fn` when the value has changed, as the effect did.
class SubscriptionImpl<T> implements Reactive, Runnable {
  declare v: number
  declare _s: Reactive & Readable<T> // the source
  declare _f: (value: T) => void
  declare _p: T | undefined // the value passed to `fn` last
  declare _i: boolean // `fn` has been called
  declare _x: boolean // disposed
  constructor(source: Reactive & Readable<T>, fn: (value: T) => void) {
    this.v = 0
    this._s = source
    this._f = fn
    this._p = undefined
    this._i = false
    this._x = false
    const prev = currentObserver
    currentObserver = undefined
    try {
      let value: T
      try {
        value = source._read()
      } finally {
        // Link after reading, even if it threw, as an effect that tracked the source would be:
        // a computed without subscribers checks if it is up to date when it is read, and it
        // subscribes to its dependencies when it gets the first subscriber.
        subscribe(source, this)
      }
      this._i = true
      this._p = value
      fn(value)
    } finally {
      currentObserver = prev
    }
  }
  n(): void {
    pendingEffects.add(this)
  }
  e(): void {
    if (!this._x) {
      // read and call `fn` untracked, so that an outer observer does not depend on them
      const prev = currentObserver
      currentObserver = undefined
      try {
        const value = this._s._read()
        if (!this._i || !Object.is(this._p, value)) {
          this._i = true
          this._p = value
          this._f(value)
        }
      } finally {
        currentObserver = prev
      }
    }
  }
  _dispose(): void {
    if (!this._x) {
      this._x = true
      pendingEffects.delete(this)
      unsubscribe(this._s, this)
    }
  }
}

// A signal created outside a component is shared by all requests on the server. The server render
// reads it as it was created.
let hasWarned = false
const warnSharedWrite = (): void => {
  if (!hasWarned) {
    hasWarned = true
    console.warn(
      'A signal created outside a component was written on the server. The server render ignores ' +
        'the written value, because the signal is shared by all requests. Write to it only in the browser.'
    )
  }
}

// The fields are declared and assigned in the constructor instead of class fields, which a bundler
// that targets ES2020 or older turns into a helper call per field.
// `peek` and `subscribe` are own functions, so that they work when they are taken off the signal.
class SignalImpl<T> implements Signal<T>, Reactive, Readable<T> {
  declare readonly [SIGNAL]: true
  declare v: number
  declare s: Set<Reactive>
  declare _v: T // the value
  declare _i: T // the initial value, which the server render reads if the signal is shared
  declare _h: boolean // created outside of a server render, so shared by all requests on the server
  declare peek: () => T
  declare subscribe: (fn: (value: T) => void) => () => void
  constructor(initialValue: T) {
    this.v = 0
    this.s = new Set()
    this._v = initialValue
    this._i = initialValue
    this._h = !isServerRender
    this.peek = () => (this._h && isServerRender ? this._i : this._v)
    this.subscribe = (fn) => subscribeTo(this, fn)
  }
  _read(): T {
    if (this._h && isServerRender) {
      if (this.v) {
        warnSharedWrite()
      }
      return this._i
    }
    track(this)
    return this._v
  }
  get value(): T {
    return this._read()
  }
  set value(newValue: T) {
    if (!Object.is(this._v, newValue)) {
      this._v = newValue
      this.v++
      globalVersion++
      notify(this)
    }
  }
}
;(SignalImpl.prototype as { [SIGNAL]: true })[SIGNAL] = true

class ComputedImpl<T> implements ReadonlySignal<T>, Reactive, Readable<T> {
  declare readonly [SIGNAL]: true
  declare v: number
  declare s: Set<Reactive>
  declare d: Map<Reactive, number>
  declare _f: () => T // the function to compute the value
  declare _v: T | undefined // the value
  declare _e: unknown // the error
  declare _st: number // 0: not computed, 1: computing, 2: has a value, 3: has an error
  declare _nt: boolean // a dependency may have changed. it is notified only while it has subscribers
  declare _ck: number // `globalVersion` when it was confirmed to be up to date
  declare _h: boolean // created outside of a server render, so shared by all requests on the server
  declare peek: () => T
  declare subscribe: (fn: (value: T) => void) => () => void
  constructor(fn: () => T) {
    this.v = 0
    this.s = new Set()
    this.d = new Map()
    this._f = fn
    this._v = undefined
    this._e = undefined
    this._st = 0
    this._nt = false
    this._ck = -1
    this._h = !isServerRender
    // untracked, without a closure per call
    this.peek = () => {
      const prev = currentObserver
      currentObserver = undefined
      try {
        return this._read()
      } finally {
        currentObserver = prev
      }
    }
    this.subscribe = (fn) => subscribeTo(this, fn)
  }
  n(): void {
    if (!this._nt) {
      this._nt = true
      notify(this)
    }
  }
  r(): void {
    if (this._st === 1) {
      throw new Error('Cycle detected')
    }
    // With subscribers, it is notified of a change. Without them, nothing has changed if no
    // signal was written since the last check.
    if (this._st && (this.s.size ? !this._nt : this._ck === globalVersion)) {
      return
    }
    if (!this._st || isStale(this)) {
      const prevState = this._st
      const prevValue = this._v
      untrack(this)
      this._st = 1
      try {
        this._v = runWith(this, this._f)
        this._st = 2
      } catch (e) {
        this._e = e
        this._st = 3
      }
      if (this._st === 3 || this._st !== prevState || !Object.is(prevValue, this._v)) {
        this.v++
      }
    }
    this._nt = false
    this._ck = globalVersion
  }
  _read(): T {
    if (this._h && isServerRender) {
      return this._f()
    }
    this.r()
    track(this)
    if (this._st === 3) {
      throw this._e
    }
    return this._v as T
  }
  get value(): T {
    return this._read()
  }
}
;(ComputedImpl.prototype as { [SIGNAL]: true })[SIGNAL] = true

class EffectImpl implements Reactive, Runnable {
  declare v: number
  declare d: Map<Reactive, number>
  declare _f: () => void | (() => void) // the function to run
  declare _c: void | (() => void) // the cleanup returned by the last run
  declare _r: boolean // has run
  declare _x: boolean // disposed
  constructor(fn: () => void | (() => void)) {
    this.v = 0
    this.d = new Map()
    this._f = fn
    this._c = undefined
    this._r = false
    this._x = false
    this.e()
  }
  n(): void {
    pendingEffects.add(this)
  }
  e(): void {
    // a computed may be notified but not changed, so check the versions
    if (!this._x && (!this._r || isStale(this))) {
      this._r = true
      this._cleanup()
      untrack(this)
      this._c = runWith(this, this._f)
    }
  }
  _cleanup(): void {
    const c = this._c
    this._c = undefined
    if (c) {
      runWith(undefined, c)
    }
  }
  _dispose(): void {
    this._x = true
    pendingEffects.delete(this)
    untrack(this)
    this._cleanup()
  }
}

const createEffect = (fn: () => void | (() => void)): (() => void) => {
  const effect = new EffectImpl(fn)
  return () => effect._dispose()
}

/**
 * Apply the updates in `fn` at once. The effects run only once, synchronously at the end of the
 * outermost batch. Outside of a batch, the effects run in a microtask.
 *
 * @experimental
 * `batch` is an experimental feature.
 * The behavior in a component might be changed.
 */
export const batch = <T>(fn: () => T): T => {
  batchDepth++
  try {
    return fn()
  } finally {
    if (!--batchDepth) {
      flush()
    }
  }
}

// for the DOM renderer. `onChange` runs with the effects when a signal read in the scope changes
signalHook.s = (onChange) => {
  const created: unknown[][] = []
  const rendered: Reactive = { v: 0, s: new Set() }
  const observer: Reactive & Runnable = {
    v: 0,
    d: new Map(),
    n: () => pendingEffects.add(observer),
    e: () => isStale(observer) && onChange(),
    h: created,
    p: rendered,
  }
  const dispose = () => {
    // dispose the effects. a signal and a computed are objects
    created.forEach(([item]) => typeof item === 'function' && item())
    created.length = 0
  }
  return ((fn?: () => unknown) => {
    if (fn && observer.c !== undefined) {
      // the props may have changed, so the computeds in the component are evaluated again
      rendered.v++
      globalVersion++
      notify(rendered)
    }
    untrack(observer)
    // it is rendered or unmounted now, so the pending re-render is not needed
    pendingEffects.delete(observer)
    if (fn) {
      observer.i = 0
      try {
        const result = runWith(observer, fn)
        if (observer.i !== (observer.c ??= observer.i)) {
          throwOrderError()
        }
        return result
      } catch (e) {
        if (observer.c === undefined) {
          // the component may never be mounted, so do not leave the effects
          dispose()
        }
        throw e
      }
    }
    dispose()
  }) as SignalScope
}

// for the server renderer. `effect()` does nothing in a component on the server, like `useEffect()`
signalHook.r = (fn) => {
  const prev = isServerRender
  isServerRender = true
  try {
    return fn()
  } finally {
    isServerRender = prev
  }
}

/**
 * Create a signal. Reading `.value` in a component, `computed()` or `effect()` tracks it as a
 * dependency, and writing to `.value` re-renders or re-runs them.
 *
 * In a component, the signal is created in the first render and kept until the component is
 * unmounted. `signal()`, `computed()` and `effect()` have to be called in the same order in every
 * render, so do not call them in a condition or a loop. It throws if the order changes.
 *
 * A signal created outside a component is shared by all requests on the server. So the server
 * render reads it as it was created, and ignores a value written to it. Write to it only in the
 * browser. A signal created after `await` in an async component is treated in the same way, so
 * create it before `await`.
 *
 * @experimental
 * `signal` is an experimental feature.
 * The behavior in a component might be changed.
 *
 * @example
 * ```tsx
 * const Counter = () => {
 *   const count = signal(0)
 *   return <button onClick={() => count.value++}>{count}</button>
 * }
 * ```
 */
export const signal = <T>(initialValue: T): Signal<T> =>
  // outside a component, skip perComponent() and the closures for it
  currentObserver?.h
    ? perComponent(0, (getInitialValue) => new SignalImpl(getInitialValue()), initialValue)
    : new SignalImpl(initialValue)

/**
 * Create a read-only signal derived from other signals.
 * `fn` is evaluated lazily, and the result is cached until a dependency changes.
 *
 * In a component, the computed is created in the first render and kept until the component is
 * unmounted. It is evaluated again with `fn` of the latest render when the component is
 * re-rendered, so it follows the props.
 *
 * @experimental
 * `computed` is an experimental feature.
 * The behavior in a component might be changed.
 */
export const computed = <T>(fn: () => T): ReadonlySignal<T> =>
  // outside a component, skip perComponent() and the closures for it
  currentObserver?.h
    ? perComponent(
        1,
        (getFn) => {
          // the scope of a component has it
          const rendered = currentObserver!.p!
          return new ComputedImpl(() => {
            track(rendered)
            return getFn()()
          })
        },
        fn
      )
    : new ComputedImpl(fn)

/**
 * Run `fn` immediately, and re-run it whenever the signals read in it change.
 * If `fn` returns a function, it is called before the next run and on dispose.
 *
 * In a component, the effect is created in the first render and disposed when the component is
 * unmounted. It runs during the first render, so use a `ref` callback to access the DOM.
 * It re-runs only when a signal read in it changes, with `fn` of the latest render. To follow a
 * prop, read it through a `computed()`.
 * On the server, the effect in a component does not run. But the one after `await` in an async
 * component runs and is never disposed, so do not call `effect()` there.
 *
 * @experimental
 * `effect` is an experimental feature.
 * The behavior in a component might be changed.
 *
 * @returns A function to dispose the effect.
 */
export const effect = (fn: () => void | (() => void)): (() => void) =>
  isServerRender
    ? noop
    : // outside a component, skip perComponent() and the closures for it
      currentObserver?.h
      ? perComponent(2, (getFn) => createEffect(() => getFn()()), fn)
      : createEffect(fn)

/**
 * Run `fn` without tracking the signals read in it.
 *
 * @experimental
 * `untracked` is an experimental feature.
 * The behavior in a component might be changed.
 */
export const untracked = <T>(fn: () => T): T => runWith(undefined, fn)

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'

const clientPath = fileURLToPath(new URL('../client.js', import.meta.url))
const sameDeps = (old, next) => old !== undefined && next !== undefined
  && old.length === next.length && next.every((value, i) => Object.is(value, old[i]))

function* elements(tree) {
  if (Array.isArray(tree)) {
    for (const child of tree) yield* elements(child)
  } else if (tree?.props) {
    yield tree
    yield* elements(tree.props.children)
  }
}

// Node requires the object form to remove a capturing listener reliably.
const eventOptions = (options) => typeof options === 'boolean' ? { capture: options } : options
class BrowserEvents extends EventTarget {
  addEventListener(type, listener, options) { super.addEventListener(type, listener, eventOptions(options)) }
  removeEventListener(type, listener, options) { super.removeEventListener(type, listener, eventOptions(options)) }
}

class FakeNode extends BrowserEvents {
  getBoundingClientRect() { return { left: 700, right: 810, top: 12, bottom: 36 } }
  focus() { this.focused = true }
  contains(node) { return node === this || (node?.parent !== undefined && this.contains(node.parent)) }
}

/** Mount one registered slot instance. Await flush() after UI events, prop changes, or request settlement. */
export function createClientHarness({ sessionId = 'root', props = {}, services = {} } = {}) {
  let tree, component, slotOptions, cursor, effects
  let mounted = true, dirty = true, now = 1_700_000_000_000, timerId = 0
  const hooks = [], requests = [], disposers = [], timers = new Map(), styles = new Map()
  let refs = new Map()
  const nextHook = (init) => {
    const index = cursor++
    return hooks[index] ??= init()
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: {
      ...props, children: children.length === 0 ? props?.children : children.length === 1 ? children[0] : children,
    } }),
    useRef: (current) => nextHook(() => ({ current })),
    useMemo(factory, deps) {
      const slot = nextHook(() => ({}))
      if (!sameDeps(slot.deps, deps)) Object.assign(slot, { deps, value: factory() })
      return slot.value
    },
    useCallback: (callback, deps) => React.useMemo(() => callback, deps),
    useEffect(setup, deps) {
      const slot = nextHook(() => ({}))
      if (!sameDeps(slot.deps, deps)) effects.push({ slot, setup, deps })
    },
    useState(initial) {
      const slot = nextHook(() => ({ value: typeof initial === 'function' ? initial() : initial }))
      slot.set ??= (update) => {
        if (!mounted) return
        const value = typeof update === 'function' ? update(slot.value) : update
        if (!Object.is(value, slot.value)) { slot.value = value; dirty = true }
      }
      return [slot.value, slot.set]
    },
  }

  function schedule(callback, delay, repeat, args) {
    const interval = Math.max(repeat ? 1 : 0, Number(delay) || 0)
    timers.set(++timerId, { at: now + interval, interval: repeat ? interval : 0, run: () => callback(...args) })
    return timerId
  }
  function fetch(url, options = {}) {
    const signal = options.signal
    return new Promise((resolve, reject) => {
      const settle = (done, value) => {
        signal?.removeEventListener('abort', abort)
        done(value)
      }
      const abort = () => settle(reject, signal.reason ?? new DOMException('Aborted', 'AbortError'))
      requests.push({
        url: String(url), options, signal,
        resolve(body, status = 200) {
          const json = JSON.stringify(body)
          settle(resolve, { status, ok: status >= 200 && status < 300, json: async () => JSON.parse(json) })
        },
        reject: (error) => settle(reject, error),
      })
      if (signal?.aborted) abort()
      else signal?.addEventListener('abort', abort, { once: true })
    })
  }
  const document = Object.assign(new FakeNode(), {
    body: new FakeNode(), hidden: false, visibilityState: 'visible',
    getElementById: (id) => styles.get(id) ?? null,
    createElement: () => ({ remove() { styles.delete(this.id) } }),
    head: { appendChild: (node) => styles.set(node.id, node) },
  })
  const browser = {
    document, console, fetch, AbortController, AbortSignal, DOMException, Event, Node: FakeNode, URL, URLSearchParams,
    Date: class extends Date { constructor(...args) { super(...(args.length ? args : [now])) } static now() { return now } },
    setTimeout: (fn, delay, ...args) => schedule(fn, delay, false, args),
    setInterval: (fn, delay, ...args) => schedule(fn, delay, true, args),
    clearTimeout: (id) => timers.delete(id), clearInterval: (id) => timers.delete(id),
  }
  const slots = {
    inject: (_name, register) => register(),
    register: (options, fn) => { slotOptions = options; component = fn },
  }
  const locale = { register() {}, bind: () => () => undefined }
  const ctx = { slots, locale, get: (key) => ({ ...services, slots, locale })[key], effect: (setup) => disposers.push(setup()) }
  const modules = { react: React, 'react-dom': { createPortal: (node) => node } }
  const window = Object.assign(new BrowserEvents(), browser, {
    innerWidth: 1280, __ModuleLoader__: { load: ({ factory }) => factory((name) => modules[name]).apply(ctx) },
  })
  runInNewContext(readFileSync(clientPath, 'utf8'), { ...browser, window }, { filename: clientPath })
  if (typeof component !== 'function') throw new Error('ForkGraph slot was not registered')

  function attachRefs(value, previous, parent) {
    if (Array.isArray(value)) {
      for (const child of value) attachRefs(child, previous, parent)
      return
    }
    if (!value?.props) return
    const { ref, children } = value.props
    if (ref) {
      const node = previous.get(ref) ?? new FakeNode()
      node.parent = parent
      refs.set(ref, node)
      ref.current = parent = node
    }
    attachRefs(children, previous, parent)
  }
  function render() {
    for (let pass = 0; mounted && dirty; pass += 1) {
      if (pass === 100) throw new Error('ForkGraph did not settle after 100 renders')
      dirty = false
      cursor = 0
      effects = []
      tree = component({ ...slotOptions.inject(sessionId), ...props })
      const previous = refs
      refs = new Map()
      attachRefs(tree, previous)
      for (const ref of previous.keys()) if (!refs.has(ref)) ref.current = null
      for (const { slot } of effects) slot.cleanup?.()
      for (const { slot, setup, deps } of effects) Object.assign(slot, { deps, cleanup: setup() })
    }
  }
  async function flush() {
    do {
      render()
      await new Promise(setImmediate) // Drain promise chains without moving the virtual clock.
    } while (mounted && dirty)
  }
  async function advance(ms) {
    if (!Number.isFinite(ms) || ms < 0) throw new RangeError('Clock advance must be finite and nonnegative')
    const end = now + ms
    await flush()
    while (true) {
      const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0]
      if (next === undefined || next[1].at > end) break
      const [id, timer] = next
      now = timer.at
      if (timer.interval) timer.at += timer.interval
      else timers.delete(id)
      timer.run()
      await flush()
    }
    now = end
  }
  function detach() {
    mounted = false
    tree = null
    for (const ref of refs.keys()) ref.current = null
    refs.clear()
    for (const slot of hooks) if (typeof slot.cleanup === 'function') slot.cleanup()
    hooks.length = 0
  }

  const find = (predicate) => [...elements(tree)].find(predicate)
  render()
  return {
    get tree() { return tree }, get now() { return now }, requests, timers, window, document, find, flush, advance,
    update(nextProps) { props = { ...props, ...nextProps }; dirty = true },
    click(className, init) {
      const node = find(({ props }) => props.className?.split(/\s+/).includes(className))
      if (typeof node?.props.onClick !== 'function') throw new Error(`No click handler for ${className}`)
      return node.props.onClick({ preventDefault() {}, stopPropagation() {}, ...init })
    },
    remount(nextSessionId) {
      detach()
      sessionId = nextSessionId
      if (Object.hasOwn(props, 'sessionId')) props = { ...props, sessionId }
      mounted = true
      dirty = true
      render()
    },
    unmount() {
      if (!mounted) return
      detach()
      for (const dispose of disposers.reverse()) if (typeof dispose === 'function') dispose()
    },
  }
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const DEFAULT_MODEL = 'doubao-seedream-5-5-261028'
const CUSTOM = '__custom__'
const CUSTOM_ERROR_ID = 'dsh-ark-image-custom-error'
const NOTICE_ID = 'dsh-ark-image-model-notice'
const CONFLICT_TEXT_ID = 'dsh-ark-image-conflict-text'
const CSS_SELECTOR = 'style[data-plugin-css="dsh-ark-image/config.css"]'

function createDocument() {
  const styles = []
  const document = {
    querySelector(selector) {
      if (selector !== CSS_SELECTOR) return null
      return styles.find(tag => !tag.removed && tag.dataset.pluginCss === 'dsh-ark-image/config.css') ?? null
    },
    createElement(name) {
      const tag = {
        name,
        dataset: {},
        textContent: '',
        removed: false,
        remove() { tag.removed = true },
      }
      return tag
    },
    head: {
      appendChild(tag) { styles.push(tag) },
    },
  }
  return { document, styles }
}

async function loadClient() {
  const { document, styles } = createDocument()
  let module
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load(value) { module = value } } },
    document,
    console,
  }, { filename: 'client.js' })
  assert.ok(module, 'client.js 应通过 window.__ModuleLoader__.load 注册模块')
  return { module, document, styles }
}

function createClient(module, React) {
  return module.factory(name => {
    assert.equal(name, 'react')
    return React
  })
}

function activateClient(client, options = {}) {
  const effects = []
  let injectName
  let injector
  let locale
  let slot
  const ctx = {
    effect(fn) {
      const cleanup = fn()
      effects.push(typeof cleanup === 'function' ? cleanup : () => {})
      return cleanup
    },
    locale: {
      register(ns, data) {
        locale = { ns, data }
        return () => {}
      },
      bind() {
        return key => locale?.data.zh[key] ?? key
      },
    },
    slots: {
      inject(name, fn) {
        injectName = name
        injector = fn
        return () => {}
      },
      register(definition, component) {
        slot = { ...definition, component }
        return () => {}
      },
    },
  }
  client.apply(ctx)
  if (options.injectNow !== false && typeof injector === 'function') injector()
  return { client, effects, injectName, injector, locale, slot }
}

function activate(module, React, options = {}) {
  return activateClient(createClient(module, React), options)
}

/**
 * 一个最小但真实的 hooks 运行时：同一 hook 序号保存状态，支持依赖比较、
 * effect 和 effect 内 setState 触发的重渲染。只覆盖 client.js 用到的 API。
 */
function createReactRuntime() {
  const rt = {
    hooks: [],
    cursor: 0,
    pendingEffects: [],
    dirty: false,
    Component: null,
    props: {},
    tree: null,
    renders: 0,
  }

  function depsChanged(previous, next) {
    if (!Array.isArray(previous) || !Array.isArray(next)) return true
    return previous.length !== next.length || next.some((value, index) => !Object.is(value, previous[index]))
  }

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children }
    },
    useState(initial) {
      const index = rt.cursor++
      if (!(index in rt.hooks)) rt.hooks[index] = typeof initial === 'function' ? initial() : initial
      function setState(value) {
        const next = typeof value === 'function' ? value(rt.hooks[index]) : value
        if (!Object.is(next, rt.hooks[index])) {
          rt.hooks[index] = next
          rt.dirty = true
        }
      }
      return [rt.hooks[index], setState]
    },
    useRef(initial) {
      const index = rt.cursor++
      if (!(index in rt.hooks)) rt.hooks[index] = { current: initial }
      return rt.hooks[index]
    },
    useEffect(fn, deps) {
      const index = rt.cursor++
      const previous = rt.hooks[index]
      if (!previous || depsChanged(previous.deps, deps)) rt.pendingEffects.push({ index, fn, deps })
    },
  }

  function renderOnce() {
    rt.cursor = 0
    rt.pendingEffects = []
    rt.renders += 1
    rt.tree = rt.Component(rt.props)
    const effects = rt.pendingEffects
    rt.pendingEffects = []
    for (const effect of effects) {
      rt.hooks[effect.index] = { deps: effect.deps }
      effect.fn()
    }
  }

  function flush() {
    let guard = 0
    while (rt.dirty) {
      if (++guard > 100) throw new Error('测试运行时重渲染未收敛')
      rt.dirty = false
      renderOnce()
    }
  }

  return {
    React,
    mount(Component, props) {
      rt.Component = Component
      rt.props = props
      rt.hooks = []
      rt.cursor = 0
      rt.pendingEffects = []
      rt.dirty = true
      rt.renders = 0
      rt.tree = null
      flush()
      return {
        get tree() { return rt.tree },
        get renderCount() { return rt.renders },
        updateProps(patch) {
          rt.props = { ...rt.props, ...patch }
          rt.dirty = true
          flush()
        },
        flush,
      }
    },
  }
}

const BASE_STATE = {
  status: 'ready',
  value: { defaultModel: DEFAULT_MODEL },
  base: { defaultModel: DEFAULT_MODEL },
  user: {},
  revision: 1,
  writable: true,
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function cloneState(overrides = {}) {
  return {
    status: overrides.status ?? BASE_STATE.status,
    value: overrides.value === undefined ? clone(BASE_STATE.value) : clone(overrides.value),
    base: overrides.base === undefined ? clone(BASE_STATE.base) : clone(overrides.base),
    user: overrides.user === undefined ? clone(BASE_STATE.user) : clone(overrides.user),
    revision: overrides.revision ?? BASE_STATE.revision,
    writable: overrides.writable ?? BASE_STATE.writable,
  }
}

function createHost(stateOverrides = {}) {
  const host = {
    state: cloneState(stateOverrides),
    calls: [],
    mutateImpl: null,
    notify: null,
  }
  const form = {
    get state() { return host.state },
    mutate(ops, revision) { return host.mutate(ops, revision) },
  }
  host.form = form
  host.attach = renderer => {
    host.notify = () => renderer.updateProps({ form })
  }
  host.mutate = async (ops, revision) => {
    host.calls.push({ ops: clone(ops), revision })
    if (host.mutateImpl) return host.mutateImpl(ops, revision)
    return host.apply(ops, revision)
  }
  host.apply = (ops, revision) => {
    if (!host.state.writable) return false
    if (revision !== undefined && revision !== host.state.revision) return false
    const value = { ...host.state.value }
    const user = { ...host.state.user }
    for (const op of ops) {
      const key = op.path[0]
      if (op.op === 'set') {
        value[key] = op.value
        user[key] = op.value
      } else if (op.op === 'unset') {
        delete value[key]
        delete user[key]
      } else {
        throw new Error('未预期的设置操作：' + op.op)
      }
    }
    host.state = { ...host.state, value, user, revision: host.state.revision + 1 }
    host.notify?.()
    return true
  }
  host.externalSet = (value, user = value) => {
    host.state = {
      ...host.state,
      value: { ...host.state.value, ...value },
      user: { ...host.state.user, ...user },
      revision: host.state.revision + 1,
    }
    host.notify?.()
  }
  host.setStatus = status => {
    host.state = { ...host.state, status }
    host.notify?.()
  }
  return host
}

async function setupConfig(options = {}) {
  const loaded = await loadClient()
  const runtime = createReactRuntime()
  const harness = activate(loaded.module, runtime.React, { injectNow: true })
  assert.ok(harness.slot, '应注册 plugins.row.config 插槽')
  const host = createHost(options.state)
  const t = key => key
  const page = harness.slot.component({ view: 'page', form: host.form, t })
  assert.equal(typeof page.type, 'function')
  const renderer = runtime.mount(page.type, page.props)
  host.attach(renderer)
  return { ...loaded, runtime, harness, host, renderer, t }
}

function walk(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node === 'object' && node.type) {
    visit(node)
    for (const child of node.children ?? []) walk(child, visit)
  }
}

function findAll(tree, predicate) {
  const found = []
  walk(tree, node => { if (predicate(node)) found.push(node) })
  return found
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

function byType(tree, type) {
  return findAll(tree, node => node.type === type)[0]
}

function byId(tree, id) {
  return findAll(tree, node => node.props?.id === id)[0]
}

function buttonByText(tree, text) {
  return findAll(tree, node => node.type === 'button' && textOf(node).includes(text))[0]
}

function hasClass(tree, className) {
  return findAll(tree, node => typeof node.props?.className === 'string'
    && node.props.className.split(/\s+/).includes(className)).length > 0
}

function selectValue(renderer, value) {
  const select = byType(renderer.tree, 'select')
  assert.ok(select, '应渲染模型下拉框')
  select.props.onChange({ target: { value } })
  renderer.flush()
}

function typeCustom(renderer, value) {
  const input = byType(renderer.tree, 'input')
  assert.ok(input, '应渲染自定义模型输入框')
  input.props.onChange({ target: { value } })
  renderer.flush()
}

async function settle(renderer) {
  await new Promise(resolve => setImmediate(resolve))
  renderer.flush()
}

async function submit(renderer) {
  const form = byType(renderer.tree, 'form')
  assert.ok(form, '应渲染配置表单')
  await form.props.onSubmit({ preventDefault() {} })
  await settle(renderer)
}

async function click(renderer, button) {
  assert.ok(button, '应存在目标按钮')
  await button.props.onClick?.()
  await settle(renderer)
}

test('客户端注册插件行配置插槽并导出中英文摘要，样式随插件清理', async () => {
  const { module, styles, document } = await loadClient()
  const React = { createElement(type, props, ...children) { return { type, props, children } } }
  const harness = activate(module, React, { injectNow: true })

  assert.deepEqual(Array.from(harness.client.inject), ['slots', 'locale'])
  assert.equal(styles.length, 1)
  assert.equal(styles[0].dataset.plugin, 'dsh-ark-image')
  assert.match(styles[0].textContent, /\.dshArkImgConfig/)
  assert.match(styles[0].textContent, /\.dshArkImgNotice:empty\{[^}]*clip:rect\(0,0,0,0\)/)
  assert.doesNotMatch(styles[0].textContent, /\.dshArkImgNotice:empty\{display:none\}/)
  assert.equal(harness.locale.ns, 'dsh-ark-image')
  assert.ok(harness.locale.data.zh['config.title'])
  assert.ok(harness.locale.data.en['config.title'])
  assert.equal(harness.locale.data.zh['config.conflictDiscard'], '放弃草稿并载入最新')
  assert.equal(harness.locale.data.en['config.conflictDiscard'], 'Discard draft and load latest')
  assert.equal(harness.injectName, 'plugins.row.config')
  assert.equal(harness.slot.name, 'plugins.row.config')
  assert.equal(harness.slot.key, 'dsh-ark-image#ark-image')
  assert.equal(harness.slot.locale, 'dsh-ark-image')
  const injected = harness.slot.inject()
  assert.equal(typeof injected.t, 'function')
  const summary = harness.slot.component({ view: 'summary', t: injected.t })
  assert.equal(summary.type, 'span')
  assert.equal(summary.children[0], harness.locale.data.zh['config.summary'])
  assert.equal(harness.locale.data.en['config.summary'], 'Configure the default image model')

  harness.effects[0]()
  assert.equal(styles[0].removed, true)
  assert.equal(document.querySelector(CSS_SELECTOR), null)
})

test('样式注入按插件实例引用计数清理，重复释放不会误删其他实例的样式', async () => {
  const { module, styles, document } = await loadClient()
  const React = { createElement: () => ({}) }
  // 同一个模块实例（与浏览器一致：factory 只执行一次）被多个插件上下文挂载。
  const client = createClient(module, React)
  const first = activateClient(client, { injectNow: false })
  const second = activateClient(client, { injectNow: false })
  assert.equal(styles.length, 1)
  const style = styles[0]

  first.effects[0]()
  assert.equal(style.removed, false)
  assert.ok(document.querySelector(CSS_SELECTOR))
  // 同一个 parent 的幂等清理不应减少其他实例的引用计数。
  first.effects[0]()
  assert.equal(style.removed, false)
  assert.ok(document.querySelector(CSS_SELECTOR))

  second.effects[0]()
  assert.equal(style.removed, true)
  assert.equal(document.querySelector(CSS_SELECTOR), null)

  const third = activateClient(client, { injectNow: false })
  assert.equal(styles.length, 2)
  assert.notEqual(styles[1], style)
  assert.equal(styles[1].removed, false)
  third.effects[0]()
  assert.equal(styles[1].removed, true)
})

test('ConfigPage 展示默认模型；保存预置模型后立即反映，恢复默认能同步草稿且不误报冲突', async () => {
  const { renderer, host } = await setupConfig()
  assert.equal(textOf(byType(renderer.tree, 'h3')), 'config.title')
  assert.equal(byType(renderer.tree, 'select').props.value, DEFAULT_MODEL)
  assert.equal(byType(renderer.tree, 'input'), undefined)
  assert.equal(byType(renderer.tree, 'select').props.disabled, false)
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, true)
  await submit(renderer)
  assert.equal(host.calls.length, 0)

  selectValue(renderer, 'doubao-seedream-5-0-pro-260628')
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, false)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, true)
  await submit(renderer)

  assert.equal(host.calls.length, 1)
  assert.deepEqual(host.calls[0], {
    ops: [{ op: 'set', path: ['defaultModel'], value: 'doubao-seedream-5-0-pro-260628' }],
    revision: 1,
  })
  assert.equal(host.state.value.defaultModel, 'doubao-seedream-5-0-pro-260628')
  assert.equal(host.state.revision, 2)
  assert.equal(byType(renderer.tree, 'select').props.value, 'doubao-seedream-5-0-pro-260628')
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, false)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.saved')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)

  await click(renderer, buttonByText(renderer.tree, 'config.reset'))
  assert.equal(host.calls.length, 2)
  assert.equal(host.calls[1].ops[0].op, 'unset')
  assert.equal(host.calls[1].revision, 2)
  assert.equal(host.state.user.defaultModel, undefined)
  assert.equal(byType(renderer.tree, 'select').props.value, DEFAULT_MODEL)
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, true)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.resetDone')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)
})

test('自定义模型：必填错误就近提示，保存时去空白并同步，恢复默认后移除自定义输入', async () => {
  const { renderer, host } = await setupConfig()
  selectValue(renderer, CUSTOM)
  let input = byType(renderer.tree, 'input')
  assert.ok(input)
  assert.equal(input.props.value, '')
  assert.equal(input.props.readOnly, false)
  assert.equal(input.props['aria-required'], 'true')
  assert.equal(input.props['aria-invalid'], undefined)

  await submit(renderer)
  input = byType(renderer.tree, 'input')
  assert.equal(host.calls.length, 0)
  assert.equal(input.props['aria-invalid'], 'true')
  assert.match(input.props['aria-describedby'], new RegExp(CUSTOM_ERROR_ID))
  const inlineError = byId(renderer.tree, CUSTOM_ERROR_ID)
  assert.equal(inlineError.props.role, 'alert')
  assert.equal(textOf(inlineError), 'config.required')
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), '')

  typeCustom(renderer, '  ep-custom-1  ')
  input = byType(renderer.tree, 'input')
  assert.equal(input.props['aria-invalid'], undefined)
  assert.equal(byId(renderer.tree, CUSTOM_ERROR_ID), undefined)
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, false)
  await submit(renderer)

  assert.equal(host.calls.length, 1)
  assert.deepEqual(host.calls[0], {
    ops: [{ op: 'set', path: ['defaultModel'], value: 'ep-custom-1' }],
    revision: 1,
  })
  assert.equal(byType(renderer.tree, 'select').props.value, CUSTOM)
  assert.equal(byType(renderer.tree, 'input').props.value, 'ep-custom-1')
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, false)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.saved')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)

  await click(renderer, buttonByText(renderer.tree, 'config.reset'))
  assert.equal(host.calls.length, 2)
  assert.equal(host.calls[1].ops[0].op, 'unset')
  assert.equal(byType(renderer.tree, 'input'), undefined)
  assert.equal(byType(renderer.tree, 'select').props.value, DEFAULT_MODEL)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.resetDone')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)
})

test('外部修改遇到未保存草稿时保留草稿并显示冲突，可用草稿覆盖或放弃草稿并载入最新', async () => {
  const { renderer, host } = await setupConfig()
  selectValue(renderer, 'doubao-seedream-5-0-pro-260628')
  host.externalSet({ defaultModel: 'doubao-seedream-4-0-20260415' })

  assert.equal(host.state.value.defaultModel, 'doubao-seedream-4-0-20260415')
  assert.equal(byType(renderer.tree, 'select').props.value, 'doubao-seedream-5-0-pro-260628')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), true)
  const conflictBox = findAll(renderer.tree, node => typeof node.props?.className === 'string'
    && node.props.className.split(/\s+/).includes('dshArkImgConflict'))[0]
  assert.equal(conflictBox.props.role, 'group')
  assert.equal(conflictBox.props['aria-labelledby'], CONFLICT_TEXT_ID)
  const conflictText = byId(renderer.tree, CONFLICT_TEXT_ID)
  assert.equal(conflictText.props.role, 'alert')
  assert.equal(textOf(conflictText), 'config.conflict')
  assert.equal(findAll(renderer.tree, node => node.props?.role === 'alert'
    && findAll(node, child => child.type === 'button').length > 0).length, 0)
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.conflictOverwrite').props.disabled, false)
  assert.equal(buttonByText(renderer.tree, 'config.conflictDiscard').props.disabled, false)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), '')

  // 冲突时即使直接触发表单提交事件，也不能发出写请求。
  await submit(renderer)
  assert.equal(host.calls.length, 0)

  await click(renderer, buttonByText(renderer.tree, 'config.conflictOverwrite'))
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls[0].revision, 2)
  assert.deepEqual(host.calls[0].ops, [
    { op: 'set', path: ['defaultModel'], value: 'doubao-seedream-5-0-pro-260628' },
  ])
  assert.equal(host.state.value.defaultModel, 'doubao-seedream-5-0-pro-260628')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.saved')
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, false)

  // 再做一份草稿，外部再次变化后改为“放弃草稿并载入最新”：不写入，直接丢弃草稿。
  selectValue(renderer, CUSTOM)
  typeCustom(renderer, 'ep-draft')
  host.externalSet({ defaultModel: 'doubao-seedream-4-0-20260415' })
  assert.equal(byType(renderer.tree, 'input').props.value, 'ep-draft')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), true)
  await click(renderer, buttonByText(renderer.tree, 'config.conflictDiscard'))

  assert.equal(host.calls.length, 1)
  assert.equal(byType(renderer.tree, 'input'), undefined)
  assert.equal(byType(renderer.tree, 'select').props.value, 'doubao-seedream-4-0-20260415')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), '')
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, false)
})

test('就绪状态抖动不会产生假冲突；冲突后把草稿改回最新配置会自动解除冲突', async () => {
  const { renderer, host } = await setupConfig()
  selectValue(renderer, 'doubao-seedream-5-0-pro-260628')

  host.setStatus('loading')
  assert.equal(textOf(renderer.tree), 'config.loading')
  host.setStatus('unavailable')
  assert.equal(textOf(renderer.tree), 'config.unavailable')
  host.setStatus('ready')
  assert.equal(byType(renderer.tree, 'select').props.value, 'doubao-seedream-5-0-pro-260628')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, false)

  host.externalSet({ defaultModel: 'doubao-seedream-4-0-20260415' })
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), true)
  selectValue(renderer, 'doubao-seedream-4-0-20260415')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, false)
})

test('恢复默认以 base 配置为准，外层默认模型不是 5.5 时不会误报冲突', async () => {
  const { renderer, host } = await setupConfig({
    state: {
      value: { defaultModel: 'ep-custom' },
      base: { defaultModel: 'doubao-seedream-5-0-pro-260628' },
      user: { defaultModel: 'ep-custom' },
      revision: 3,
    },
  })
  assert.equal(byType(renderer.tree, 'select').props.value, CUSTOM)
  assert.equal(byType(renderer.tree, 'input').props.value, 'ep-custom')
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, false)

  await click(renderer, buttonByText(renderer.tree, 'config.reset'))
  assert.equal(host.state.user.defaultModel, undefined)
  assert.equal(host.state.value.defaultModel, undefined)
  assert.equal(byType(renderer.tree, 'select').props.value, 'doubao-seedream-5-0-pro-260628')
  assert.equal(byType(renderer.tree, 'input'), undefined)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.resetDone')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, true)
})

test('ConfigPage 正确处理只读、加载中、不可用与缺少表单的状态', async () => {
  const readonly = await setupConfig({
    state: {
      value: { defaultModel: 'ep-saved' },
      user: { defaultModel: 'ep-saved' },
      revision: 3,
      writable: false,
    },
  })
  assert.equal(byType(readonly.renderer.tree, 'select').props.disabled, true)
  const readonlyInput = byType(readonly.renderer.tree, 'input')
  assert.ok(readonlyInput)
  assert.equal(readonlyInput.props.readOnly, true)
  assert.equal(readonlyInput.props.disabled, false)
  assert.equal(buttonByText(readonly.renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(readonly.renderer.tree, 'config.reset').props.disabled, true)
  assert.ok(findAll(readonly.renderer.tree, node => node.type === 'p' && node.props.role === 'status')
    .some(node => textOf(node) === 'config.readonly'))

  const loading = await setupConfig({ state: { status: 'loading' } })
  assert.equal(textOf(loading.renderer.tree), 'config.loading')
  assert.equal(loading.renderer.tree.props.role, 'status')

  const unavailable = await setupConfig({ state: { status: 'unavailable' } })
  assert.equal(textOf(unavailable.renderer.tree), 'config.unavailable')
  assert.equal(unavailable.renderer.tree.props.role, 'status')

  // 插件行尚未把 form 传给配置页时，不能停留在永久 loading。
  const loaded = await loadClient()
  const runtime = createReactRuntime()
  const harness = activate(loaded.module, runtime.React, { injectNow: true })
  const page = harness.slot.component({ view: 'page', t: key => key })
  const missing = runtime.mount(page.type, page.props)
  assert.equal(textOf(missing.tree), 'config.unavailable')
  assert.equal(missing.tree.props.role, 'status')
})

test('提交进行中会禁用控件并忽略重复提交，完成后展示成功状态', async () => {
  const { renderer, host } = await setupConfig()
  selectValue(renderer, 'doubao-seedream-5-0-pro-260628')

  let release
  host.mutateImpl = (ops, revision) => new Promise(resolve => {
    release = () => resolve(host.apply(ops, revision))
  })
  const form = byType(renderer.tree, 'form')
  form.props.onSubmit({ preventDefault() {} })
  await settle(renderer)
  assert.equal(host.calls.length, 1)
  assert.equal(byType(renderer.tree, 'select').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.saving').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, true)

  // busy 期间重复触发提交应被守卫忽略。
  byType(renderer.tree, 'form').props.onSubmit({ preventDefault() {} })
  await settle(renderer)
  assert.equal(host.calls.length, 1)

  release()
  await settle(renderer)
  host.mutateImpl = null
  assert.equal(host.state.value.defaultModel, 'doubao-seedream-5-0-pro-260628')
  assert.equal(byType(renderer.tree, 'select').props.disabled, false)
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, true)
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, false)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.saved')
})

test('保存被拒绝或抛错时保留草稿并恢复控件；恢复默认失败后重试仍能成功且不误报冲突', async () => {
  const { renderer, host } = await setupConfig()
  selectValue(renderer, 'doubao-seedream-5-0-pro-260628')

  host.mutateImpl = async () => false
  await submit(renderer)
  assert.equal(host.calls.length, 1)
  assert.equal(host.state.value.defaultModel, DEFAULT_MODEL)
  assert.equal(byType(renderer.tree, 'select').props.value, 'doubao-seedream-5-0-pro-260628')
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.rejected')
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, false)

  host.mutateImpl = async () => { throw new Error('network down') }
  const warnings = []
  const originalWarn = console.warn
  console.warn = (...args) => { warnings.push(args) }
  try {
    await submit(renderer)
  } finally {
    console.warn = originalWarn
  }
  assert.equal(warnings.length, 1)
  assert.equal(warnings[0][0], '[dsh-ark-image] config mutation failed')
  assert.equal(warnings[0][1].message, 'network down')
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.failed')
  assert.equal(buttonByText(renderer.tree, 'config.save').props.disabled, false)

  host.mutateImpl = null
  await submit(renderer)
  assert.equal(host.state.value.defaultModel, 'doubao-seedream-5-0-pro-260628')
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.saved')

  // 恢复默认失败一次后，内部的放行标记必须清理，重试恢复默认应成功且不出现冲突。
  host.mutateImpl = async () => false
  await click(renderer, buttonByText(renderer.tree, 'config.reset'))
  assert.equal(host.state.value.defaultModel, 'doubao-seedream-5-0-pro-260628')
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.rejected')
  assert.equal(buttonByText(renderer.tree, 'config.reset').props.disabled, false)
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)

  host.mutateImpl = null
  await click(renderer, buttonByText(renderer.tree, 'config.reset'))
  assert.equal(host.state.user.defaultModel, undefined)
  assert.equal(byType(renderer.tree, 'select').props.value, DEFAULT_MODEL)
  assert.equal(textOf(byId(renderer.tree, NOTICE_ID)), 'config.resetDone')
  assert.equal(hasClass(renderer.tree, 'dshArkImgConflict'), false)
})

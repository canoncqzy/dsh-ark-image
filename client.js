/**
 * dsh-ark-image 的客户端设置卡片。
 * 在「插件」页的插件行配置中修改默认生图模型；配置读写由宿主的 ConfigPageForm 负责。
 */
window.__ModuleLoader__.load({
  id: 'dsh-ark-image',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useRef, useState } = React

    const NS = 'dsh-ark-image'
    const CSS_ID = 'dsh-ark-image/config.css'
    const DEFAULT_MODEL = 'doubao-seedream-5-5-261028'
    const CUSTOM = '__custom__'
    const SELECT_ID = 'dsh-ark-image-default-model'
    const CUSTOM_INPUT_ID = 'dsh-ark-image-custom-model'
    const CUSTOM_ERROR_ID = 'dsh-ark-image-custom-error'
    const HINT_ID = 'dsh-ark-image-model-hint'
    const NOTICE_ID = 'dsh-ark-image-model-notice'
    const PRESETS = [
      { id: DEFAULT_MODEL, labelKey: 'config.preset55' },
      { id: 'doubao-seedream-5-0-pro-260628', labelKey: 'config.preset50pro' },
      { id: 'doubao-seedream-5-0-flash-260915', labelKey: 'config.preset50flash' },
      { id: 'doubao-seedream-4-0-20260415', labelKey: 'config.preset40' },
    ]
    const PRESET_IDS = new Set(PRESETS.map(item => item.id))

    const css = [
      '.dshArkImgConfig{display:flex;flex-direction:column;gap:12px;box-sizing:border-box;min-width:0;max-width:720px;width:100%;color:var(--dsw-alias-label-primary)}',
      '.dshArkImgTitle{margin:0;font-size:14px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dshArkImgSummary{color:var(--dsw-alias-label-secondary)}',
      '.dshArkImgDesc,.dshArkImgHint,.dshArkImgMessage,.dshArkImgNotice{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.dshArkImgField{display:flex;flex-direction:column;gap:6px;min-width:0}',
      '.dshArkImgLabel{font-size:13px;line-height:18px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dshArkImgInput{box-sizing:border-box;width:100%;min-width:0;height:36px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;outline:none}',
      '.dshArkImgInput::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dshArkImgInput:hover:not(:disabled){border-color:var(--dsw-alias-border-l4)}',
      '.dshArkImgInput:focus-visible{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 24%,transparent)}',
      '.dshArkImgInput:disabled{opacity:.55;cursor:not-allowed}',
      '.dshArkImgInput:read-only{color:var(--dsw-alias-label-secondary);cursor:text}',
      '.dshArkImgSelect{cursor:pointer;padding-right:28px}',
      '.dshArkImgActions{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:2px}',
      '.dshArkImgBtn{box-sizing:border-box;height:32px;padding:0 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:18px;font-weight:500;cursor:pointer;outline:none}',
      '.dshArkImgBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshArkImgBtn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.dshArkImgBtn:disabled{opacity:.45;cursor:not-allowed}',
      '.dshArkImgBtnPrimary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-foreground)}',
      '.dshArkImgBtnPrimary:hover:not(:disabled){background:var(--dsw-alias-brand-primary);opacity:.9}',
      '.dshArkImgNoticeSuccess{color:var(--dsw-alias-state-success-primary)}',
      '.dshArkImgNoticeError{color:var(--dsw-alias-state-error-primary)}',
      '.dshArkImgNotice:empty{display:none}',
    ].join('')

    const zh = {
      'config.summary': '配置默认生图模型',
      'config.title': '默认生图模型',
      'config.description': '设置调用 generate_image 且未指定 model 时使用的模型。',
      'config.fieldLabel': '模型',
      'config.preset55': 'Seedream-5.5（默认）',
      'config.preset50pro': 'Seedream-5.0 Pro',
      'config.preset50flash': 'Seedream-5.0 Flash',
      'config.preset40': 'Seedream-4.0',
      'config.customOption': '自定义模型 / Endpoint ID…',
      'config.customLabel': '模型 ID 或 Endpoint ID',
      'config.customPlaceholder': '输入模型 ID 或 Endpoint ID',
      'config.flowHint': '保存后立即生效，无需重启插件；在对话中显式传入的 model 仍然优先。',
      'config.credentialHint': '这里只保存默认模型，不保存 API Key；生图时继续使用 DSH 凭据 ARK_API_KEY。',
      'config.readonly': '当前配置为只读，暂时无法修改。',
      'config.loading': '正在读取生图插件配置…',
      'config.unavailable': '生图插件配置暂不可用。请确认插件已启用，然后刷新页面。',
      'config.save': '保存',
      'config.saving': '保存中…',
      'config.reset': '恢复默认',
      'config.resetting': '恢复中…',
      'config.required': '请输入模型 ID 或 Endpoint ID。',
      'config.saved': '已保存。后续未指定 model 的调用将使用这个默认模型。',
      'config.resetDone': '已恢复为默认模型。',
      'config.rejected': '操作未生效：配置可能已被其他窗口修改，请确认当前值后重试。',
      'config.failed': '操作失败，请检查连接或稍后重试。',
      'config.conflict': '配置已在别处更新。当前未保存的草稿仍然保留，请确认后重试。',
    }

    const en = {
      'config.summary': 'Configure the default image model',
      'config.title': 'Default image model',
      'config.description': 'Used when generate_image is called without an explicit model.',
      'config.fieldLabel': 'Model',
      'config.preset55': 'Seedream-5.5 (default)',
      'config.preset50pro': 'Seedream-5.0 Pro',
      'config.preset50flash': 'Seedream-5.0 Flash',
      'config.preset40': 'Seedream-4.0',
      'config.customOption': 'Custom model / Endpoint ID…',
      'config.customLabel': 'Model ID or Endpoint ID',
      'config.customPlaceholder': 'Enter a model ID or Endpoint ID',
      'config.flowHint': 'Takes effect immediately without restarting the plugin. A model passed explicitly in chat still takes precedence.',
      'config.credentialHint': 'Only the default model is stored here, not the API key. Generation keeps using the DSH credential ARK_API_KEY.',
      'config.readonly': 'This configuration is read-only and cannot be changed right now.',
      'config.loading': 'Loading image plugin configuration…',
      'config.unavailable': 'Image plugin configuration is unavailable. Make sure the plugin is enabled, then refresh the page.',
      'config.save': 'Save',
      'config.saving': 'Saving…',
      'config.reset': 'Reset to default',
      'config.resetting': 'Resetting…',
      'config.required': 'Enter a model ID or Endpoint ID.',
      'config.saved': 'Saved. Calls without an explicit model will use this default.',
      'config.resetDone': 'Restored the default model.',
      'config.rejected': 'The change was not applied. The configuration may have changed in another window; check the current value and retry.',
      'config.failed': 'The operation failed. Check your connection and try again.',
      'config.conflict': 'The configuration changed elsewhere. Your unsaved draft was kept; review it and try again.',
    }

    function ensureCss() {
      if (typeof document === 'undefined') return () => {}
      if (document.querySelector('style[data-plugin-css="' + CSS_ID + '"]') !== null) return () => {}
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-ark-image'
      tag.dataset.pluginCss = CSS_ID
      tag.textContent = css
      document.head.appendChild(tag)
      return () => {
        tag.remove()
      }
    }

    function hasOwn(value, key) {
      return value !== null && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key)
    }

    function savedModel(state) {
      const raw = state && state.value && typeof state.value.defaultModel === 'string'
        ? state.value.defaultModel.trim()
        : ''
      return raw || DEFAULT_MODEL
    }

    function ConfigPage(props) {
      const t = typeof props.t === 'function' ? props.t : key => key
      const form = props.form
      const state = form && form.state
      const ready = Boolean(state && state.status === 'ready')
      const writable = ready && state.writable === true
      const saved = savedModel(state)
      const savedIsPreset = PRESET_IDS.has(saved)
      const [selected, setSelected] = useState(savedIsPreset ? saved : CUSTOM)
      const [customValue, setCustomValue] = useState(savedIsPreset ? '' : saved)
      const [busy, setBusy] = useState(null)
      const [notice, setNotice] = useState(null)
      const hydratedRef = useRef(false)
      // 仅用于“恢复默认”：这是本表单发起的改动，成功后的新配置应同步覆盖草稿。
      const acceptSavedRef = useRef(false)
      const revision = state ? state.revision : undefined
      const status = state ? state.status : undefined
      const draft = selected === CUSTOM ? customValue.trim() : selected
      const dirty = draft !== saved
      const overridden = hasOwn(state && state.user, 'defaultModel')
      const requiredError = Boolean(notice && notice.key === 'config.required')

      // 宿主保存成功或外部改动配置后，用新的已保存值同步表单；普通输入不会触发这个 effect。
      useEffect(() => {
        if (status !== 'ready') return
        if (hydratedRef.current && dirty && !acceptSavedRef.current) {
          setNotice({ kind: 'error', key: 'config.conflict' })
          return
        }
        hydratedRef.current = true
        acceptSavedRef.current = false
        if (PRESET_IDS.has(saved)) {
          setSelected(saved)
          setCustomValue('')
        } else {
          setSelected(CUSTOM)
          setCustomValue(saved)
        }
        setNotice(previous => (previous && previous.key === 'config.conflict' ? null : previous))
      }, [saved, revision, status])

      const canSave = writable && busy === null && dirty

      async function persist(ops, successKey, mode) {
        if (!form || !writable || busy !== null) return
        setBusy(mode)
        setNotice(null)
        let ok = false
        if (mode === 'reset') acceptSavedRef.current = true
        try {
          ok = await form.mutate(ops, revision)
        } catch (_error) {
          acceptSavedRef.current = false
          setBusy(null)
          setNotice({ kind: 'error', key: 'config.failed' })
          return
        }
        if (!ok) acceptSavedRef.current = false
        setBusy(null)
        setNotice(ok
          ? { kind: 'success', key: successKey }
          : { kind: 'error', key: 'config.rejected' })
      }

      async function onSubmit(event) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault()
        if (!writable || busy !== null) return
        if (!draft) {
          setNotice({ kind: 'error', key: 'config.required' })
          return
        }
        await persist([{ op: 'set', path: ['defaultModel'], value: draft }], 'config.saved', 'save')
      }

      async function onReset() {
        if (!writable || busy !== null || !overridden) return
        await persist([{ op: 'unset', path: ['defaultModel'] }], 'config.resetDone', 'reset')
      }

      if (!form || !state) {
        return h('p', { className: 'dshArkImgConfig dshArkImgMessage', role: 'status' }, t('config.unavailable'))
      }
      if (status === 'loading') {
        return h('p', { className: 'dshArkImgConfig dshArkImgMessage', role: 'status' }, t('config.loading'))
      }
      if (status !== 'ready') {
        return h('p', { className: 'dshArkImgConfig dshArkImgMessage', role: 'status' }, t('config.unavailable'))
      }

      const options = PRESETS.map(item => h('option', { key: item.id, value: item.id }, t(item.labelKey)))
      options.push(h('option', { key: CUSTOM, value: CUSTOM }, t('config.customOption')))

      return h('form', {
        className: 'dshArkImgConfig',
        onSubmit,
        noValidate: true,
      },
        h('h3', { className: 'dshArkImgTitle' }, t('config.title')),
        h('p', { className: 'dshArkImgDesc' }, t('config.description')),
        h('div', { className: 'dshArkImgField' },
          h('label', { className: 'dshArkImgLabel', htmlFor: SELECT_ID }, t('config.fieldLabel')),
          h('select', {
            id: SELECT_ID,
            className: 'dshArkImgInput dshArkImgSelect',
            value: selected,
            disabled: busy !== null || !writable,
            'aria-describedby': HINT_ID,
            onChange(event) {
              setSelected(event.target.value)
              setNotice(null)
            },
          }, options),
        ),
        selected === CUSTOM
          ? h('div', { className: 'dshArkImgField' },
              h('label', { className: 'dshArkImgLabel', htmlFor: CUSTOM_INPUT_ID }, t('config.customLabel')),
              h('input', {
                id: CUSTOM_INPUT_ID,
                className: 'dshArkImgInput',
                type: 'text',
                value: customValue,
                placeholder: t('config.customPlaceholder'),
                disabled: busy !== null,
                readOnly: !writable,
                spellCheck: false,
                autoComplete: 'off',
                'aria-required': 'true',
                'aria-invalid': requiredError ? 'true' : undefined,
                'aria-describedby': HINT_ID + (requiredError ? ' ' + CUSTOM_ERROR_ID : ''),
                onChange(event) {
                  setCustomValue(event.target.value)
                  setNotice(null)
                },
              }),
              requiredError
                ? h('p', {
                    id: CUSTOM_ERROR_ID,
                    className: 'dshArkImgHint dshArkImgNoticeError',
                    role: 'alert',
                  }, t('config.required'))
                : null,
            )
          : null,
        h('p', { className: 'dshArkImgHint', id: HINT_ID }, t('config.flowHint')),
        h('p', { className: 'dshArkImgHint' }, t('config.credentialHint')),
        writable ? null : h('p', { className: 'dshArkImgHint', role: 'status' }, t('config.readonly')),
        h('div', { className: 'dshArkImgActions' },
          h('button', {
            type: 'submit',
            className: 'dshArkImgBtn dshArkImgBtnPrimary',
            disabled: !canSave,
          }, busy === 'save' ? t('config.saving') : t('config.save')),
          h('button', {
            type: 'button',
            className: 'dshArkImgBtn',
            disabled: !writable || busy !== null || !overridden,
            onClick: onReset,
          }, busy === 'reset' ? t('config.resetting') : t('config.reset')),
        ),
        h('p', {
          id: NOTICE_ID,
          className: 'dshArkImgNotice ' + (notice && notice.kind === 'error' ? 'dshArkImgNoticeError' : 'dshArkImgNoticeSuccess'),
          role: notice && notice.kind === 'error' ? 'alert' : 'status',
          'aria-live': notice && notice.kind === 'error' ? 'assertive' : 'polite',
          'aria-atomic': 'true',
        }, notice && !requiredError ? t(notice.key) : ''),
      )
    }

    function ConfigCard(props) {
      if (props && props.view === 'summary') {
        const t = typeof props.t === 'function' ? props.t : key => key
        return h('span', { className: 'dshArkImgSummary' }, t('config.summary'))
      }
      return h(ConfigPage, props)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const removeCss = ensureCss()
          const removeLocale = ctx.locale.register(NS, { zh, en })
          return () => {
            removeCss()
            if (typeof removeLocale === 'function') removeLocale()
          }
        }, 'ark-image: config resources')
        const t = ctx.locale.bind(NS)
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: 'dsh-ark-image#ark-image',
          locale: NS,
          inject: () => ({ t }),
        }, ConfigCard))
      },
    }
  },
})

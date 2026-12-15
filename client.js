window.__ModuleLoader__.load({
  id: 'deepseek-omarchy-computer-use',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'omarchyComputerUse'
    const en = {
      active: 'Desktop control active',
      stopped: 'Desktop control stopped',
      stop: 'Stop',
      stopAll: 'Stop all desktop control',
      stopping: 'Stopping…',
      failed: 'Could not stop desktop control',
    }

    function parseStatus(text) {
      return {
        stopped: /Computer use is stopped/.test(text),
        controlling: /Activity: controlling/.test(text),
      }
    }

    function readStatusText(result) {
      if (!result || result.ok !== true || !result.value || !result.value.result) return ''
      return typeof result.value.result.text === 'string' ? result.value.result.text : ''
    }

    function Indicator({ t, runCommand }) {
      const [state, setState] = React.useState({ visible: false, stopped: false, busy: false, error: null })
      const commandRef = React.useRef(runCommand)
      commandRef.current = runCommand

      React.useEffect(() => {
        let alive = true
        let timer
        const run = commandRef.current
        const refresh = async () => {
          try {
            const text = readStatusText(await run('/cu status'))
            if (!alive || text === '') return
            const parsed = parseStatus(text)
            setState((current) => ({
              ...current,
              visible: parsed.stopped || parsed.controlling,
              stopped: parsed.stopped,
              error: null,
            }))
          } catch {
            // The session may be closing or disconnected; keep the last state.
          }
        }
        refresh()
        timer = setInterval(refresh, 2000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [])

      if (!state.visible) return null

      const onStop = async () => {
        setState((current) => ({ ...current, busy: true, error: null }))
        try {
          const result = await commandRef.current('/cu stop all')
          if (!result || result.ok !== true) throw new Error(en.failed)
          setState((current) => ({ ...current, busy: false, stopped: true, visible: true }))
        } catch (error) {
          setState((current) => ({
            ...current,
            busy: false,
            error: error instanceof Error ? error.message : String(error),
          }))
        }
      }

      return h('div', {
        role: 'status',
        'aria-live': 'polite',
        'data-omarchy-computer-use-indicator': state.stopped ? 'stopped' : 'active',
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          gap: '8px',
          fontSize: '12px',
          lineHeight: '20px',
          color: 'var(--dsw-alias-label-secondary)',
        },
      },
        h('span', {
          'aria-hidden': true,
          style: {
            width: '8px',
            height: '8px',
            borderRadius: '999px',
            flex: 'none',
            background: state.stopped
              ? 'var(--dsw-alias-label-tertiary)'
              : 'var(--dsw-alias-state-error-primary)',
          },
        }),
        h('span', null, state.stopped ? t('stopped') : t('active')),
        state.error === null ? null : h('span', {
          role: 'alert',
          style: { color: 'var(--dsw-alias-state-error-primary)' },
        }, t('failed')),
        h('button', {
          type: 'button',
          disabled: state.busy || state.stopped,
          'aria-label': t('stopAll'),
          title: t('stopAll'),
          onClick: onStop,
          style: {
            cursor: state.busy || state.stopped ? 'default' : 'pointer',
            font: 'inherit',
            fontSize: '12px',
            lineHeight: '18px',
            padding: '2px 8px',
            borderRadius: 'var(--dsw-radius-sm)',
            border: '0.5px solid var(--dsw-alias-border-l3)',
            background: 'var(--dsw-alias-button-floating-fill)',
            color: 'var(--dsw-alias-label-primary)',
            opacity: state.busy || state.stopped ? 0.6 : 1,
          },
        }, state.busy ? t('stopping') : t('stop')),
      )
    }

    return {
      inject: ['slots', 'locale', 'remote.commands'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { en }), 'omarchy-computer-use: locale')
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'omarchy-computer-use-indicator',
          order: 20,
          locale: NS,
          inject: (sessionId) => ({
            runCommand: (line) => ctx.remote.commands.execute(sessionId, line, []),
          }),
        }, Indicator))
      },
    }
  },
})

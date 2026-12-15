import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'omarchy-cu-commands-'))

const { apply } = await import('../index.js')

function harness() {
  const tools = new Map()
  let command
  const ctx = {
    get: (name) => (name === 'commands'
      ? {
          register(definition) {
            command = definition
            return () => {}
          },
        }
      : undefined),
    effect: (fn) => {
      const disposer = fn()
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
    tools: {
      register: (tool) => {
        tools.set(tool.name, tool)
        return () => {}
      },
    },
    systemPrompt: { getSectionOrder: () => 950, section: () => () => {} },
    on: () => {},
    logger: { debug() {}, warn() {} },
  }
  apply(ctx, { consentMode: 'allow' })
  return { tools, command, agent: { id: 'command-session' } }
}

test('/cu stop blocks computer use until /cu resume', async () => {
  const { tools, command, agent } = harness()
  assert.equal(command.name, 'cu')
  const execution = { agent, callId: 'call-1', signal: new AbortController().signal }

  const stopped = await command.handler({ agent, rawInput: 'stop', signal: new AbortController().signal })
  assert.equal(stopped.kind, 'success')
  await assert.rejects(
    tools.get('omarchy_clipboard').execute({ action: 'read' }, execution),
    /stopped/,
  )

  const resumed = await command.handler({ agent, rawInput: 'resume', signal: new AbortController().signal })
  assert.match(resumed.text, /active/)
})

test('/cu status, revoke and audit report session state', async () => {
  const { command, agent } = harness()
  const status = await command.handler({ agent, rawInput: 'status', signal: new AbortController().signal })
  assert.match(status.text, /Consent mode: allow/)
  assert.match(status.text, /Allowed: all applications/)
  assert.match(status.text, /Activity: idle/)

  const revokeMissing = await command.handler({ agent, rawInput: 'revoke firefox', signal: new AbortController().signal })
  assert.match(revokeMissing.text, /No grant/)

  const revokeAll = await command.handler({ agent, rawInput: 'revoke all', signal: new AbortController().signal })
  assert.match(revokeAll.text, /No grants were recorded/)

  const audit = await command.handler({ agent, rawInput: 'audit 5', signal: new AbortController().signal })
  assert.match(audit.text, /Audit file/)

  const help = await command.handler({ agent, rawInput: 'nonsense', signal: new AbortController().signal })
  assert.match(help.text, /Usage: \/cu status/)
})

test('/cu stop all stops existing and newly created sessions', async () => {
  const { tools, command, agent } = harness()
  const stopped = await command.handler({ agent, rawInput: 'stop all', signal: new AbortController().signal })
  assert.match(stopped.text, /every session/)
  const other = { agent: { id: 'other-session' }, callId: 'call-2', signal: new AbortController().signal }
  await assert.rejects(
    tools.get('omarchy_clipboard').execute({ action: 'read' }, other),
    /stopped/,
  )
  const resumed = await command.handler({ agent, rawInput: 'resume all', signal: new AbortController().signal })
  assert.match(resumed.text, /every live session/)
})

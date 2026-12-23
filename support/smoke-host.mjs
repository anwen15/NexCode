// Isolated UI fixtures only. This module is not included in the portable app.
import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { serve } from '../dist/backend/src/ipc.js'
import { RuntimeHost } from '../dist/backend/src/host.js'

assert.ok(process.send && dirname(homedir()) === tmpdir() && basename(homedir()).startsWith('nexcode-electron-'))

class FixtureHost extends RuntimeHost {
  state(...args) {
    const state = super.state(...args)
    state.live = true
    state.poolVersion = 'fixture'
    state.managedAccounts = state.accounts.map(account => ({
      account, accountId: account, agent: 'codex', bindingVersion: 1, poolWeight: 1,
      state: 'enabled', health: 'signed-in', occupancy: 'idle', identityVerified: true,
      quota: { checkedAt: Date.now(), buckets: [] }
    }))
    return state
  }

  submit(project, command, shared) {
    // The offline adapter owns fixed synthetic accounts. Keep all work in the temporary sample repo.
    return super.submit(project, { ...command, bindings: undefined,
      demoInteractive: command.kind === 'run' && command.requestId !== 'smoke-history' }, shared)
  }
}

const host = new FixtureHost({ dir: join(homedir(), '.nexcode', 'demo') })
serve(true, host).once('listening', () => {
  process.send('ready')
  process.disconnect()
})

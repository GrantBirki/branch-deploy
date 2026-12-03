import assert from 'node:assert/strict'
import {beforeEach, mock, test} from 'node:test'
import {installModuleMock} from '../node-test-helpers.ts'
import {createContext} from '../test-helpers.ts'
import {unsafeInvalidValue} from '../unsafe-fixtures.ts'

type ActionsCore = typeof import('../../src/actions-core.ts')

const warningMock = mock.fn<ActionsCore['warning']>()
const saveStateMock = mock.fn<ActionsCore['saveState']>()

installModuleMock(mock, new URL('../../src/actions-core.ts', import.meta.url), {
  warning: warningMock,
  saveState: saveStateMock
})

const {contextCheck} = await import('../../src/functions/context-check.ts')

const payload = {
  action: 'created',
  issue: {number: 1, pull_request: {}},
  sender: {id: 42},
  comment: {user: {id: 42, login: 'octocat'}}
}

beforeEach(() => {
  warningMock.mock.resetCalls()
  saveStateMock.mock.resetCalls()
})

test('accepts a new PR comment from the requesting user', () => {
  assert.strictEqual(contextCheck(createContext({payload})), true)
  assert.strictEqual(saveStateMock.mock.callCount(), 0)
})

for (const [name, change] of [
  ['an edit', {action: 'edited'}],
  ['a deletion', {action: 'deleted'}],
  ['a missing action', {action: ''}],
  ['a different sender', {sender: {id: 17}}],
  ['a missing sender', {sender: null}],
  ['a missing comment', {comment: null}],
  ['missing user IDs', {sender: {}, comment: {user: {login: 'octocat'}}}],
  ['a missing author', {comment: {}}],
  ['a different actor', {comment: {user: {id: 42, login: 'someone-else'}}}],
  ...[0, -1, 1.5, '42', Number.MAX_SAFE_INTEGER + 1].map(
    id =>
      [
        `invalid user ID ${String(id)}`,
        {sender: {id}, comment: {user: {id, login: 'octocat'}}}
      ] as const
  )
] as const) {
  test(`ignores ${name} and skips post processing`, () => {
    assert.strictEqual(
      contextCheck(createContext({payload: {...payload, ...change}})),
      false
    )
    assert.deepStrictEqual(
      saveStateMock.mock.calls.map(call => call.arguments),
      [['bypass', 'true']]
    )
  })
}

test('checks the event context and finds that it is invalid', () => {
  const context = createContext({
    eventName: 'push',
    payload: {issue: {number: 1, pull_request: {}}}
  })
  assert.strictEqual(contextCheck(context), false)
  assert.deepStrictEqual(
    warningMock.mock.calls.map(call => call.arguments),
    [['This Action can only be run in the context of a pull request comment']]
  )
  assert.deepStrictEqual(
    saveStateMock.mock.calls.map(call => call.arguments),
    [['bypass', 'true']]
  )
})

test('ignores a comment on an issue', () => {
  assert.strictEqual(
    contextCheck(createContext({payload: {...payload, issue: {number: 1}}})),
    false
  )
})

test('safely rejects a malformed event context', () => {
  assert.strictEqual(
    contextCheck(
      unsafeInvalidValue<Parameters<typeof contextCheck>[0]>('evil')
    ),
    false
  )
})

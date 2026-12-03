import {LOCK_METADATA, LOCK_REASON} from './lock-metadata.ts'
import {triggerCheck} from './trigger-check.ts'

export interface IssueCommandConfig {
  readonly globalFlag: string
  readonly helpTrigger: string
  readonly lockInfoAlias: string
  readonly lockTrigger: string
  readonly noopTrigger: string
  readonly paramSeparator: string
  readonly trigger: string
  readonly unlockTrigger: string
}

export interface NakedCommandAnalysis {
  readonly body: string
  readonly globalBypass: boolean
  readonly isNaked: boolean
  readonly params: string
}

export interface IssueCommandAnalysis {
  readonly dispatch:
    | 'deployment'
    | 'help'
    | 'lock'
    | 'lock_info'
    | 'none'
    | 'unlock'
  readonly hasLockInfoFlag: boolean
  readonly matches: {
    readonly deploy: boolean
    readonly help: boolean
    readonly lock: boolean
    readonly lockInfoAlias: boolean
    readonly noop: boolean
    readonly unlock: boolean
  }
  readonly naked: NakedCommandAnalysis
  // An empty target uses the default environment. Only an explicit global flag yields null.
  readonly lockTarget: string | null
  readonly operation:
    | 'deploy'
    | 'help'
    | 'lock'
    | 'lock_info'
    | 'none'
    | 'noop'
    | 'unlock'
  readonly outputType:
    | 'deploy'
    | 'help'
    | 'lock'
    | 'lock-info-alias'
    | 'unlock'
    | null
}

export function analyzeNakedCommand(
  body: string,
  paramSeparator: string,
  triggers: readonly string[]
): NakedCommandAnalysis {
  let normalized = body.trim()

  for (const flag of LOCK_METADATA.lockInfoFlags) {
    normalized = normalized.replace(flag, '').trim()
  }
  if (normalized.includes('--reason')) {
    normalized = normalized.slice(0, normalized.indexOf('--reason')).trim()
  }

  const paramParts = normalized.split(paramSeparator)
  paramParts.shift()
  const params = paramParts.join(paramSeparator)
  if (params !== '') {
    normalized = normalized.split(`${paramSeparator}${params}`)[0]?.trim() ?? ''
  }

  return {
    body: normalized,
    globalBypass: false,
    isNaked: triggers.some(trigger => normalized === trigger),
    params
  }
}

export function analyzeIssueCommand(
  body: string,
  config: IssueCommandConfig
): IssueCommandAnalysis {
  const matches = {
    deploy: triggerCheck(body, config.trigger),
    noop: triggerCheck(body, config.noopTrigger),
    lock: triggerCheck(body, config.lockTrigger),
    unlock: triggerCheck(body, config.unlockTrigger),
    help: triggerCheck(body, config.helpTrigger),
    lockInfoAlias: triggerCheck(body, config.lockInfoAlias)
  }
  const lockTrigger = matches.lockInfoAlias
    ? config.lockInfoAlias
    : matches.lock
      ? config.lockTrigger
      : matches.unlock
        ? config.unlockTrigger
        : null
  const lockArgs =
    lockTrigger === null
      ? ''
      : body.slice(lockTrigger.length).replace(LOCK_REASON, '')
  const hasLockInfoFlag = LOCK_METADATA.lockInfoFlags.some(flag =>
    lockArgs.includes(flag)
  )
  const lockOperation =
    matches.lockInfoAlias || hasLockInfoFlag ? 'lock_info' : 'lock'

  let operation: IssueCommandAnalysis['operation'] = 'none'
  let outputType: IssueCommandAnalysis['outputType'] = null
  if (matches.deploy || matches.noop) {
    operation = matches.noop ? 'noop' : 'deploy'
    outputType = 'deploy'
  } else if (matches.lock) {
    operation = lockOperation
    outputType = 'lock'
  } else if (matches.unlock) {
    operation = 'unlock'
    outputType = 'unlock'
  } else if (matches.help) {
    operation = 'help'
    outputType = 'help'
  } else if (matches.lockInfoAlias) {
    operation = 'lock_info'
    outputType = 'lock-info-alias'
  }

  const dispatch: IssueCommandAnalysis['dispatch'] = matches.help
    ? 'help'
    : matches.lock || matches.lockInfoAlias
      ? lockOperation
      : matches.unlock
        ? 'unlock'
        : matches.deploy || matches.noop
          ? 'deployment'
          : 'none'

  let lockTarget: string | null = ''
  let naked: NakedCommandAnalysis
  if (lockTrigger !== null && dispatch !== 'help') {
    if (config.globalFlag.trim() === '') {
      throw new Error('global_lock_flag cannot be blank')
    }
    lockTarget = lockArgs.trim()
    if (dispatch === 'lock_info') {
      lockTarget = lockTarget
        .split(/(\s+)/u)
        .filter(
          word =>
            !LOCK_METADATA.lockInfoFlags.some(flag => flag.trim() === word)
        )
        .join('')
        .trim()
    }
    if (lockTarget === config.globalFlag) lockTarget = null
    naked = {
      body: lockTrigger,
      globalBypass: lockTarget === null,
      isNaked: lockTarget === '',
      params: ''
    }
  } else {
    naked = analyzeNakedCommand(body, config.paramSeparator, [
      config.trigger,
      config.noopTrigger,
      config.lockTrigger,
      config.unlockTrigger,
      config.lockInfoAlias
    ])
  }

  return {
    dispatch,
    lockTarget,
    hasLockInfoFlag,
    matches,
    naked,
    operation,
    outputType
  }
}

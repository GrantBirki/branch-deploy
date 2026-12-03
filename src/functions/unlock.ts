import * as core from '../actions-core.ts'
import {actionStatus} from './action-status.ts'
import {dedent} from './dedent.ts'
import {LOCK_METADATA} from './lock-metadata.ts'
import {constructValidBranchName} from './valid-branch-name.ts'
import {COLORS} from './colors.ts'
import {API_HEADERS} from './api-headers.ts'
import {setActionOutput} from '../action-io.ts'
import {legacyApiError} from '../trust-boundaries.ts'
import type {BranchDeployContext, BranchDeployOctokit} from '../types.ts'

// Constants for the lock file
const LOCK_BRANCH_SUFFIX = LOCK_METADATA.lockBranchSuffix
const GLOBAL_LOCK_BRANCH = LOCK_METADATA.globalLockBranch

type DeleteRefMethod = BranchDeployOctokit['rest']['git']['deleteRef']
type DeleteRefParameters = Parameters<DeleteRefMethod>[0]
type CreateCommentMethod =
  BranchDeployOctokit['rest']['issues']['createComment']
type CreateCommentParameters = Parameters<CreateCommentMethod>[0]
type CreateReactionMethod =
  BranchDeployOctokit['rest']['reactions']['createForIssueComment']
type CreateReactionParameters = Parameters<CreateReactionMethod>[0]
type DeleteReactionMethod =
  BranchDeployOctokit['rest']['reactions']['deleteForIssueComment']
type DeleteReactionParameters = Parameters<DeleteReactionMethod>[0]

export interface UnlockOctokit {
  readonly rest: {
    readonly git: {
      readonly deleteRef: (
        parameters?: DeleteRefParameters
      ) => Promise<{readonly status: number}>
    }
    readonly issues: {
      readonly createComment: (
        parameters?: CreateCommentParameters
      ) => Promise<unknown>
    }
    readonly reactions: {
      readonly createForIssueComment: (
        parameters?: CreateReactionParameters
      ) => Promise<unknown>
      readonly deleteForIssueComment: (
        parameters?: DeleteReactionParameters
      ) => Promise<unknown>
    }
  }
}

interface UnlockRequestBase {
  readonly context: BranchDeployContext
  readonly octokit: UnlockOctokit
  readonly reactionId: number | null
  readonly target:
    | {readonly type: 'global'}
    | {readonly environment: string; readonly type: 'environment'}
}

export interface InteractiveUnlockRequest extends UnlockRequestBase {
  readonly mode: 'interactive'
}

export interface SilentUnlockRequest extends UnlockRequestBase {
  readonly mode: 'silent'
  readonly target: {readonly environment: string; readonly type: 'environment'}
}

export type SilentUnlockResult =
  | 'failed to delete lock (bad status code) - silent'
  | 'no deployment lock currently set - silent'
  | 'removed lock - silent'

export async function unlock(
  request: SilentUnlockRequest
): Promise<SilentUnlockResult>
export async function unlock(
  request: InteractiveUnlockRequest
): Promise<boolean>
export async function unlock(
  request: InteractiveUnlockRequest | SilentUnlockRequest
): Promise<boolean | SilentUnlockResult> {
  const {context, octokit, reactionId} = request
  const silent = request.mode === 'silent'
  const global = request.target.type === 'global'
  const environment = global ? 'global' : request.target.environment
  try {
    const branchName = global
      ? GLOBAL_LOCK_BRANCH
      : `${constructValidBranchName(environment)}-${LOCK_BRANCH_SUFFIX}`

    // Delete the lock branch
    const result = await octokit.rest.git.deleteRef({
      ...context.repo,
      ref: `heads/${branchName}`,
      headers: API_HEADERS
    })

    // If the lock was successfully released, return true
    if (result.status === 204) {
      core.info(
        `🔓 successfully ${COLORS.highlight}removed${COLORS.reset} lock`
      )

      // If silent, exit here
      if (silent) {
        core.debug('removing lock silently')
        return 'removed lock - silent'
      }

      // If a global lock was successfully released, set the output
      if (global) {
        setActionOutput('global_lock_released', 'true')
      }

      // Construct the message to add to the issue comment
      const comment = dedent(`
      ### 🔓 Deployment Lock Removed

      The \`${environment}\` deployment lock has been successfully removed
      `)

      // Set the action status with the comment
      await actionStatus({
        context,
        octokit,
        reactionId,
        message: comment,
        result: 'alternate-success'
      })

      // Return true
      return true
    } else {
      // If the lock was not successfully released, return false and log the HTTP code
      const comment = `failed to delete lock branch: ${branchName} - HTTP: ${result.status}`
      core.info(comment)

      // If silent, exit here
      if (silent) {
        core.warning('failed to delete lock (bad status code) - silent')
        return 'failed to delete lock (bad status code) - silent'
      }

      await actionStatus({context, octokit, reactionId, message: comment})
      return false
    }
  } catch (error) {
    // debug the error msg
    const apiError = legacyApiError(error)
    core.debug(`unlock() error.status: ${String(apiError.status)}`)
    core.debug(`unlock() error.message: ${apiError.message}`)

    // The the error caught was a 422 - Reference does not exist, this is OK - It means the lock branch does not exist
    if (
      apiError.status === 422 &&
      apiError.message.startsWith('Reference does not exist')
    ) {
      // If silent, exit here
      if (silent) {
        core.debug('no deployment lock currently set - silent')
        return 'no deployment lock currently set - silent'
      }

      // Leave a comment letting the user know there is no lock to release
      await actionStatus({
        context,
        octokit,
        reactionId,
        message: `🔓 There is currently no \`${environment}\` deployment lock set`,
        result: 'alternate-success'
      })

      // Return true since there is no lock to release
      return true
    }

    // If silent, exit here
    if (silent) {
      throw new Error(String(error))
    }

    // Update the PR with the error
    await actionStatus({
      context,
      octokit,
      reactionId,
      message: apiError.message
    })

    throw new Error(String(error))
  }
}

import {API_HEADERS} from './api-headers.ts'
import type {BranchDeployContext, BranchDeployOctokit} from '../types.ts'

type GetPullMethod = BranchDeployOctokit['rest']['pulls']['get']
type GetPullParameters = Parameters<GetPullMethod>[0]
type GetBranchMethod = BranchDeployOctokit['rest']['repos']['getBranch']
type GetBranchParameters = Parameters<GetBranchMethod>[0]

interface PullRef {
  readonly repo?: {readonly id?: number} | null
}

function validRepositoryId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0
}

// A repository's fork flag describes its ancestry, not the source of this PR.
export function isCrossRepository(pull: {
  readonly base?: PullRef
  readonly head: PullRef
}): boolean | null {
  const headId = pull.head.repo?.id
  const baseId = pull.base?.repo?.id
  if (!validRepositoryId(headId) || !validRepositoryId(baseId)) return null
  return headId !== baseId
}

export interface SelectedRefOctokit {
  readonly rest: {
    readonly pulls: {
      readonly get: (parameters?: GetPullParameters) => Promise<{
        readonly data: {
          readonly base?: PullRef & {readonly ref?: string}
          readonly head: PullRef & {readonly sha: string}
          readonly stack?: unknown
        }
      }>
    }
    readonly repos: {
      readonly getBranch: (parameters?: GetBranchParameters) => Promise<{
        readonly data: {readonly commit: {readonly sha: string}}
      }>
    }
  }
}

export interface SelectedRefRequest {
  readonly exactSha: boolean
  readonly expectNoStack?: boolean
  readonly expectedBaseRef: string
  readonly expectedSha: string
  readonly isFork: boolean
  readonly stableBranch: string
  readonly stableBranchUsed: boolean
}

export async function selectedRefMatches(
  octokit: SelectedRefOctokit,
  context: BranchDeployContext,
  request: SelectedRefRequest
): Promise<boolean> {
  if (request.exactSha) return true

  if (request.stableBranchUsed) {
    const branch = await octokit.rest.repos.getBranch({
      ...context.repo,
      branch: request.stableBranch,
      headers: API_HEADERS
    })
    return branch.data.commit.sha === request.expectedSha
  }

  const pull = await octokit.rest.pulls.get({
    ...context.repo,
    pull_number: context.issue.number,
    headers: API_HEADERS
  })
  if (
    request.expectNoStack === true &&
    pull.data.stack !== null &&
    pull.data.stack !== undefined
  ) {
    return false
  }
  // Fork deployments keep their checked SHA if the head advances, but their base still determines review policy.
  return (
    pull.data.base?.ref === request.expectedBaseRef &&
    isCrossRepository(pull.data) === request.isFork &&
    (request.isFork || pull.data.head.sha === request.expectedSha)
  )
}

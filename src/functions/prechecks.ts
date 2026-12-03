import {isDeepStrictEqual} from 'node:util'
import * as core from '../actions-core.ts'
import {deferredCompletionRequested} from './deferred-completion.ts'
import {checkActorPermission, validPermissions} from './valid-permissions.ts'
import {isAdmin} from './admin.ts'
import {isOutdated} from './outdated-check.ts'
import {stringToArray} from './string-to-array.ts'
import {COLORS} from './colors.ts'
import {API_HEADERS} from './api-headers.ts'
import {evaluatePrecheckGates} from './precheck-gates.ts'
import {parsePrStackMembership, resolvePrStack} from './pr-stacks.ts'
import type {PrStackSnapshot} from './pr-stacks.ts'
import {loadPrStackRequiredChecks} from './pr-stack-checks.ts'
import type {PrStackRequiredCheck} from './pr-stack-checks.ts'
import {saveActionState, setActionOutput} from '../action-io.ts'
import {
  graphqlResponseError,
  legacyApiError,
  legacyArrayElement,
  legacyBranchTreeSha,
  legacyDebugValue,
  legacyIgnoredChecks,
  legacyLooselyTrue,
  legacyPrechecksCommitOid,
  legacyPrechecksPullData,
  legacyPrechecksPullRepository,
  legacyTruthy,
  prechecksGraphqlContextsPageResult,
  prechecksGraphqlResult,
  prechecksGraphqlSelectedChecksResult
} from '../trust-boundaries.ts'
import type {
  BranchDeployContext,
  BranchDeployOctokit,
  CheckRunResult,
  ConfirmationCiResult,
  PrecheckData,
  PrecheckFailure,
  PrecheckResult,
  PrechecksGraphqlCommitNode,
  PrechecksGraphqlContextsPageResult,
  PrechecksGraphqlResult,
  RawCheckResult,
  StatusCheckRollup
} from '../types.ts'

type PullGetMethod = BranchDeployOctokit['rest']['pulls']['get']
type PullGetParameters = Parameters<PullGetMethod>[0]
type FullPullGetResponse = Awaited<ReturnType<PullGetMethod>>
type PullUpdateMethod = BranchDeployOctokit['rest']['pulls']['updateBranch']
type PullUpdateParameters = Parameters<PullUpdateMethod>[0]
type BranchGetMethod = BranchDeployOctokit['rest']['repos']['getBranch']
type BranchGetParameters = Parameters<BranchGetMethod>[0]
type FullBranchGetResponse = Awaited<ReturnType<BranchGetMethod>>
type BranchRulesParameters = Parameters<
  BranchDeployOctokit['rest']['repos']['getBranchRules']
>[0]
type CheckRunParameters = Parameters<
  BranchDeployOctokit['rest']['checks']['get']
>[0]
type CompareMethod = BranchDeployOctokit['rest']['repos']['compareCommits']
type CompareParameters = Parameters<CompareMethod>[0]
type FullCompareResponse = Awaited<ReturnType<CompareMethod>>
type PermissionMethod =
  BranchDeployOctokit['rest']['repos']['getCollaboratorPermissionLevel']
type PermissionParameters = Parameters<PermissionMethod>[0]
type FullPermissionResponse = Awaited<ReturnType<PermissionMethod>>

type PullHead = FullPullGetResponse['data']['head']
type PullHeadRepository = NonNullable<PullHead['repo']>
type BranchCommit = FullBranchGetResponse['data']['commit']

export interface PrechecksPullResponse {
  readonly data?: {
    readonly base?: Partial<Pick<FullPullGetResponse['data']['base'], 'ref'>>
    readonly draft?: Exclude<FullPullGetResponse['data']['draft'], undefined>
    readonly stack?: unknown
    readonly head?: Partial<Pick<PullHead, 'label' | 'ref' | 'sha'>> & {
      readonly repo?: null | Partial<
        Pick<PullHeadRepository, 'fork' | 'full_name'>
      >
    }
  }
  readonly status: number
}

export interface PrechecksPullData {
  readonly base: Pick<FullPullGetResponse['data']['base'], 'ref'>
  readonly draft?: Exclude<FullPullGetResponse['data']['draft'], undefined>
  readonly stack?: unknown
  readonly head: Pick<PullHead, 'label' | 'ref' | 'sha'> & {
    readonly repo?: null | Partial<
      Pick<PullHeadRepository, 'fork' | 'full_name'>
    >
  }
}

export interface PrechecksBranchResponse {
  readonly data: {
    readonly commit: Pick<BranchCommit, 'sha'> & {
      readonly commit?: {
        readonly tree?: Partial<Pick<BranchCommit['commit']['tree'], 'sha'>>
      }
    }
    readonly name?: FullBranchGetResponse['data']['name']
  }
  readonly status?: number
}

export interface PrechecksOctokit {
  readonly graphql: (
    query: string,
    variables: Readonly<Record<string, unknown>>
  ) => Promise<unknown>
  readonly rest: {
    readonly checks: {
      readonly get: (
        parameters?: CheckRunParameters
      ) => Promise<{readonly data: unknown}>
    }
    readonly pulls: {
      readonly get: (
        parameters?: PullGetParameters
      ) => Promise<PrechecksPullResponse>
      readonly updateBranch: (parameters?: PullUpdateParameters) => Promise<{
        readonly data?: unknown
        readonly status: number
      }>
    }
    readonly repos: {
      readonly compareCommits: (parameters?: CompareParameters) => Promise<{
        readonly data: Pick<FullCompareResponse['data'], 'behind_by'>
        readonly status?: number
      }>
      readonly getBranch: (
        parameters?: BranchGetParameters
      ) => Promise<PrechecksBranchResponse>
      readonly getBranchRules: (
        parameters?: BranchRulesParameters
      ) => Promise<{readonly data: unknown}>
      readonly getCollaboratorPermissionLevel: (
        parameters?: PermissionParameters
      ) => Promise<{
        readonly data: Pick<FullPermissionResponse['data'], 'permission'>
        readonly status: number
      }>
    }
  }
}

export interface PrechecksRequest {
  readonly context: BranchDeployContext
  readonly data: PrecheckData
  readonly octokit: PrechecksOctokit
}

type FilterChecksResult = ReturnType<typeof filterChecks>

const UNVERIFIED_BASE = {
  commitStatus: 'UNAVAILABLE',
  kind: 'base-unverified',
  message:
    'The pull request base branch changed or could not be verified while checking reviews and CI. Confirm the target branch, then post a new deployment command.'
} as const

const INCONSISTENT_CHECK_PAGES = {
  commitStatus: 'UNAVAILABLE',
  kind: 'inconsistent-pages'
} as const

const UNVERIFIED_CHECK_PAGES = {
  commitStatus: 'UNAVAILABLE',
  kind: 'unverified-pages',
  message:
    'GitHub returned mixed check results on multiple pages. Branch Deploy could not verify the selected checks separately. Review the check selection and branch rules before posting another deployment command.'
} as const

const CHECK_RUN_FIELDS = `
  id databaseId startedAt completedAt checkSuite { app { databaseId } }
  isRequired(pullRequestNumber:$number) conclusion status name`
const STATUS_CONTEXT_FIELDS = `
  id createdAt updatedAt isRequired(pullRequestNumber:$number) state context`

type CommitCheckEvaluation =
  | typeof INCONSISTENT_CHECK_PAGES
  | typeof UNVERIFIED_BASE
  | typeof UNVERIFIED_CHECK_PAGES
  | {
      readonly commitStatus: string
      readonly filterChecksResult: FilterChecksResult
      readonly kind: 'failed'
    }
  | {
      readonly commitStatus: 'MISSING'
      readonly filterChecksResult: FilterChecksResult
      readonly kind: 'missing'
    }
  | {readonly commitStatus: null; readonly kind: 'no-checks'}
  | {
      readonly commitStatus: 'SUCCESS'
      readonly filterChecksResult?: FilterChecksResult
      readonly kind: 'passed'
    }
  | {readonly commitStatus: 'skip_ci'; readonly kind: 'skipped'}
  | {
      readonly commitStatus: 'UNAVAILABLE'
      readonly error: unknown
      readonly kind: 'unavailable'
    }

// Runs precheck logic before the branch deployment can proceed
// :param context: The context of the event
// :param octokit: The octokit client
// :param data: An object containing data about the event, input options, and more
// :returns: An object that contains the results of the prechecks, message, ref, status, and noopMode
export async function prechecks(
  context: BranchDeployContext,
  octokit: PrechecksOctokit,
  data: PrecheckData
): Promise<PrecheckResult> {
  // Setup the message variable
  let message: string

  // Check if the user has valid permissions
  const validPermissionsRes = await validPermissions(
    octokit,
    context,
    data.inputs.permissions
  )
  if (validPermissionsRes !== true) {
    return {message: validPermissionsRes, status: false}
  }

  // Get the PR data
  const pr = await octokit.rest.pulls.get({
    ...context.repo,
    pull_number: context.issue.number,
    headers: API_HEADERS
  })
  if (pr.status !== 200) {
    message = `Could not retrieve PR info: ${pr.status}`
    return {message: message, status: false}
  }

  const prData = legacyPrechecksPullData(pr.data)

  // save sha
  let sha = prData.head.sha

  // set an output which is the branch name this PR is targeting to merge into
  const baseRef = pr.data?.base?.ref ?? ''
  setActionOutput('base_ref', baseRef)
  core.debug(`base_ref: ${String(baseRef)}`)

  // Setup the skipCi, skipReview, and draft_permitted_targets variables
  const skipCiArray = stringToArray(data.inputs.skipCi)
  const skipReviewsArray = stringToArray(data.inputs.skipReviews)
  const draftPermittedTargetsArray = stringToArray(
    data.inputs.draft_permitted_targets
  )
  const skipCi = skipCiArray.includes(data.environment)
  const skipReviews = skipReviewsArray.includes(data.environment)
  const allowDraftDeploy = draftPermittedTargetsArray.includes(data.environment)
  const checks = data.inputs.checks
  const ignoredChecks = legacyIgnoredChecks(data.inputs.ignored_checks)

  let ref = prData.head.ref
  const noopMode = data.environmentObj.noop
  let forkBypass = false
  const isFork = legacyLooselyTrue(prData.head.repo?.fork)

  // Make an API call to get the base branch
  // https://docs.github.com/en/rest/branches/branches?apiVersion=2022-11-28#get-a-branch
  const stableBaseBranch = await octokit.rest.repos.getBranch({
    ...context.repo,
    branch: data.inputs.stable_branch,
    headers: API_HEADERS
  })

  // we also want to output the default branch tree sha of the base branch (e.g. the default branch)
  // this can be useful for subsequent workflow steps that may need to do commit comparisons
  setActionOutput(
    'default_branch_tree_sha',
    legacyBranchTreeSha(stableBaseBranch)
  )

  // Check to see if the "stable" branch was used as the deployment target
  if (data.environmentObj.stable_branch_used) {
    // the sha now becomes the sha of the base branch for "stable branch" deployments
    sha = stableBaseBranch.data.commit.sha
    ref = data.inputs.stable_branch

    // setting forkBypass to true because the stable branch is being used as the deployment target, even though the command is executed on a fork.
    forkBypass = true
    core.debug(
      `${data.inputs.trigger} command used with '${data.inputs.stable_branch}' branch - setting ref to ${ref}`
    )
  }

  const nonDefaultTargetBranchUsed = data.inputs.stable_branch !== baseRef
  const isNotStableBranchDeploy = !data.environmentObj.stable_branch_used
  const isPullRequestDeployment =
    isNotStableBranchDeploy && data.environmentObj.sha === null
  const nonDefaultDeploysAllowed =
    data.inputs.allow_non_default_target_branch_deployments
  const securityWarningsEnabled = data.inputs.use_security_warnings

  if (
    isPullRequestDeployment &&
    (typeof baseRef !== 'string' || baseRef === '')
  ) {
    return {
      message:
        '### ⚠️ Cannot proceed with deployment\n\nThe Action could not determine the base branch of this pull request. Retry the command after its base branch is available.',
      status: false
    }
  }

  let stack: PrStackSnapshot | null = null
  let stackRequiredChecks: readonly PrStackRequiredCheck[] | null = null
  let expectNoStack = false
  if (data.inputs.enable_pr_stacks && isPullRequestDeployment) {
    try {
      // Ordinary PRs must not depend on the preview stack APIs.
      const membership = parsePrStackMembership(prData.stack)
      if (membership !== null) {
        stack = await resolvePrStack(octokit, {
          ...context.repo,
          pullNumber: context.issue.number,
          expectedHeadSha: sha,
          stableBranch: data.inputs.stable_branch
        })
        if (
          stack === null ||
          stack.stackNumber !== membership.number ||
          stack.selectedPosition !== membership.position ||
          stack.stableBranch !== membership.baseRef ||
          stack.stableSha !== stableBaseBranch.data.commit.sha ||
          stack.pullRequests.at(-1)?.headRef !== ref ||
          stack.pullRequests.at(-1)?.baseRef !== baseRef
        ) {
          throw new Error('The stack changed during prechecks')
        }
      } else {
        // A fork repository can contain same-repository PRs. Only a known
        // cross-repository fork can skip the ordinary membership recheck.
        const headRepository = prData.head.repo?.full_name
        expectNoStack =
          !isFork ||
          typeof headRepository !== 'string' ||
          !/^[^/\s]+\/[^/\s]+$/u.test(headRepository) ||
          headRepository.toLowerCase() ===
            `${context.repo.owner}/${context.repo.repo}`.toLowerCase()
      }
    } catch (error) {
      return stackPrecheckUnavailable(error)
    }
  }

  if (
    stack !== null &&
    !skipCi &&
    (typeof checks === 'string' || checks.length === 0)
  ) {
    try {
      stackRequiredChecks = await loadPrStackRequiredChecks(octokit, {
        ...context.repo,
        stableBranch: stack.stableBranch,
        stableSha: stack.stableSha,
        branch: stableBaseBranch.data
      })
    } catch (error) {
      core.debug(
        `PR stack required CI verification failed: ${legacyApiError(error).message}`
      )
      return {
        message:
          '### ⚠️ Cannot proceed with deployment\n\nThe Action could not read the required CI checks for this pull request stack. Make sure its base-branch rules are readable. Required-workflow rules are not yet supported by this preview.',
        status: false
      }
    }
  }

  if (nonDefaultTargetBranchUsed) {
    setActionOutput('non_default_target_branch_used', 'true')
  }

  // If the PR is targeting a branch other than the default branch (and it is not a stable branch deploy) reject the deployment, unless the Action is explicitly configured to allow it
  if (
    isNotStableBranchDeploy &&
    nonDefaultTargetBranchUsed &&
    !nonDefaultDeploysAllowed &&
    stack === null
  ) {
    return {
      message: `### ⚠️ Cannot proceed with deployment\n\nThis pull request is attempting to merge into the \`${String(baseRef)}\` branch which is not the default branch of this repository (\`${data.inputs.stable_branch}\`). This deployment has been rejected since it could be dangerous to proceed.`,
      status: false
    }
  }

  if (
    isNotStableBranchDeploy &&
    nonDefaultTargetBranchUsed &&
    nonDefaultDeploysAllowed &&
    securityWarningsEnabled &&
    stack === null
  ) {
    core.warning(
      `🚨 this pull request is attempting to merge into the \`${String(baseRef)}\` branch which is not the default branch of this repository (\`${data.inputs.stable_branch}\`) - this action is potentially dangerous`
    )
  }

  // Determine whether to use the ref or sha depending on if the PR is from a fork or not
  // Note: We should not export fork values if the stable_branch is being used here
  if (isFork && !forkBypass) {
    core.info(`🍴 the pull request is a ${COLORS.highlight}fork${COLORS.reset}`)
    core.info(
      `🍴 fork: the ref (${COLORS.highlight}${ref}${COLORS.reset}) output will be replaced with the commit sha (${COLORS.highlight}${prData.head.sha}${COLORS.reset})`
    )
    core.debug(`the pull request is from a fork, using sha instead of ref`)
    setActionOutput('fork', 'true')
    saveActionState('fork', 'true')

    // If this Action's inputs have been configured to explicitly prevent forks, exit
    if (!data.inputs.allowForks) {
      message = `### ⚠️ Cannot proceed with deployment\n\nThis Action has been explicity configured to prevent deployments from forks. You can change this via this Action's inputs if needed`
      return {message: message, status: false}
    }

    // Set some outputs specific to forks
    const pullRepository = legacyPrechecksPullRepository(prData.head.repo)
    const label = prData.head.label
    const forkRef = prData.head.ref
    const forkCheckout = `${label.replace(':', '-')} ${forkRef}`
    const forkFullName = pullRepository.full_name
    setActionOutput('fork_ref', forkRef)
    setActionOutput('fork_label', label)
    setActionOutput('fork_checkout', forkCheckout)
    setActionOutput('fork_full_name', forkFullName)
    core.debug(`fork_ref: ${forkRef}`)
    core.debug(`fork_label: ${label}`)
    core.debug(`fork_checkout: ${forkCheckout}`)
    core.debug(`fork_full_name: ${forkFullName}`)

    // If this pull request is a fork, use the exact SHA rather than the branch name
    ref = prData.head.sha
  } else {
    // If this PR is NOT a fork, we can safely use the branch name
    setActionOutput('fork', 'false')
    saveActionState('fork', 'false')
  }

  if (
    stack === null &&
    isPullRequestDeployment &&
    !skipCi &&
    (typeof checks === 'string' || checks.length === 0)
  ) {
    try {
      // Only named CI requirements block admission, not deploy-before-merge
      // rules. An allowed non-default base must use its own policy.
      const baseBranch = nonDefaultTargetBranchUsed
        ? await octokit.rest.repos.getBranch({
            ...context.repo,
            branch: baseRef,
            headers: API_HEADERS
          })
        : stableBaseBranch
      stackRequiredChecks = await loadPrStackRequiredChecks(octokit, {
        ...context.repo,
        stableBranch: baseRef,
        stableSha: baseBranch.data.commit.sha,
        branch: baseBranch.data,
        scope: 'ordinary'
      })
    } catch (error) {
      core.debug(
        `Required CI verification failed: ${legacyApiError(error).message}`
      )
      return {
        message:
          '### ⚠️ Cannot proceed with deployment\n\nThe Action could not read the required CI checks for this pull request. Make sure its base-branch rules are readable.',
        status: false
      }
    }
  }

  // Check to ensure PR CI checks are passing and the PR has been reviewed
  const query = `query($owner:String!, $name:String!, $number:Int!) {
                  repository(owner:$owner, name:$name) {
                    pullRequest(number:$number) {
                      baseRefName
                      reviewDecision
                      mergeStateStatus
                      reviews(states: APPROVED) {
                        totalCount
                      }
                      commits(last: 1) {
                        nodes {
                          commit {
                            id
                            oid
                            statusCheckRollup {
                              state
                              contexts(first:100) {
                                checkRunCountsByState { state count }
                                statusContextCountsByState { state count }
                                nodes {
                                  ... on CheckRun {
                                    ${CHECK_RUN_FIELDS}
                                  }
                                  ... on StatusContext {
                                    ${STATUS_CONTEXT_FIELDS}
                                  }
                                }
                                pageInfo {
                                  endCursor
                                  hasNextPage
                                }
                              }
                            }
                          }
                        }
                      }
                    }
                  }
                }`
  // Note: https://docs.github.com/en/graphql/overview/schema-previews#merge-info-preview (mergeStateStatus)
  const variables = {
    owner: context.repo.owner,
    name: context.repo.repo,
    number: parseInt(String(data.issue_number)),
    headers: {
      Accept: 'application/vnd.github.merge-info-preview+json'
    }
  }
  // Make the GraphQL query
  let result: PrechecksGraphqlResult
  try {
    result = prechecksGraphqlResult(
      await graphqlAllowingInaccessibleApps(octokit, query, variables)
    )
    if (stack !== null) {
      requireStackPolicyData(result, stack.selectedHeadSha, baseRef)
    } else if (
      isPullRequestDeployment &&
      result.repository.pullRequest.baseRefName !== baseRef
    ) {
      // Retargeting a pull request can change its review policy without moving its head.
      return {
        message: `### ⚠️ Cannot proceed with deployment\n\n${UNVERIFIED_BASE.message}`,
        status: false
      }
    }
  } catch (error) {
    if (stack === null) throw error
    return stackPrecheckUnavailable(error)
  }

  // Fetch the commit oid which is the SHA1 hash of the commit
  const commit_oid = legacyPrechecksCommitOid(result)

  // Check the reviewDecision
  let reviewDecision: string | null | undefined
  if (skipReviews && !isFork) {
    // If skipReviews is true, we bypass the results the graphql
    // This logic is not applied on forks as all PRs from forks must have the required reviews (if requested)
    reviewDecision = 'skip_reviews'
  } else {
    // Otherwise, grab the reviewDecision from the GraphQL result
    reviewDecision = result.repository.pullRequest.reviewDecision

    if (reviewDecision === 'APPROVED') {
      core.info(
        `🟢 the pull request is ${COLORS.success}approved${COLORS.reset}`
      )
    }
  }

  // If pull request reviews are not required and the PR is from a fork and the request isn't a deploy to the stable branch, we need to alert the user that this is potentially dangerous
  if (reviewDecision === null && isFork && !forkBypass) {
    core.warning(
      '🚨 pull request reviews are not enforced by this repository and this operation is being performed on a fork - this operation is dangerous! You should require reviews via branch protection settings (or rulesets) to ensure that the changes being deployed are the changes that you reviewed.'
    )
  }

  // Grab the mergeStateStatus from the GraphQL result
  const mergeStateStatus = result.repository.pullRequest.mergeStateStatus

  // Grab the draft status
  const isDraft =
    stack?.pullRequests.find(pull => pull.number === context.issue.number)
      ?.isDraft ?? prData.draft

  // log some extra details if the state of the PR is in a 'draft'
  if (legacyTruthy(isDraft) && !allowDraftDeploy) {
    core.warning(
      `deployment requested on a draft PR from a non-allowed environment`
    )
  } else if (legacyTruthy(isDraft) && allowDraftDeploy) {
    core.info(
      `📓 deployment requested on a ${COLORS.highlight}draft${COLORS.reset} pull request from an ${COLORS.highlight}allowed${COLORS.reset} environment`
    )
  }

  const checkPolicy = {
    checks,
    environment: data.environment,
    ignoredChecks,
    octokit,
    repo: context.repo,
    skipCi
  }
  const confirmationTargets: ConfirmationCheckTarget[] | undefined =
    data.inputs.deployment_confirmation && isPullRequestDeployment && !skipCi
      ? []
      : undefined
  const checkEvaluation = await evaluateCommitChecks({
    ...checkPolicy,
    ...pullRequestCheckTarget(
      result,
      context.issue.number,
      confirmationTargets
    ),
    stackRequiredChecks
  })
  const commitStatus = checkEvaluation.commitStatus
  const filterChecksResults =
    'filterChecksResult' in checkEvaluation
      ? checkEvaluation.filterChecksResult
      : undefined
  if (checkEvaluation.kind === 'unavailable') {
    core.debug(
      `could not retrieve PR commit status: ${String(checkEvaluation.error)}`
    )
    core.warning(
      'CI check verification is unavailable; deployment will not proceed'
    )

    // Try to display the raw GraphQL result for debugging purposes
    try {
      core.debug('raw graphql result for debugging:')
      core.debug(legacyDebugValue(result))
    } /* node:coverage ignore next */ catch {
      core.debug(
        'Could not output raw graphql result for debugging - This is bad'
      )
    }
  }

  // Get admin data
  const userIsAdmin = await isAdmin(context)

  if (stack !== null) {
    const stackFailure = await checkStackPrerequisites({
      context,
      data,
      octokit,
      query,
      stack,
      allowDraftDeploy,
      checkPolicy,
      confirmationTargets,
      isFork,
      skipReviews,
      stackRequiredChecks,
      userIsAdmin
    })
    if (stackFailure !== null) return stackFailure
  }

  // Make an API call to get the base branch that the pull request is targeting
  const baseBranch =
    baseRef === data.inputs.stable_branch
      ? stableBaseBranch
      : await octokit.rest.repos.getBranch({
          ...context.repo,
          branch: baseRef,
          headers: API_HEADERS
        })

  // Check to see if the branch is outdated or not based on the Action's configuration
  const outdated = await isOutdated(context, octokit, {
    baseBranch: baseBranch, // this is the base branch that the PR is targeting
    stableBaseBranch: stableBaseBranch, // this is the 'stable' branch (aka: the default branch of the repo)
    pr: {data: {head: {sha: prData.head.sha}}},
    mergeStateStatus: mergeStateStatus,
    outdated_mode: data.inputs.outdated_mode
  })

  const approvedReviewsCount = result.repository.pullRequest.reviews?.totalCount

  // log values for debugging
  core.debug('precheck values for debugging:')
  core.debug(`reviewDecision: ${String(reviewDecision)}`)
  core.debug(`mergeStateStatus: ${String(mergeStateStatus)}`)
  core.debug(`commitStatus: ${String(commitStatus)}`)
  core.debug(`userIsAdmin: ${userIsAdmin}`)
  core.debug(`update_branch: ${data.inputs.update_branch}`)
  core.debug(`skipCi: ${skipCi}`)
  core.debug(`skipReviews: ${skipReviews}`)
  core.debug(`allowForks: ${data.inputs.allowForks}`)
  core.debug(`forkBypass: ${forkBypass}`)
  core.debug(`environment: ${data.environment}`)
  core.debug(`outdated: ${outdated.outdated}`)
  core.debug(`approvedReviewsCount: ${String(approvedReviewsCount)}`)

  // output values
  setActionOutput('commit_status', commitStatus)
  setActionOutput('review_decision', reviewDecision)
  setActionOutput('is_outdated', outdated.outdated)
  setActionOutput('merge_state_status', mergeStateStatus)
  setActionOutput('approved_reviews_count', approvedReviewsCount)

  // save state values
  saveActionState('review_decision', reviewDecision)
  saveActionState('approved_reviews_count', approvedReviewsCount)

  // Check if the branch exists before proceeding with deployment
  // Skip this check if:
  // 1. We're deploying to the stable branch (e.g., `.deploy main`)
  // 2. We're deploying an exact SHA (allow_sha_deployments is enabled and a SHA was provided)
  // 3. The PR is from a fork (we use SHA for forks, not branch names)
  if (isPullRequestDeployment && !isFork) {
    core.debug(`checking if branch exists: ${ref}`)
    try {
      await octokit.rest.repos.getBranch({
        ...context.repo,
        branch: ref,
        headers: API_HEADERS
      })
      core.info(`✅ branch exists: ${ref}`)
    } catch (error) {
      const apiError = legacyApiError(error)
      if (apiError.status === 404) {
        message = `### ⚠️ Cannot proceed with deployment\n\n- ref: \`${ref}\`\n\nThe branch for this pull request no longer exists. This can happen if the branch was deleted after the PR was merged or closed. If you need to deploy, you can:\n- Use the stable branch deployment (e.g., \`${data.inputs.trigger} ${data.inputs.stable_branch}\`)\n- Use an exact SHA deployment if enabled (e.g., \`${data.inputs.trigger} ${sha}\`)\n\n> If you are running this command on a closed pull request, you can also try reopening the pull request to restore the branch for a deployment.`
        core.warning(`branch does not exist: ${ref}`)
        return {message: message, status: false}
      }
      // If it's not a 404 error, it's unexpected - hard stop
      message = `### ⚠️ Cannot proceed with deployment\n\n- ref: \`${ref}\`\n\n> An unexpected error occurred while checking if the branch exists: \`${apiError.message}\``
      core.error(
        `unexpected error checking if branch exists: ${apiError.message}`
      )
      return {message: message, status: false}
    }
  }

  const gateDecision = evaluatePrecheckGates({
    allowDraftDeploy,
    allowShaDeployments: data.inputs.allow_sha_deployments,
    commitOid: commit_oid,
    commitStatus,
    exactSha: data.environmentObj.sha,
    forkBypass,
    isDraft: legacyTruthy(isDraft),
    isFork,
    mergeStateStatus,
    missingCheckMessage:
      commitStatus === 'MISSING'
        ? legacyArrayElement(filterChecksResults).message
        : '',
    noopMode,
    outdated: outdated.outdated,
    outdatedBranch: outdated.branch,
    reviewDecision,
    sha,
    stableBranch: data.inputs.stable_branch,
    stableBranchUsed: data.environmentObj.stable_branch_used,
    unavailableCheckMessage:
      'message' in checkEvaluation ? checkEvaluation.message : undefined,
    updateBranch: data.inputs.update_branch,
    userIsAdmin
  })

  for (const log of gateDecision.logs) {
    if (log.level === 'info') core.info(log.message)
    else if (log.level === 'warning') core.warning(log.message)
    else core.debug(log.message)
  }

  if (gateDecision.kind === 'reject') {
    return {message: gateDecision.message, status: false}
  }

  if (gateDecision.kind === 'update-branch') {
    if (stack !== null) {
      return {
        message:
          '### ⚠️ Cannot proceed with deployment\n\nThis pull request stack is out of date. Rebase the stack and rerun its checks before trying again.',
        status: false
      }
    }
    try {
      const result = await octokit.rest.pulls.updateBranch({
        ...context.repo,
        pull_number: context.issue.number,
        headers: API_HEADERS
      })

      if (result.status !== 202) {
        message = `### ⚠️ Cannot proceed with deployment\n\n- update_branch http code: \`${result.status}\`\n- update_branch: \`${data.inputs.update_branch}\`\n\n> Failed to update pull request branch with the \`${String(outdated.branch)}\` branch`
        return {message, status: false}
      }

      return {message: gateDecision.message, status: false}
    } catch (error) {
      message = `### ⚠️ Cannot proceed with deployment\n\n\`\`\`text\n${legacyApiError(error).message}\n\`\`\``
      return {message, status: false}
    }
  }

  if (gateDecision.mode === 'sha') {
    sha = gateDecision.sha
    ref = sha
    setActionOutput('sha_deployment', sha)
  }

  message = gateDecision.message

  async function recheckAuthorization(): Promise<boolean | 'ref_changed'> {
    try {
      const permission = await checkActorPermission(
        octokit,
        context,
        data.inputs.permissions
      )
      if (permission !== true) return false
      if (!isPullRequestDeployment) return true

      const targets = stack?.pullRequests ?? [
        {number: context.issue.number, baseRef, headSha: sha}
      ]
      let admin: boolean | undefined
      for (const target of targets) {
        const result = prechecksGraphqlResult(
          await octokit.graphql(
            `query BranchDeployConfirmationReview($owner:String!, $name:String!, $number:Int!) {
              repository(owner:$owner, name:$name) {
                pullRequest(number:$number) { baseRefName headRefOid isDraft reviewDecision }
              }
            }`,
            {...variables, number: target.number}
          )
        )
        const pull = result.repository.pullRequest
        // A decision on another revision cannot authorize the confirmed commit.
        if (
          pull.headRefOid !== target.headSha ||
          pull.baseRefName !== target.baseRef
        ) {
          return 'ref_changed'
        }
        if (
          typeof pull.isDraft !== 'boolean' ||
          (pull.isDraft && !allowDraftDeploy)
        ) {
          return false
        }
        const decision = pull.reviewDecision
        if (decision === null || decision === 'APPROVED') continue
        if (
          decision !== 'REVIEW_REQUIRED' &&
          decision !== 'CHANGES_REQUESTED'
        ) {
          return false
        }
        if (isFork) return false
        if (noopMode || skipReviews) continue
        admin ??= await isAdmin(context)
        if (!admin) return false
      }
      return true
    } catch {
      return false
    }
  }

  // Return a success message
  return {
    ...(data.inputs.deployment_confirmation ? {recheckAuthorization} : {}),
    ...(deferredCompletionRequested()
      ? {
          approved_reviews_count: approvedReviewsCount,
          review_decision: reviewDecision
        }
      : {}),
    message: message,
    status: true,
    ref: ref,
    noopMode: noopMode,
    sha: sha,
    baseRef,
    ...(confirmationTargets === undefined
      ? {}
      : {
          recheckCi: () =>
            recheckConfirmationCi(
              checkPolicy,
              confirmationTargets,
              stackRequiredChecks === null
                ? null
                : {
                    stableBranch: stack?.stableBranch ?? baseRef,
                    ...(stack === null ? {scope: 'ordinary'} : {})
                  }
            )
        }),
    isFork: isFork,
    ...(expectNoStack ? {expectNoStack: true} : {}),
    ...(stack === null ? {} : {stack})
  }
}

function stackPrecheckUnavailable(error: unknown): PrecheckFailure {
  core.debug(`PR stack verification failed: ${legacyApiError(error).message}`)
  return {
    message:
      '### ⚠️ Cannot proceed with deployment\n\nThe Action could not verify this pull request stack. Ensure it is a current, linear GitHub stack targeting the configured stable branch, then retry the command.',
    status: false
  }
}

function requireStackPolicyData(
  result: PrechecksGraphqlResult,
  expectedSha: string,
  expectedBaseRef: string
): void {
  const pull = result.repository.pullRequest
  const reviewDecisions = [
    null,
    'APPROVED',
    'REVIEW_REQUIRED',
    'CHANGES_REQUESTED'
  ]
  const mergeStates = [
    'BEHIND',
    'BLOCKED',
    'CLEAN',
    'DIRTY',
    'DRAFT',
    'HAS_HOOKS',
    'UNSTABLE'
  ]
  if (
    legacyPrechecksCommitOid(result) !== expectedSha ||
    pull.baseRefName !== expectedBaseRef ||
    !reviewDecisions.some(value => value === pull.reviewDecision) ||
    !mergeStates.some(value => value === pull.mergeStateStatus)
  ) {
    throw new Error('The stack pull request policy data is incomplete or stale')
  }
}

interface StackPrecheckRequest extends PrechecksRequest {
  readonly allowDraftDeploy: boolean
  readonly checkPolicy: CommitCheckPolicy
  readonly confirmationTargets: ConfirmationCheckTarget[] | undefined
  readonly isFork: boolean
  readonly query: string
  readonly skipReviews: boolean
  readonly stack: PrStackSnapshot
  readonly stackRequiredChecks: readonly PrStackRequiredCheck[] | null
  readonly userIsAdmin: boolean
}

async function checkStackPrerequisites({
  context,
  data,
  octokit,
  query,
  stack,
  allowDraftDeploy,
  checkPolicy,
  confirmationTargets,
  isFork,
  skipReviews,
  stackRequiredChecks,
  userIsAdmin
}: StackPrecheckRequest): Promise<PrecheckFailure | null> {
  try {
    for (const pull of stack.pullRequests) {
      if (pull.number === context.issue.number) continue

      const result = prechecksGraphqlResult(
        await graphqlAllowingInaccessibleApps(octokit, query, {
          owner: context.repo.owner,
          name: context.repo.repo,
          number: pull.number,
          headers: {Accept: 'application/vnd.github.merge-info-preview+json'}
        })
      )
      requireStackPolicyData(result, pull.headSha, pull.baseRef)
      const check = await evaluateCommitChecks({
        ...checkPolicy,
        ...pullRequestCheckTarget(result, pull.number, confirmationTargets),
        stackRequiredChecks
      })
      const gate = evaluatePrecheckGates({
        allowDraftDeploy,
        allowShaDeployments: false,
        commitOid: legacyPrechecksCommitOid(result),
        commitStatus: check.commitStatus,
        exactSha: null,
        forkBypass: false,
        isDraft: pull.isDraft,
        isFork,
        mergeStateStatus: result.repository.pullRequest.mergeStateStatus,
        missingCheckMessage:
          check.kind === 'missing' ? check.filterChecksResult.message : '',
        noopMode: data.environmentObj.noop,
        outdated: result.repository.pullRequest.mergeStateStatus === 'BEHIND',
        outdatedBranch: stack.stableBranch,
        reviewDecision:
          skipReviews && !isFork
            ? 'skip_reviews'
            : result.repository.pullRequest.reviewDecision,
        sha: pull.headSha,
        stableBranch: stack.stableBranch,
        stableBranchUsed: false,
        unavailableCheckMessage: 'message' in check ? check.message : undefined,
        updateBranch: 'warn',
        userIsAdmin
      })
      if (gate.kind !== 'proceed') {
        return {
          message: `${gate.message}\n\n> PR #${pull.number} in stack #${stack.stackNumber} did not pass deployment checks.`,
          status: false
        }
      }
      core.info(`✅ stack PR #${pull.number} passed deployment checks`)
    }
  } catch (error) {
    return stackPrecheckUnavailable(error)
  }
  return null
}

interface CommitCheckPolicy {
  readonly checks: PrecheckData['inputs']['checks']
  readonly environment: string
  readonly ignoredChecks: readonly string[]
  readonly octokit: PrechecksOctokit
  readonly repo: BranchDeployContext['repo']
  readonly skipCi: boolean
}

interface CommitCheckTarget {
  readonly baseRefName: string | undefined
  readonly commit: PrechecksGraphqlCommitNode['commit'] | undefined
  readonly pullRequestNumber: number
}

interface ConfirmationCheckTarget extends CommitCheckTarget {
  readonly selectedChecks: ReadonlyMap<string, string>
}

function pullRequestCheckTarget(
  result: PrechecksGraphqlResult,
  pullRequestNumber: number,
  confirmationTargets: ConfirmationCheckTarget[] | undefined
): CommitCheckTarget & Pick<EvaluateCommitChecksRequest, 'selectedChecks'> {
  const {baseRefName, commits} = result.repository.pullRequest
  const target = {
    pullRequestNumber,
    baseRefName,
    commit: commits?.nodes?.[0]?.commit
  }
  if (confirmationTargets === undefined) return target

  const selectedChecks = new Map<string, string>()
  confirmationTargets.push({...target, selectedChecks})
  return {...target, selectedChecks}
}

async function recheckConfirmationCi(
  policy: CommitCheckPolicy,
  targets: readonly ConfirmationCheckTarget[],
  base: Pick<
    Parameters<typeof loadPrStackRequiredChecks>[1],
    'stableBranch' | 'scope'
  > | null
): Promise<ConfirmationCiResult> {
  let stackRequiredChecks: readonly PrStackRequiredCheck[] | null = null
  if (base !== null) {
    try {
      const {data: branch} = await policy.octokit.rest.repos.getBranch({
        ...policy.repo,
        branch: base.stableBranch,
        headers: API_HEADERS
      })
      stackRequiredChecks = await loadPrStackRequiredChecks(policy.octokit, {
        ...policy.repo,
        ...base,
        stableSha: branch.commit.sha,
        branch
      })
    } catch (error) {
      const failure =
        'Could not verify the required CI checks for the base branch.'
      core.debug(`${failure} ${legacyApiError(error).message}`)
      return {commitStatus: 'UNAVAILABLE', failure}
    }
  }

  // The commit_status output describes the selected PR, even if a lower
  // pull request in its stack prevents the deployment.
  let commitStatus: string | null = 'UNAVAILABLE'
  for (const target of targets) {
    const selectedChecks = new Map<string, string>()
    const check = await evaluateCommitChecks({
      ...policy,
      ...target,
      afterConfirmation: true,
      selectedChecks,
      stackRequiredChecks
    })
    const selectedPr = target === targets[0]
    if (selectedPr) commitStatus = check.commitStatus
    const subject = `CI for PR #${target.pullRequestNumber} at \`${String(target.commit?.oid)}\``
    if (check.kind === 'passed' || check.kind === 'no-checks') {
      // Confirmation covers these results, not a replacement run that also passed.
      if (isDeepStrictEqual(target.selectedChecks, selectedChecks)) continue
      return {
        commitStatus: selectedPr ? 'UNAVAILABLE' : commitStatus,
        checksChanged: true,
        failure: `${subject}: the selected checks changed after confirmation.`
      }
    }
    if (check.kind === 'unavailable') {
      core.debug(
        `Could not recheck CI after confirmation: ${String(check.error)}`
      )
    }

    const detail =
      check.kind === 'failed' || check.kind === 'missing'
        ? check.filterChecksResult.message
        : 'message' in check
          ? check.message
          : 'the check results or pull request base could not be verified'
    return {
      commitStatus,
      failure: `${subject}: ${detail}`
    }
  }
  return {commitStatus}
}

interface EvaluateCommitChecksRequest
  extends CommitCheckPolicy, CommitCheckTarget {
  readonly afterConfirmation?: true
  readonly selectedChecks?: Map<string, string>
  readonly stackRequiredChecks: readonly PrStackRequiredCheck[] | null
}

async function evaluateCommitChecks({
  checks,
  environment,
  ignoredChecks,
  octokit,
  pullRequestNumber,
  repo,
  commit,
  baseRefName,
  afterConfirmation,
  selectedChecks,
  skipCi,
  stackRequiredChecks
}: EvaluateCommitChecksRequest): Promise<CommitCheckEvaluation> {
  if (skipCi) {
    core.info(
      `⏩ CI checks have been ${COLORS.highlight}disabled${COLORS.reset} for the ${COLORS.highlight}${environment}${COLORS.reset} environment`
    )
    return {commitStatus: 'skip_ci', kind: 'skipped'}
  }

  try {
    if (commit === undefined) {
      throw new Error('The GraphQL response did not include a commit')
    }
    const source = {
      octokit,
      pullRequestNumber,
      repo,
      baseRefName,
      commit,
      afterConfirmation: afterConfirmation === true
    }
    // A fork's head may advance during confirmation. Read CI on the commit
    // we admitted, not on the pull request's latest commit.
    const current = source.afterConfirmation
      ? await readCommitCheckPage(source, null)
      : commit
    if ('kind' in current) return current
    const {statusCheckRollup} = current
    const explicitChecks = Array.isArray(checks) && checks.length > 0

    if (explicitChecks && statusCheckRollup === null) {
      const filterChecksResult = filterChecks(checks, [], ignoredChecks, false)
      return {
        commitStatus: 'MISSING',
        filterChecksResult,
        kind: 'missing'
      }
    }

    if (statusCheckRollup === null) {
      const missing = missingRequiredStackChecks({
        checks,
        checkResults: [],
        ignoredChecks,
        requiredChecks: stackRequiredChecks
      })
      if (missing !== null) return missing
      core.info('💡 no CI checks have been defined for this pull request')
      return {commitStatus: null, kind: 'no-checks'}
    }

    if (statusCheckRollup === undefined) {
      throw new Error('The GraphQL response did not include a check rollup')
    }

    let pages = await loadAllCheckResults(source, statusCheckRollup)
    if ('kind' in pages && pages.kind === 'inconsistent-pages') {
      // Discard the entire read. A retry starts on the same commit and checks its base again.
      core.info('CI changed between pages. Reading the checks once more.')
      const first = await readCommitCheckPage(source, null)
      if ('kind' in first) return first
      if (first.statusCheckRollup === null) return INCONSISTENT_CHECK_PAGES
      pages = await loadAllCheckResults(source, first.statusCheckRollup)
    }
    if ('kind' in pages) return pages
    let {checkResults} = pages
    let verifySelection = !pages.allPagesHealthy
    // A failed selection stops immediately. Only a passing selection on mixed
    // pages needs a direct read, evaluated with the same required-check and App rules.
    while (true) {
      // Resolve competing Apps on both reads so identical runs produce the same selection.
      const required = checks === 'required'
      const selected = checkSelection(checks, ignoredChecks, required)
      const competingRuns =
        selectedChecks === undefined
          ? undefined
          : confirmationRunsNeedingApp(checkResults, selected)
      if (stackRequiredChecks !== null || competingRuns !== undefined) {
        for (const [index, check] of checkResults.entries()) {
          if (
            isCheckRun(check) &&
            checkIntegrationId(check) === null &&
            !ignoredChecks.includes(check.name) &&
            (competingRuns?.has(check) === true ||
              ((competingRuns === undefined || selected(check)) &&
                stackRequiredChecks?.some(
                  rule => rule.appId !== null && rule.context === check.name
                ) === true))
          ) {
            const id = check.databaseId
            if (
              typeof id !== 'number' ||
              !Number.isSafeInteger(id) ||
              id < 1 ||
              typeof check.id !== 'string' ||
              check.id === ''
            ) {
              throw new Error(
                'Cannot verify required check App: missing check run identity'
              )
            }
            const {data: run} = await octokit.rest.checks.get({
              ...repo,
              check_run_id: id,
              headers: API_HEADERS
            })
            if (
              typeof run !== 'object' ||
              run === null ||
              !('id' in run) ||
              run.id !== id ||
              !('node_id' in run) ||
              run.node_id !== check.id ||
              !('head_sha' in run) ||
              run.head_sha !== commit.oid ||
              !('name' in run) ||
              run.name !== check.name ||
              !('conclusion' in run) ||
              (typeof run.conclusion === 'string'
                ? run.conclusion.toUpperCase()
                : run.conclusion) !== check.conclusion ||
              !('app' in run) ||
              typeof run.app !== 'object' ||
              run.app === null ||
              !('id' in run.app) ||
              typeof run.app.id !== 'number' ||
              !Number.isSafeInteger(run.app.id) ||
              run.app.id < 1
            ) {
              throw new Error(
                'Cannot verify required check App: check run identity, SHA, name, result, or App did not match'
              )
            }
            checkResults[index] = {
              ...check,
              checkSuite: {app: {databaseId: run.app.id}}
            }
          }
        }
      }

      const missing = missingRequiredStackChecks({
        checks,
        checkResults,
        ignoredChecks,
        requiredChecks: stackRequiredChecks
      })
      if (missing !== null) return missing
      const filterChecksResult = filterChecks(
        checks,
        checkResults,
        ignoredChecks,
        required,
        selectedChecks
      )

      if (filterChecksResult.status === 'SUCCESS') {
        if (verifySelection) {
          const current = await readSelectedCheckResults(
            source,
            checks,
            ignoredChecks,
            stackRequiredChecks,
            checkResults
          )
          if ('kind' in current) return current
          checkResults = current
          selectedChecks?.clear()
          verifySelection = false
          continue
        }
        return {
          commitStatus: 'SUCCESS',
          filterChecksResult,
          kind: 'passed'
        }
      }
      if (filterChecksResult.status === 'MISSING') {
        return {
          commitStatus: 'MISSING',
          filterChecksResult,
          kind: 'missing'
        }
      }
      return {
        commitStatus: filterChecksResult.status,
        filterChecksResult,
        kind: 'failed'
      }
    }
  } catch (error) {
    return {commitStatus: 'UNAVAILABLE', error, kind: 'unavailable'}
  }
}

// GitHub emits per-node FORBIDDEN errors when the token cannot view the App
// that owns a check suite; octokit then discards a still-usable partial response
async function graphqlAllowingInaccessibleApps(
  octokit: PrechecksOctokit,
  query: string,
  variables: Readonly<Record<string, unknown>>
): Promise<unknown> {
  try {
    return await octokit.graphql(query, variables)
  } catch (error) {
    const response = graphqlResponseError(error)
    const errors = response.errors ?? []
    const tolerable =
      response.data !== undefined &&
      response.data !== null &&
      errors.length > 0 &&
      errors.every(
        entry =>
          entry.type === 'FORBIDDEN' && isCheckSuiteAppMetadataPath(entry.path)
      )
    if (!tolerable) {
      throw error
    }
    core.warning(
      `⚠️ ${errors.length} check result(s) belong to a GitHub App that this workflow's token cannot view - continuing without that App metadata`
    )
    return response.data
  }
}

function isCheckSuiteAppMetadataPath(
  path: readonly (number | string)[] | undefined
): boolean {
  return (
    (path?.at(-2) === 'checkSuite' && path.at(-1) === 'app') ||
    (path?.at(-3) === 'checkSuite' &&
      path.at(-2) === 'app' &&
      path.at(-1) === 'databaseId')
  )
}

function missingRequiredStackChecks({
  checks,
  checkResults,
  ignoredChecks,
  requiredChecks
}: {
  readonly checks: PrecheckData['inputs']['checks']
  readonly checkResults: readonly RawCheckResult[]
  readonly ignoredChecks: readonly string[]
  readonly requiredChecks: readonly PrStackRequiredCheck[] | null
}): Extract<CommitCheckEvaluation, {kind: 'missing'}> | null {
  if (requiredChecks === null || requiredChecks.length === 0) return null

  // isRequired describes reported checks; the branch rules also name checks
  // that GitHub has not created yet.
  const latest = latestCheckResults(
    checkResults,
    check =>
      !ignoredChecks.some(ignored => ignored === checkName(check)) &&
      (checks !== 'required' || check.isRequired)
  )
  const missing = requiredChecks.filter(
    expected =>
      !ignoredChecks.includes(expected.context) &&
      !latest.some(
        check =>
          check.isRequired &&
          checkName(check) === expected.context &&
          (expected.appId === null ||
            // Legacy commit statuses do not expose an authoritative App ID.
            (isCheckRun(check) && checkIntegrationId(check) === expected.appId))
      )
  )
  if (missing.length === 0) return null

  const names = missing.map(check =>
    check.appId === null
      ? check.context
      : `${check.context} (GitHub App ${String(check.appId)})`
  )
  const legacyCannotProveApp = missing.some(
    expected =>
      expected.appId !== null &&
      latest.some(
        check =>
          !isCheckRun(check) &&
          check.isRequired &&
          checkName(check) === expected.context
      )
  )
  const message =
    `Required CI checks have not been reported for this pull request: \`${names.join(', ')}\`` +
    (legacyCannotProveApp
      ? '\n\nLegacy commit statuses cannot prove a required GitHub App. Report App-bound checks with the GitHub Checks API.'
      : '')
  core.warning(message)
  return {
    commitStatus: 'MISSING',
    filterChecksResult: {message, status: 'MISSING'},
    kind: 'missing'
  }
}

interface CommitCheckPageSource
  extends Pick<CommitCheckPolicy, 'octokit' | 'repo'>, CommitCheckTarget {
  readonly afterConfirmation: boolean
  readonly commit: PrechecksGraphqlCommitNode['commit']
}

async function loadAllCheckResults(
  source: CommitCheckPageSource,
  rollup: StatusCheckRollup
): Promise<
  | {readonly checkResults: RawCheckResult[]; readonly allPagesHealthy: boolean}
  | typeof INCONSISTENT_CHECK_PAGES
  | typeof UNVERIFIED_BASE
> {
  const checkResults = [...rollup.contexts.nodes]
  let pageInfo = rollup.contexts.pageInfo
  const seenCursors = new Set<string>()
  let expected: ReadonlyMap<string, number> | undefined

  // Only an explicit false proves we reached the last page, even if its checks pass.
  while (pageInfo?.hasNextPage !== false) {
    if (pageInfo?.hasNextPage !== true) {
      throw new Error('The check response did not include valid page info')
    }
    const cursor = pageInfo.endCursor
    if (typeof cursor !== 'string' || cursor === '') {
      throw new Error('The check page has no end cursor')
    }
    if (seenCursors.has(cursor)) {
      throw new Error('The check page cursor did not advance')
    }
    seenCursors.add(cursor)

    const page = await readCommitCheckPage(source, cursor)
    if ('kind' in page) return page
    if (page.statusCheckRollup === null) {
      throw new Error('The paginated check rollup is unavailable')
    }

    expected ??= reportedCheckStateCounts(rollup.contexts)
    const counts = reportedCheckStateCounts(page.statusCheckRollup.contexts)
    if (!isDeepStrictEqual(counts, expected)) return INCONSISTENT_CHECK_PAGES
    checkResults.push(...page.statusCheckRollup.contexts.nodes)
    pageInfo = page.statusCheckRollup.contexts.pageInfo
  }

  if (expected !== undefined || source.afterConfirmation) {
    // An overlapping page can hide a check inserted before its cursor.
    const ids = checkResults.map(requireCheckNodeId)
    if (new Set(ids).size !== ids.length) {
      throw new Error('A check appeared twice while reading CI')
    }
  }
  if (expected === undefined) return {checkResults, allPagesHealthy: true}

  // GitHub reports state counts for the whole connection, but pages are not a
  // snapshot. Mixed counts cannot establish that only unselected checks were unhealthy.
  const observed = new Map<string, number>()
  let allPagesHealthy = checkResults.length !== 0
  for (const check of checkResults) {
    const run = isCheckRun(check)
    const state = run ? (check.conclusion ?? check.status) : checkStatus(check)
    const key = `${run ? 'check' : 'status'}:${String(state)}`
    observed.set(key, (observed.get(key) ?? 0) + 1)
    if (!isHealthyCheckStatus(state)) allPagesHealthy = false
  }
  if (!isDeepStrictEqual(observed, expected)) return INCONSISTENT_CHECK_PAGES
  return {checkResults, allPagesHealthy}
}

function reportedCheckStateCounts(
  contexts: StatusCheckRollup['contexts']
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>()
  for (const [kind, states] of [
    ['check', contexts.checkRunCountsByState],
    ['status', contexts.statusContextCountsByState]
  ] as const) {
    if (states === undefined || states === null) {
      throw new Error('GitHub did not report CI state counts')
    }
    for (const {state, count} of states) {
      const key = `${kind}:${state}`
      if (!Number.isSafeInteger(count) || count < 0 || counts.has(key)) {
        throw new Error('GitHub reported an invalid CI state count')
      }
      counts.set(key, count)
    }
  }
  return new Map([...counts].filter(([, count]) => count > 0))
}

async function readCommitCheckPage(
  {
    octokit,
    pullRequestNumber,
    repo,
    baseRefName,
    commit
  }: CommitCheckPageSource,
  cursor: string | null
): Promise<
  | NonNullable<PrechecksGraphqlContextsPageResult['node']>
  | typeof UNVERIFIED_BASE
> {
  if (commit.id === undefined || commit.id === '') {
    throw new Error('The GraphQL response did not include a commit node ID')
  }

  // isRequired is relative to the pull request's current base, even on a pinned commit.
  const query = `query($commitId:ID!, $cursor:String, $owner:String!, $name:String!, $number:Int!) {
                  repository(owner:$owner, name:$name) {
                    pullRequest(number:$number) { baseRefName }
                  }
                  node(id:$commitId) {
                    ... on Commit {
                      id
                      oid
                      statusCheckRollup {
                        state
                        contexts(first:100, after:$cursor) {
                          checkRunCountsByState { state count }
                          statusContextCountsByState { state count }
                          nodes {
                            ... on CheckRun {
                              ${CHECK_RUN_FIELDS}
                            }
                            ... on StatusContext {
                              ${STATUS_CONTEXT_FIELDS}
                            }
                          }
                          pageInfo {
                            endCursor
                            hasNextPage
                          }
                        }
                      }
                    }
                  }
                }`
  const page = prechecksGraphqlContextsPageResult(
    await graphqlAllowingInaccessibleApps(octokit, query, {
      commitId: commit.id,
      cursor,
      owner: repo.owner,
      name: repo.repo,
      number: pullRequestNumber
    })
  )
  if (!page.node) {
    throw new Error('The paginated commit node is unavailable')
  }
  if (page.node.id !== commit.id || page.node.oid !== commit.oid) {
    throw new Error('The paginated check data belongs to another commit')
  }
  if (page.repository?.pullRequest?.baseRefName !== baseRefName) {
    return UNVERIFIED_BASE
  }
  return page.node
}

// Mixed pages cannot tell us which check failed. When policy names the checks,
// read their current runs and legacy statuses together, on the same commit and PR base.
async function readSelectedCheckResults(
  {
    octokit,
    repo,
    pullRequestNumber,
    baseRefName,
    commit
  }: CommitCheckPageSource,
  checks: CommitCheckPolicy['checks'],
  ignored: readonly string[],
  required: readonly PrStackRequiredCheck[] | null,
  reported: readonly RawCheckResult[]
): Promise<
  RawCheckResult[] | typeof UNVERIFIED_BASE | typeof UNVERIFIED_CHECK_PAGES
> {
  const names = new Set(
    typeof checks !== 'string'
      ? checks
      : checks === 'required'
        ? required?.map(rule => rule.context)
        : []
  )
  // Bound a single request below GitHub's query limit. Never use a partial list.
  if (names.size === 0 || names.size > 20) return UNVERIFIED_CHECK_PAGES

  if (checks === 'required') {
    if (
      typeof baseRefName !== 'string' ||
      ignored.some(name => names.has(name)) ||
      reported.some(
        check => check.isRequired && !names.has(String(checkName(check)))
      )
    ) {
      return UNVERIFIED_CHECK_PAGES
    }
    try {
      const {data: branch} = await octokit.rest.repos.getBranch({
        ...repo,
        branch: baseRefName,
        headers: API_HEADERS
      })
      const policy = await loadPrStackRequiredChecks(octokit, {
        ...repo,
        stableBranch: baseRefName,
        stableSha: branch.commit.sha,
        branch,
        scope: 'named'
      })
      if (!isDeepStrictEqual(policy, required)) return UNVERIFIED_CHECK_PAGES
    } catch (error) {
      core.debug(
        `Could not verify the named check policy: ${legacyApiError(error).message}`
      )
      return UNVERIFIED_CHECK_PAGES
    }
  }

  // Filter runs inside each suite; filtering the suites by check name can omit a suite.
  // Only generated aliases enter the query. Check names are GraphQL variables.
  const entries = [...names].map((name, i) => [`check${i}`, name] as const)
  const fields = entries.map(([key], i) => ({
    status: `s${i}: context(name:$${key}) { ${STATUS_CONTEXT_FIELDS} }`,
    runs: `r${i}: checkRuns(first:100, filterBy:{checkName:$${key}, checkType:ALL}) {
      nodes { ${CHECK_RUN_FIELDS} } pageInfo { hasNextPage }
    }`
  }))
  const query = `query BranchDeploySelectedChecks($commitId:ID!, $owner:String!, $name:String!, $number:Int!,
      ${entries.map(([key]) => `$${key}:String!`).join(', ')}) {
    repository(owner:$owner, name:$name) { pullRequest(number:$number) { baseRefName } }
    node(id:$commitId) { ... on Commit { id oid
      status { ${fields.map(field => field.status).join('\n')} }
      checkSuites(first:100) { pageInfo {hasNextPage} nodes { ${fields.map(field => field.runs).join('\n')} } }
    } }
  }`
  const {repository, node} = prechecksGraphqlSelectedChecksResult(
    await graphqlAllowingInaccessibleApps(octokit, query, {
      owner: repo.owner,
      name: repo.repo,
      number: pullRequestNumber,
      commitId: commit.id,
      ...Object.fromEntries(entries)
    })
  )
  if (repository.pullRequest.baseRefName !== baseRefName) return UNVERIFIED_BASE
  if (
    node.id !== commit.id ||
    node.oid !== commit.oid ||
    node.checkSuites.pageInfo.hasNextPage !== false
  ) {
    return UNVERIFIED_CHECK_PAGES
  }

  const results: RawCheckResult[] = []
  for (const [i, name] of [...names].entries()) {
    const status = node.status === null ? null : node.status[`s${i}`]
    if (status !== null) {
      if (status?.context !== name) return UNVERIFIED_CHECK_PAGES
      results.push(status)
    }
    for (const suite of node.checkSuites.nodes) {
      const runs = suite[`r${i}`]
      if (
        runs?.pageInfo.hasNextPage !== false ||
        runs.nodes.some(run => run.name !== name)
      ) {
        return UNVERIFIED_CHECK_PAGES
      }
      results.push(...runs.nodes)
    }
  }
  return results
}

// A helper function to filter out ignored checks and return the combined status of the remaining checks
// :param checks: the checks input option
// :param checkResults: An array of check results (objects) from the graphql query
// :param ignoredChecks: An array of check names to ignore
// :param required: A boolean to determine if a check being a required check should be considered
// :returns: An object containing a message (if a failure occurs), and a string representing the status of the checks
// example: {message: '...', status: 'SUCCESS'}
// The status will be one of the following: 'SUCCESS', 'FAILURE', 'MISSING'
export function filterChecks(
  checks: 'all' | 'required' | readonly string[],
  checkResults: readonly RawCheckResult[],
  ignoredChecks: readonly string[],
  required: boolean,
  selectedChecks?: Map<string, string>
): {message: string; status: 'FAILURE' | 'MISSING' | 'PENDING' | 'SUCCESS'} {
  checkResults = latestCheckResults(
    checkResults,
    checkSelection(checks, ignoredChecks, required)
  )

  const checksDisplay = typeof checks === 'string' ? checks : checks.join(',')
  core.debug(`filterChecks() - checks: ${checksDisplay}`)
  core.debug(`filterChecks() - ignoredChecks: ${ignoredChecks.join(',')}`)
  core.debug(`filterChecks() - required: ${required}`)

  // If checks is an array (meaning it isn't just `required` or `all`) and it contains items
  const checksProvided = typeof checks !== 'string' && checks.length > 0

  // If a set of values is provided for the `checks` input option, ensure all of them exist in checkResults
  // Example: if `checks` is set to `['test', 'lint', 'build']`, ensure that all of those checks exist in checkResults
  if (checksProvided) {
    const missingChecks = checks.filter(
      ch => !checkResults.some(cr => checkName(cr) === ch)
    )
    if (missingChecks.length > 0) {
      core.warning(
        `the ${COLORS.info}checks${COLORS.reset} input option requires that all of the following checks are passing: ${COLORS.highlight}${checks.join(', ')}${COLORS.reset} - however, the following checks are missing: ${COLORS.highlight}${missingChecks.join(', ')}${COLORS.reset}`
      )

      return {
        message: `The \`checks\` input option requires that all of the following checks are passing: \`${checks.join(',')}\`. However, the following checks are missing: \`${missingChecks.join(',')}\``,
        status: 'MISSING'
      }
    }
  }

  // Filter the checkResults based on user input (checks), ignoring checks, and required flag
  const filteredChecks = checkResults
    .filter(check => {
      if (checksProvided) {
        // check if the `checks` input option explicitly includes the name of the check that was found
        const name = checkName(check)
        const isIncluded = checks.some(checkName => checkName === name)

        if (isIncluded) {
          core.debug(
            `filterChecks() - explicitly including ci check: ${String(name)}`
          )
        } else {
          core.debug(
            `filterChecks() - ${String(name)} is not in the explicit list of checks to include (${checksDisplay})`
          )
        }

        return isIncluded
      }

      // If checks is 'all' or 'required', don't filter by name
      // This means that checks is either 'required' or 'all'
      // filter() expects a boolean to be returned
      return true
    })

    .filter(check => {
      // Filter out ignored checks
      const name = checkName(check)
      const isIgnored = ignoredChecks.some(
        ignoredCheck => ignoredCheck === name
      )
      if (isIgnored) {
        core.debug(`filterChecks() - ignoring ci check: ${String(name)}`)
      }
      // If required is true, only keep checks that are required
      return !isIgnored && (required ? check.isRequired : true)
    })

  if (selectedChecks !== undefined) {
    for (const check of filteredChecks) {
      const id = requireCheckNodeId(check)
      // A status and a check run may have the same name. Their node IDs identify
      // the records, not immutable conclusions or, for a status, its publisher.
      const kind = isCheckRun(check) ? 'check' : 'status'
      selectedChecks.set(id, `${kind}:${String(checkName(check))}`)
    }
  }

  // Determine if all remaining checks are in a healthy state
  const unhealthyChecks = filteredChecks.filter(
    check => !isHealthyCheckStatus(checkStatus(check))
  )

  // If no checks remain after filtering, default to SUCCESS
  if (filteredChecks.length === 0) {
    const message =
      'filterChecks() - after filtering, no checks remain - this will result in a SUCCESS state as it is treated as if no checks are defined'
    core.debug(message)
    return {message: message, status: 'SUCCESS'}
  }

  if (unhealthyChecks.length === 0) {
    return {message: 'all checks passed', status: 'SUCCESS'}
  }

  const pendingStatuses = [null, undefined, 'EXPECTED', 'PENDING']
  const allPending = unhealthyChecks.every(check =>
    pendingStatuses.some(status => status === checkStatus(check))
  )
  return {
    message: allPending
      ? 'one or more checks are pending'
      : 'one or more checks did not pass',
    status: allPending ? 'PENDING' : 'FAILURE'
  }
}

function checkSelection(
  checks: CommitCheckPolicy['checks'],
  ignoredChecks: readonly string[],
  required: boolean
): (check: RawCheckResult) => boolean {
  return check => {
    const name = checkName(check)
    const included =
      typeof checks === 'string' ||
      checks.length === 0 ||
      checks.some(checkName => checkName === name)
    const ignored = ignoredChecks.some(ignoredCheck => ignoredCheck === name)
    return included && !ignored && (!required || check.isRequired)
  }
}

function isCheckRun(check: RawCheckResult): check is CheckRunResult {
  return 'name' in check && typeof check.name === 'string'
}

function checkIdentity(check: RawCheckResult): string {
  if (isCheckRun(check)) {
    return `check:${String(checkIntegrationId(check))}:${check.name}`
  }
  return `status:${String(Reflect.get(check, 'context'))}`
}

function checkIntegrationId(check: CheckRunResult): number | null {
  const databaseId = check.checkSuite?.app?.databaseId
  return typeof databaseId === 'number' && Number.isSafeInteger(databaseId)
    ? databaseId
    : null
}

function validateCheckResult(check: RawCheckResult): void {
  if (typeof check.isRequired !== 'boolean') {
    throw new Error('A check result has an invalid required-check flag')
  }
  if (isCheckRun(check)) {
    if (check.name === '') {
      throw new Error('A check run has an invalid name')
    }
    return
  }
  if (
    !('context' in check) ||
    typeof check.context !== 'string' ||
    check.context === ''
  ) {
    throw new Error('A status context has an invalid name')
  }
}

function checkTimestamp(check: RawCheckResult): number {
  const value = isCheckRun(check)
    ? (check.startedAt ?? check.completedAt)
    : 'updatedAt' in check
      ? (check.updatedAt ?? check.createdAt)
      : undefined
  if (value === undefined || value === null) {
    throw new Error('A duplicate check result is missing its timestamp')
  }
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) {
    throw new Error(`A check result has an invalid timestamp: ${value}`)
  }
  return timestamp
}

function checkDatabaseId(check: RawCheckResult): number | null {
  return isCheckRun(check) ? (check.databaseId ?? null) : null
}

function checkNodeId(check: RawCheckResult): string | undefined {
  return 'id' in check ? check.id : undefined
}

function requireCheckNodeId(check: RawCheckResult): string {
  const id = checkNodeId(check)
  if (typeof id !== 'string' || id === '') {
    throw new Error('A CI check is missing its node ID')
  }
  return id
}

function confirmationRunsNeedingApp(
  reported: readonly RawCheckResult[],
  selected: (check: RawCheckResult) => boolean
): ReadonlySet<CheckRunResult> {
  const runs = reported.filter(isCheckRun)
  const relevant = runs.filter(selected)
  const visible = relevant.filter(run => checkIntegrationId(run) !== null)
  const hidden = relevant.filter(run => checkIntegrationId(run) === null)
  const latest = latestCheckResults(visible, selected).filter(isCheckRun)
  const competingRuns = new Set<CheckRunResult>()
  for (const chosen of [...latest, ...hidden]) {
    const app = checkIntegrationId(chosen)
    const chosenId = chosen.databaseId ?? 0
    for (const run of runs) {
      if (run.name !== chosen.name || run === chosen) continue
      const otherApp = checkIntegrationId(run)
      if (app !== null && otherApp !== null) continue
      // An older optional run cannot supersede the selected one, even if its App
      // is hidden. Identify only the chosen run if both would otherwise be anonymous.
      const id = run.databaseId ?? 0
      if (
        Number.isSafeInteger(id) &&
        id > 0 &&
        Number.isSafeInteger(chosenId) &&
        id < chosenId
      ) {
        if (app === null && otherApp === null) competingRuns.add(chosen)
      } else {
        competingRuns.add(chosen).add(run)
      }
    }
  }
  return competingRuns
}

export function latestCheckResults(
  checkResults: readonly RawCheckResult[],
  participatesInPolicy: (check: RawCheckResult) => boolean
): readonly RawCheckResult[] {
  const latest = new Map<
    string,
    {
      readonly check: RawCheckResult
      readonly checkRun: boolean
      readonly integrationId: number | null
    }
  >()
  for (const check of checkResults) {
    validateCheckResult(check)
    const identity = checkIdentity(check)
    const candidate = {
      check,
      checkRun: isCheckRun(check),
      integrationId: isCheckRun(check) ? checkIntegrationId(check) : null
    }
    const currentEntry = latest.get(identity)
    if (currentEntry === undefined) {
      latest.set(identity, candidate)
      continue
    }
    const current = currentEntry.check

    if (
      currentEntry.checkRun &&
      (currentEntry.integrationId === null ||
        candidate.integrationId === null) &&
      (participatesInPolicy(current) || participatesInPolicy(check))
    ) {
      throw new Error(
        `A duplicate check result is missing its integration identity: ${identity}`
      )
    }

    const currentId = checkDatabaseId(current)
    const candidateId = checkDatabaseId(check)
    if (currentId !== null && candidateId !== null) {
      if (candidateId > currentId) latest.set(identity, candidate)
      if (candidateId !== currentId) continue
    }

    const currentTimestamp = checkTimestamp(current)
    const candidateTimestamp = checkTimestamp(check)
    if (candidateTimestamp > currentTimestamp) {
      latest.set(identity, candidate)
      continue
    }
    if (candidateTimestamp < currentTimestamp) continue

    const currentNodeId = checkNodeId(current)
    const candidateNodeId = checkNodeId(check)
    if (
      currentNodeId === undefined ||
      candidateNodeId === undefined ||
      currentNodeId !== candidateNodeId
    ) {
      throw new Error(`Check ordering is ambiguous for ${identity}`)
    }
  }
  return [...latest.values()].map(entry => entry.check)
}

function checkName(check: RawCheckResult): string | null | undefined {
  const name: string | null | undefined =
    'name' in check ? check.name : undefined
  const context: string | null | undefined =
    'context' in check ? check.context : undefined
  return name ?? context
}

function isHealthyCheckStatus(status: string | null | undefined): boolean {
  return status === 'SUCCESS' || status === 'SKIPPED' || status === 'NEUTRAL'
}

function checkStatus(check: RawCheckResult): string | null | undefined {
  const conclusion: string | null | undefined =
    'conclusion' in check ? check.conclusion : undefined
  const state: string | null | undefined =
    'state' in check ? check.state : undefined
  const status = conclusion ?? state
  const validStatuses = [
    null,
    undefined,
    'ACTION_REQUIRED',
    'CANCELLED',
    'ERROR',
    'EXPECTED',
    'FAILURE',
    'NEUTRAL',
    'PENDING',
    'SKIPPED',
    'STALE',
    'STARTUP_FAILURE',
    'SUCCESS',
    'TIMED_OUT'
  ]
  if (!validStatuses.some(value => value === status)) {
    throw new Error(`A check result has an invalid status: ${String(status)}`)
  }
  return status
}

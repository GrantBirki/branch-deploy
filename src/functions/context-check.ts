import * as core from '../actions-core.ts'
import {saveActionState} from '../action-io.ts'
import type {BranchDeployContext} from '../types.ts'

// Permissions are checked against the workflow actor, while commands come from the comment.
function isCommentAuthor(context: BranchDeployContext): boolean {
  const {comment, sender} = context.payload
  const author =
    typeof comment === 'object' && comment !== null && 'user' in comment
      ? comment.user
      : undefined
  return (
    typeof author === 'object' &&
    author !== null &&
    'id' in author &&
    typeof author.id === 'number' &&
    Number.isSafeInteger(author.id) &&
    author.id > 0 &&
    'login' in author &&
    author.login === context.actor &&
    typeof sender === 'object' &&
    sender !== null &&
    'id' in sender &&
    sender.id === author.id
  )
}

export function contextCheck(context: BranchDeployContext): boolean {
  const issue =
    context.eventName === 'issue_comment' ? context.payload?.issue : undefined
  const pullRequest =
    typeof issue === 'object' && issue !== null && 'pull_request' in issue
      ? issue.pull_request
      : undefined

  // If the context is not valid, return false
  if (
    context.eventName !== 'issue_comment' ||
    pullRequest === null ||
    pullRequest === undefined
  ) {
    saveActionState('bypass', 'true')
    core.warning(
      'This Action can only be run in the context of a pull request comment'
    )
    return false
  }

  if (context.payload.action !== 'created' || !isCommentAuthor(context)) {
    saveActionState('bypass', 'true')
    core.warning(
      'Only new pull request comments from the requesting user can run commands'
    )
    return false
  }

  return true
}

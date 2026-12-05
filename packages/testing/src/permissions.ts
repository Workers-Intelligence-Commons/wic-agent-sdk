// A permissions port whose answers a test chooses.

import {
  type PermissionAnswer,
  type PermissionRequest,
  type PermissionsPort,
  permissionsFromPromise,
} from '@workers-intelligence-commons/harness'

/**
 * Answers every call with `answer`, or with what `answer` returns for it. `requests` keeps every
 * request the port received, in order.
 */
export function fakePermissions(
  answer: PermissionAnswer | ((request: PermissionRequest) => PermissionAnswer) = {
    answer: 'allow',
    decidedBy: 'test',
  },
): PermissionsPort & { requests: PermissionRequest[] } {
  const requests: PermissionRequest[] = []
  const port = permissionsFromPromise({
    check: (request) => {
      requests.push(request)
      return typeof answer === 'function' ? answer(request) : answer
    },
  })
  return { ...port, requests }
}

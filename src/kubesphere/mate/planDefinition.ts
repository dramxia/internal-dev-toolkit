import type { details } from './api'
import { POLICY } from './defaults'
import { serviceMapping } from './mateRequests'
import { resolveReleaseTargets } from './releaseTargets'
import { hash, KsError } from './shared'
import { makeTemplate, requestedChecks, type CheckIntent } from './template'
import type { Draft, Param, Store } from './types'
import { assertRunnable } from './writeGuard'
import { applySettings } from './parameters'
import { helmProfile } from './helmPipeline'

export const canonical = (values: Record<string, string>) =>
  Object.entries(values)
    .filter(([key]) => key !== 'IDT_REQUEST_ID')
    .sort(([a], [b]) => a.localeCompare(b))
export const fingerprint = (values: Record<string, string>, file: string, configuration?: string) =>
  hash(configuration ? [canonical(values), file, configuration] : [canonical(values), file])
const materialize = (params: Param[]) => Object.fromEntries(params.map((p) => [p.name, String(p.value)]))

/** 提交预览和历史复核共用当前参数与发布条件。原始脚本和参数只留在请求内存中。 */
export async function resolveTemplate(
  draft: Draft,
  d: Awaited<ReturnType<typeof details>>,
  intent: CheckIntent | undefined,
  catalog?: Pick<Store, 'services' | 'workloads'>,
  deadline = Date.now() + POLICY.prepareTimeout,
) {
  const { service: s, mode } = draft
  assertRunnable(s)
  const branch = draft.branch.trim()
  const params = d.params
  const selected = intent && requestedChecks(params, intent)
  if (selected?.error) throw new KsError(selected.error, 422)
  const checks = { ...(selected?.checks ?? draft.checks) }
  if (draft.verifyOnly && (draft.requirePin || !draft.expectedCommit || draft.pinAfterMerge ||
      mode !== 'deploy' || !draft.options?.pre || draft.options.test))
    throw new KsError('仅一键预生产允许在运行后核对合并提交', 409)
  const helm = await helmProfile(s, d.file, params, d.jenkins)
  const template = makeTemplate(applySettings(params, draft.settings), d.file, mode, branch, d.mandatory, checks, draft.options, {
    ...draft, requirePin: (draft.expectedCommit !== undefined && !draft.verifyOnly) || draft.requirePin,
  }, helm)
  // 临时选择优先于偏好，提交复核时仍按原始类型和选项拼写核对。
  for (const p of template.params) {
    if (
      (p.name === 'check-code' && draft.options?.sonar !== undefined) ||
      (p.name === 'semgrep-check' && draft.options?.semgrep !== undefined)
    )
      checks[p.name] = p.value
  }
  const values = materialize(template.params)
  // 确认前后即便选中值没变，流水线被重建、参数类型或候选项变化也要重新预览。
  if (mode === 'package' && !draft.buildOnly && branch !== 'release') throw new KsError('生产打包只允许 release 分支', 400)
  const release = template.error ? undefined :
    await resolveReleaseTargets(draft, template, d.file, catalog ?? { services: [], workloads: [] }, deadline)
  const { supportsPin, versionPinned, versionMode, mandatoryScans, armRequested, armRepository } = template
  if (draft.verifyOnly && supportsPin) throw new KsError('锁版模板禁止降级为运行后核对', 409)
  const verifyOnly = !supportsPin && !!(draft.pinAfterMerge || draft.verifyOnly)
  const policy = { ...release, verifyOnly, supportsPin, mandatoryScans, armRequested, armRepository }
  const configuration = await hash([serviceMapping(s), mode, d.uid, params, d.mandatory, policy])
  const signature = await fingerprint(values, d.file, configuration)
  const policySignature = versionPinned
    ? await fingerprint({ ...values, EXPECTED_COMMIT: '' }, d.file, configuration)
    : signature
  return { branch, checks, template, values, configuration, signature, versionPinned, policySignature,
    execution: { ...policy, versionPinned, versionMode, policySignature } }
}

import type { CardRun } from '../mate/deployedBranch'
import type { Deployment } from '../mate/deployments'

export const unknown = '暂时无法确认'
export type Indicator = { value: 'success' | 'failed' | 'running' | 'paused' | 'cancelled' | 'skipped' | 'unverified'; text: string }
const uncertain: Indicator = { value: 'unverified', text: unknown }

export function health(d?: Deployment): Indicator {
  if (!d) return uncertain
  if (d.shortage || d.phase === 'timeout') return { value: 'failed', text: '运行异常' }
  switch (d.phase) {
    case 'scaled': return { value: 'skipped', text: '已停止' }
    case 'paused': return { value: 'paused', text: '已暂停更新' }
    case 'waiting':
    case 'updating': return { value: 'running', text: '正在更新' }
    case 'running':
      if (d.desired && d.ready === d.desired && (d.available ?? d.desired) === d.desired &&
        (d.updated ?? d.desired) === d.desired) return { value: 'success', text: '运行正常' }
  }
  return uncertain
}

type Result = { branch?: string; result: Indicator; at?: number }

// 运行列表可能混有打包、跨环境发布和后续步骤失败。只有这个环境的实际部署能说明部署分支。
export function lastDeployment(run: CardRun | null | undefined, cluster: string): Result {
  if (run === null) return { result: { value: 'skipped', text: '暂无部署记录' } }
  if (!run) return { result: uncertain }
  const deployed = !run.deploymentUnverified && run.deployment?.cluster === cluster ? run.deployment : undefined
  const attempt = !run.invalidEvidence && run.attempt?.cluster === cluster ? run.attempt : undefined
  if (attempt && (!deployed || attempt.at > deployed.at)) {
    const text = { failed: '部署失败', cancelled: '已取消', running: '部署中', paused: '等待审核' }
    return { branch: deployed?.branch, result: { value: attempt.phase, text: text[attempt.phase] }, at: attempt.at }
  }
  if (deployed) {
    const phase = deployed.runPhase
    return {
      branch: deployed.branch, at: deployed.at || deployed.created,
      result: phase === 'failed' ? { value: 'failed', text: '已部署，后续步骤失败' }
        : phase !== 'success' ? { value: 'unverified', text: '已部署，最终结果待确认' }
        : { value: 'success', text: '部署成功' },
    }
  }
  if (!run.deploymentUnverified && !run.invalidEvidence) {
    if (run.outcome === 'image') return { result: { value: 'skipped', text: '仅打包，未部署' } }
    if (run.outcome === 'skipped') return { result: { value: 'skipped', text: '已跳过部署' } }
    if (run.outcome?.published.includes(cluster) && run.phase === 'success')
      return { result: { value: 'success', text: '部署成功' }, at: run.completedAt }
  }
  return { result: uncertain }
}

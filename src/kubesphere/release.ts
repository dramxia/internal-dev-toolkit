import { validate } from './release/checks'
import { field, requireValue, type Binding, type State } from './release/model'
import { displayInfo, inspect, native } from './release/native'
import { checkBinding, lookup, snapshot, transaction } from './release/state'
import { invalidate, prepare, start } from './release/workflow'

export { isServiceBusy, recoverReleases } from './release/state'

function editable(state: State, id: string) {
  requireValue(!state.jobs.some(job => job.bindingId === id && job.phase !== 'done'),
    '该关联正在发布，结束后再修改或删除')
  return lookup(state, id)
}

async function save(input: Binding) {
  const old = input?.id ? await transaction(state => editable(state, input.id)) : undefined
  const { binding } = await validate(input)
  return transaction(state => {
    if (old) {
      checkBinding(state, old)
      const current = editable(state, old.id)
      state.bindings[state.bindings.indexOf(current)] = binding
      invalidate(old.id)
    } else {
      binding.id = crypto.randomUUID()
      state.bindings.push(binding)
    }
    return binding
  })
}

// 只由扩展后台的面板消息入口调用。开始、重试均只接收后台生成的编号。
export async function releaseCommand(ks: string, payload: Record<string, unknown> = {}) {
  switch (ks) {
    case 'release.read':
      return snapshot()
    case 'release.settings': {
      const { confirm } = payload
      requireValue(typeof confirm === 'boolean', '请选择是否需要二次确认')
      return transaction(state => {
        if (state.confirm !== confirm) invalidate()
        state.confirm = confirm
      })
    }
    case 'release.choose': {
      const selected = await native('ksChoose')
      if (selected.cancelled) return null
      const info = await inspect(selected.repoId)
      requireValue(selected.path === info.path, '所选目录已变化，请重新选择')
      return displayInfo(info)
    }
    case 'release.inspect': {
      const repoId = field(payload.repoId, '本机目录')
      const remote = payload.remote === undefined ? undefined : field(payload.remote, '远程名称')
      const target = payload.target === undefined ? undefined : field(payload.target, '目标分支')
      return displayInfo(await inspect(repoId, remote, target))
    }
    case 'release.test':
      return { info: displayInfo((await validate(payload.binding as Binding)).info) }
    case 'release.save':
      return save(payload.binding as Binding)
    case 'release.remove':
      return transaction(state => {
        const binding = editable(state, field(payload.id, '项目关联'))
        state.bindings.splice(state.bindings.indexOf(binding), 1)
        invalidate(binding.id)
      })
    case 'release.prepare':
      return prepare(field(payload.id, '项目关联'))
    case 'release.start':
      requireValue(Object.keys(payload).length === 1, '请只提交确认令牌')
      return start({ token: field(payload.token, '确认令牌') })
    case 'release.retry':
      requireValue(Object.keys(payload).length === 1, '请只提交原任务编号')
      return start({ jobId: field(payload.jobId, '原任务编号') })
    default:
      throw new Error('未知的预发布操作')
  }
}

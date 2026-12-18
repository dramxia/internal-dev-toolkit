import type { Amount, Condition, Configuration, Container, Resources } from '../diagnostics/contract'
import { time } from './shared'

const roles = { app: '业务容器', init: '初始化容器', sidecar: '常驻辅助容器' }
const states = { running: '运行中', waiting: '等待中', terminated: '已退出' }
const checks = { startup: '启动', readiness: '就绪', liveness: '存活' }
const types = { httpGet: 'HTTP 请求', grpc: 'gRPC', exec: '命令', tcpSocket: 'TCP 连接', unknown: '类型未知' }
const answer = (v?: boolean) => v === undefined ? '未知' : v ? '是' : '否'
const amount = (v: Amount) => '处理器 ' + (v.cpu ?? '未知') + ' · 内存 ' + (v.memory ?? '未知')

function Budget({ data }: { data: Resources }) {
  return <div className="ks-files ks-meta">
    <span>声明需求 · {amount(data.declared.requests)}</span>
    <span>声明上限 · {amount(data.declared.limits)}</span>
    <span>已分配 · {amount(data.allocated)}</span>
    <span>生效需求 · {amount(data.effective.requests)}</span>
    <span>生效上限 · {amount(data.effective.limits)}</span>
  </div>
}

function ContainerDetails({ c, template, resources }: { c: Container; template: boolean; resources: boolean }) {
  return <div className="ks-stack ks-meta">
    <strong>{roles[c.role]} · {c.name}</strong>
    {!template && <>
      <p>{c.state ? states[c.state] : '状态未知'} {c.reason} · 已启动 {answer(c.started)} · 就绪 {answer(c.ready)} · 重启 {c.restarts ?? '未知'}</p>
      {c.startedAt && <p>本次启动于 {time(c.startedAt, true)}</p>}
      {c.state === 'terminated' && <p>退出码 {c.exitCode ?? '未知'} · {time(c.finishedAt, true)}</p>}
      {c.lastExit && <p>上次退出 · {c.lastExit.reason ?? '原因未知'} · 退出码 {c.lastExit.code ?? '未知'} · {time(c.lastExit.finishedAt, true)}</p>}
    </>}
    {c.probes.map(p => <p key={p.check}>{checks[p.check]}检查 · {types[p.type]}
      {p.type !== 'exec' && <> · {p.protocol ?? '协议未知'} · 端口 {p.port ?? '未知'}</>}</p>)}
    {!c.probes.length && <p>未读取到健康检查配置</p>}
    {resources && <>
      <p>容器端口 · {c.ports.map(p => [p.name, p.port, p.protocol ?? '协议未知'].filter(Boolean).join(' ')).join('、') || '未知'}</p>
      <p>配置引用 · {c.configMaps.join('、') || '未知'}</p>
      <Budget data={c.resources} />
    </>}
  </div>
}

export function DiagnosticsResources({ data, template = false, resources = true, conditions = [] }: {
  data: Configuration; template?: boolean; resources?: boolean; conditions?: Condition[]
}) {
  return <div className="ks-stack">
    {resources && <>
      <p className="ks-meta">配置版本标记 · {data.configVersion ?? '未知'}<br />重启标记 · {time(data.restartedAt, true)}</p>
      <strong>整个实例的资源预算</strong>
      <Budget data={data.resources} />
      {!template && <p className="ks-meta">
        等待调整 · {conditions.find(c => c.type === 'PodResizePending')?.status ?? '未知'}<br />
        调整中 · {conditions.find(c => c.type === 'PodResizeInProgress')?.status ?? '未知'}
      </p>}
    </>}
    {!data.containers.length && <p className="ks-meta">未读取到容器声明</p>}
    {data.containers.map(c => <ContainerDetails key={c.name} c={c} resources={resources} template={template} />)}
  </div>
}

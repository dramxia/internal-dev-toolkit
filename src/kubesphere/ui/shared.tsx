import type { Display } from '../display/client'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useServices } from './context'
import { POLICY } from '../mate/defaults'
import { phaseText } from '../mate/runstate'
import { pipelineUrl, runUrl, workloadUrl } from '../mate/catalog'
import type { RunControl, RunSummary, Service, Task, Workload } from '../mate/types'

const icons = {
  search: 'M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0m-2.5 5.5L21 21',
  refresh: 'M21 5v5h-5M3 19v-5h5M4 9a8.4 8.4 0 0 1 16-1l1 2M3 14l1 2a8.4 8.4 0 0 0 16-1',
  star: 'm12 3 2.8 5.9 6.6.9-4.8 4.6 1.2 6.5-5.8-3.1-5.8 3.1 1.2-6.5-4.8-4.6 6.6-.9Z',
  close: 'm6 6 12 12M18 6 6 18',
  branch: 'M8 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0m-2 2v10m2 2a2 2 0 1 1-4 0 2 2 0 1 1 4 0m12-14a2 2 0 1 1-4 0 2 2 0 1 1 4 0m-2 2c0 9-12 3-12 10',
  arrow: 'm9 6 6 6-6 6',
  link: 'M9 15l6-6m-4-3 2-2a5 5 0 0 1 7 7l-2 2m-5 5-2 2a5 5 0 0 1-7-7l2-2',
  folder: 'M3 5h6l2 3h10v11H3Z',
  external: 'M14 4h6v6m0-6L10 14m0-9H4v15h15v-6',
  plus: 'M5 12h14M12 5v14',
  copy: 'M9 9h11v12H9Zm6-4V3H4v12h1',
}

export function Icon({ name }: { name: keyof typeof icons }) {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d={icons[name]} /></svg>
}

const states = {
  ...phaseText, pending: '等待中', partial: '部分失败', cancelled: '已取消',
}

export function Status({ value, children }: { value: keyof typeof states; children?: ReactNode }) {
  return <span className="ks-status" data-state={value}>{children || states[value]}</span>
}

export function time(value?: number | null, full = false) {
  if (!value) return '时间未知'
  const date = new Date(value)
  const n = (v: number) => String(v).padStart(2, '0')
  return (full ? date.getFullYear() + '-' : '') + n(date.getMonth() + 1) + '-' + n(date.getDate()) +
    ' ' + n(date.getHours()) + ':' + n(date.getMinutes()) + (full ? ':' + n(date.getSeconds()) : '')
}

export function Busy({ children }: { children: ReactNode }) {
  return <p className="ks-row ks-meta" role="status"><span className="spinner" />{children}</p>
}

export function ErrorNote({ error, retry }: { error?: string; retry?: () => void }) {
  return error ? <div className="ks-note ks-error" role="alert">{error}
    {retry && <button className="ks-text" onClick={retry}>重试</button>}</div> : null
}

export function useAction() {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const locked = useRef(false)
  async function act(label: string, operation: () => Promise<void>) {
    if (locked.current) return
    locked.current = true
    setBusy(label)
    setError('')
    try {
      await operation()
    } catch (e) {
      setError((e as Error).message || '操作失败，请重新核对')
    } finally {
      locked.current = false
      setBusy('')
    }
  }
  return { act, busy, error, clear: () => setError('') }
}

// 读取结果只属于发起查询时的环境和目标。切换环境时立即隐藏旧数据，丢弃迟到的响应。
export function useQuery<T>(key: string, read: (display: Display) => Promise<T>, active = true) {
  const { active: foreground, catalog } = useServices()
  const [revision, setRevision] = useState(0)
  const id = JSON.stringify([key, revision, catalog.accountSubject, catalog.accountEpoch])
  const [result, setResult] = useState<{ id: string; data?: T; error?: string; at?: number }>()
  useEffect(() => {
    if (!key || !active || !foreground) return
    if (result?.id === id && result.at && Date.now() - result.at < POLICY.latestTtl) return
    const controller = new AbortController()
    const signal = controller.signal
    const deadline = Date.now() + POLICY.evidenceTimeout
    void Promise.resolve().then(() => {
      signal.throwIfAborted()
      return read({ signal, catalog, deadline })
    }).then(data => {
      if (!signal.aborted) setResult({ id, data, at: Date.now() })
    }, error => {
      if (!signal.aborted) setResult({ id, error: error?.message || '读取失败' })
    })
    return () => controller.abort()
  }, [id, active, foreground])
  const current = result?.id === id && key ? result : undefined
  return { data: current?.data, error: current?.error, loading: !!key && !current,
    retry: () => setRevision(n => n + 1) }
}

export function Dialog({ title, close, locked, children }: {
  title: string; close: () => void; locked?: boolean; children: ReactNode
}) {
  const { active } = useServices()
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog className="ks-dialog" inert={!active} aria-label={title} ref={ref} onClose={close}
    onCancel={event => { event.preventDefault(); if (!locked) close() }}>
    <div className="ks-row ks-dialog-head">
      <h2>{title}</h2>
      <button type="button" className="utility-close" aria-label="关闭" disabled={locked} onClick={close}><Icon name="close" /></button>
    </div>
    <div className="ks-stack ks-dialog-body">{children}</div>
  </dialog>
}

export function ConsoleLink({ service, run, workload, children }: {
  service?: Service; run?: string; workload?: Workload; children: ReactNode
}) {
  let url: string
  try {
    url = workload ? workloadUrl(workload) : run ? runUrl(service!, run) : pipelineUrl(service!, 'activity')
  } catch {
    return <span>{children}</span>
  }
  return <a className="ks-link" href={url} target="_blank" rel="noopener noreferrer">{children}<Icon name="external" /></a>
}

export function RunRow({ service, run }: { service: Service; run: RunSummary }) {
  return <div className="ks-row ks-wrap ks-meta">
    <ConsoleLink service={service} run={run.runName}>#{run.number || run.runName}</ConsoleLink>
    <Status value={run.phase} />
    {run.stage && <span>{run.stage}</span>}
    <span className="ks-right">{time(run.created)}</span>
    {run.duration != null && <span>{Math.round(run.duration / 1000)} 秒</span>}
  </div>
}

export function serviceName(s: Service) {
  return [s.project, s.projectId, s.pipeline].join(' / ')
}

export function Copy({ text, children }: { text: string; children: ReactNode }) {
  const [result, setResult] = useState('')
  return <div className="ks-row ks-wrap">
    <button className="btn btn-ghost" onClick={async () => {
      try {
        await navigator.clipboard.writeText(text)
        setResult('已复制')
      } catch {
        setResult('复制失败，请手动复制')
      }
    }}><Icon name="copy" />{children}</button>
    {result && <span className="ks-meta" role="status">{result}</span>}
  </div>
}

export const controlNames = { sonar: 'Sonar 代码检查', semgrep: 'Semgrep 安全扫描', arm: 'ARM 镜像' }
export function ChecksSummary({ controls, stages }: { controls?: RunControl[]; stages?: string[] }) {
  const values = controls?.flatMap(c => c.key === 'pre' || c.key === 'test' ? [] :
    [controlNames[c.key] + ' · ' + (c.value === undefined ? '未提供' : c.value ? '开' : '关') +
      (c.choices?.length === 1 ? '（固定）' : '')])
  return <>
    <div className="ks-row ks-wrap ks-meta">{values?.length
      ? values.map(value => <span key={value}>{value}</span>) : '未提供可选检查项'}</div>
    {!!stages?.length && <p className="ks-meta">检查阶段 · {stages.join(' → ')}</p>}
  </>
}

export function useExpired(expires?: number) {
  const [, refresh] = useState(0)
  useEffect(() => {
    if (!expires || !Number.isFinite(expires)) return
    const timer = window.setTimeout(() => refresh(n => n + 1), Math.max(0, expires - Date.now()) + 1)
    return () => clearTimeout(timer)
  }, [expires])
  return !expires || !Number.isFinite(expires) || Date.now() >= expires
}

export const unpinnedWarning = '流水线无法锁定提交。排队时分支可能更新，实际构建和部署的版本可能变化。'
export function packageText(service: Service, number: string, commit: string, images: NonNullable<Task['images']>) {
  return [serviceName(service) + ' #' + number, '提交 ' + commit,
    ...images.map(i => i.ref + (i.digest ? '@' + i.digest : '（仅推送回执，无镜像摘要）'))].join('\n')
}

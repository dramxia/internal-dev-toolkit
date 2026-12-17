import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { pipelineUrl, runUrl, workloadUrl } from '../mate/catalog'
import type { RunSummary, Service, Workload } from '../mate/types'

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
  submitting: '提交中', pending: '等待中', running: '进行中', success: '成功', failed: '失败',
  unverified: '待核验', unknown: '受理不明', queued: '排队中', paused: '已暂停', skipped: '已跳过',
  partial: '部分失败', cancelled: '已取消',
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
export function useQuery<T>(key: string, read: () => Promise<T>, active = true) {
  const [revision, setRevision] = useState(0)
  const id = key + ':' + revision
  const [result, setResult] = useState<{ id: string; data?: T; error?: string }>()
  useEffect(() => {
    if (!key || !active) return
    let stopped = false
    read().then(data => {
      if (!stopped) setResult({ id, data })
    }, error => {
      if (!stopped) setResult({ id, error: error.message || '读取失败' })
    })
    return () => { stopped = true }
  }, [id, active])
  const current = result?.id === id && key ? result : undefined
  return { data: current?.data, error: current?.error, loading: !!key && !current,
    retry: () => setRevision(n => n + 1) }
}

export function Dialog({ title, close, locked, children }: {
  title: string; close: () => void; locked?: boolean; children: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog className="ks-dialog" aria-label={title} ref={ref}
    onCancel={event => { event.preventDefault(); if (!locked) close() }}>
    <div className="ks-row ks-dialog-head">
      <h2>{title}</h2>
      <button type="button" className="utility-close" aria-label="关闭" disabled={locked} onClick={close}><Icon name="close" /></button>
    </div>
    <div className="ks-stack">{children}</div>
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

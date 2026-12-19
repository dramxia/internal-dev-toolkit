import { useId, useLayoutEffect, useRef, useState } from 'react'
import { Icon } from './shared'

type Option = string | { value: string; label: string; keywords?: string; disabled?: boolean }

interface Props {
  label: string
  value: string
  options: Option[]
  onChange: (value: string) => void
  placeholder?: string
  disabled?: boolean
  editable?: boolean
  searchable?: boolean
}

// 短枚举保留系统选择器。长列表区分搜索词和选中值，只有明确选择才改变提交值。
export function SearchSelect({ label, value, options, onChange, placeholder = '请选择', disabled,
  editable, searchable }: Props) {
  const id = useId()
  const [query, setQuery] = useState<string>()
  const [index, setIndex] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  // 列表浮在表单上方，关闭时不挤动鼠标下的按钮。空间不足时向上展开。
  useLayoutEffect(() => {
    const box = list.current
    if (!box) return
    const control = box.parentElement!
    const dialog = box.closest('dialog')
    const viewport = dialog ?? document.getElementById('workspaceMain')
    function place() {
      const rect = control.getBoundingClientRect()
      const top = dialog?.querySelector('.ks-dialog-head')?.getBoundingClientRect().bottom ?? 0
      const bottom = dialog?.querySelector('.ks-footer')?.getBoundingClientRect().top ?? innerHeight
      const above = rect.top - Math.max(0, top) - 8
      const below = Math.min(innerHeight, bottom) - rect.bottom - 8
      const up = below < 156 && above > below
      box!.dataset.up = String(up)
      box!.style.maxHeight = Math.min(216, Math.max(72, up ? above : below)) + 'px'
    }
    place()
    viewport?.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    return () => {
      viewport?.removeEventListener('scroll', place)
      window.removeEventListener('resize', place)
    }
  }, [query !== undefined, disabled])
  const rows = options.map(option => typeof option === 'string' ? { label: option, value: option } : option)
  const selected = rows.find(row => row.value === value)
  const open = !disabled && query !== undefined
  const terms = query?.toLowerCase().trim().split(/\s+/) ?? []
  const matches = open ? rows.filter(row => !row.disabled && terms.every(term =>
    [row.label, row.value, row.keywords].some(text => text?.toLowerCase().includes(term)))) : []
  const current = matches[index]
  function begin() {
    if (open || disabled) return
    setQuery('')
    setIndex(Math.max(0, rows.filter(row => !row.disabled).findIndex(row => row.value === value)))
  }
  function pick(row: typeof selected) {
    if (row) onChange(row.value)
    setQuery(undefined)
  }
  useLayoutEffect(() => {
    if (!open || !current) return
    const box = list.current
    const option = box?.children[index] as HTMLElement | undefined
    if (!box || !option) return
    if (option.offsetTop < box.scrollTop) box.scrollTop = option.offsetTop
    else if (option.offsetTop + option.offsetHeight > box.scrollTop + box.clientHeight)
      box.scrollTop = option.offsetTop + option.offsetHeight - box.clientHeight
  }, [open, index, current?.value])
  if (!editable && !searchable && rows.length <= 8) return <select className="field-input"
    aria-label={label} value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
    {!value && <option value="">{placeholder}</option>}
    {rows.map((row, i) => <option key={i} value={row.value} disabled={row.disabled}>{row.label}</option>)}
  </select>
  return <div className="ks-select">
    <div className="ks-choice-input">
      <input role="combobox" className="field-input" aria-label={label} aria-autocomplete="list"
        aria-expanded={open} aria-controls={open ? id : undefined}
        aria-activedescendant={open && current ? id + '-' + index : undefined}
        disabled={disabled} autoComplete="off" spellCheck={false} placeholder={open ? '输入关键词搜索' : placeholder}
        value={editable ? value : open ? query : selected?.label ?? ''}
        onFocus={e => { begin(); if (editable) e.target.select() }} onClick={begin} onBlur={() => setQuery(undefined)}
        onChange={e => {
          setIndex(0)
          setQuery(e.target.value)
          if (editable) onChange(e.target.value)
        }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            if (!open) begin()
            else setIndex(Math.max(0, Math.min(matches.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1))))
          } else if (open && (e.key === 'Enter' || e.key === 'Escape')) {
            e.preventDefault()
            e.stopPropagation()
            if (e.key === 'Enter' && current) pick(current)
            else setQuery(undefined)
          }
        }} />
      <span aria-hidden="true"><Icon name="arrow" /></span>
    </div>
    {open && <div ref={list} id={id} role="listbox" aria-label={label} className="ks-options">
      {matches.map((row, i) => <div role="option" key={i} id={id + '-' + i}
        aria-selected={row.value === value} data-highlight={index === i}
        onMouseDown={e => e.preventDefault()} onClick={e => { e.preventDefault(); pick(row) }}>{row.label}</div>)}
      {!matches.length && <p className="ks-meta" role="status">{editable ? '将使用输入的分支名' : '没有匹配项，试试其他关键词'}</p>}
    </div>}
  </div>
}

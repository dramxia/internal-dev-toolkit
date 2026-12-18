const root = 'popup.html#service-runs'
let opening = Promise.resolve()

// 仅复用属于当前扩展的运行中心。快速连续点击时先等前一个标签创建完毕。
export function openRunCenter(entryId?: string) {
  return openEntry(root, entryId)
}

export function openWatch(id: string) {
  return openEntry('popup.html#service-watch', id)
}

function openEntry(route: string, entryId?: string) {
  const operation = opening.then(async () => {
    const base = chrome.runtime.getURL(route)
    const url = entryId ? base + '/' + encodeURIComponent(entryId) : base
    const tabs = (await chrome.tabs.query({}).catch(() => [])).filter(t =>
      t.id !== undefined && (t.url === base || t.url?.startsWith(base + '/')))
    const existing = tabs.find(t => t.url === url) ?? tabs.find(t => t.active) ?? tabs[0]
    if (existing?.id !== undefined) {
      try {
        await chrome.tabs.update(existing.id, { active: true, url })
        if (existing.windowId !== undefined)
          await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {})
        return
      } catch {
        // 标签可能恰好被关闭，重新打开原任务。
      }
    }
    await chrome.tabs.create({ url })
  })
  opening = operation.catch(() => {})
  return operation
}

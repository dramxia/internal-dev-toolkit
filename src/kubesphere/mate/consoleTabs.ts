import { ORIGIN } from './defaults'
import { KsError } from './shared'

/** 控制台页面只使用最近的普通浏览器窗口，避免复用其他应用的弹窗。 */
export async function lastNormalWindow() {
  const target = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined)
  return target?.type === 'normal' ? target : undefined
}

/** 前台操作可新开普通窗口。后台核权必须用非活动标签，不能抢焦点或替换助手页面。 */
export async function openConsoleTab(url: string, active = true): Promise<chrome.tabs.Tab> {
  if (url !== ORIGIN && !url.startsWith(ORIGIN + '/')) {
    throw new KsError('请使用已配置的 KubeSphere 控制台地址', 400)
  }
  const target = await lastNormalWindow()
  if (target?.id === undefined) {
    if (!active) throw new KsError('请先打开普通 Chrome 窗口，再核对流水线运行权限', 403)
    const created = await chrome.windows.create({ type: 'normal', focused: true, url })
    const tab = created?.tabs?.[0]
    if (!tab) throw new KsError('无法获取新打开的 KubeSphere 控制台标签页')
    return tab
  }
  const tab = await chrome.tabs.create({ windowId: target.id, url, active })
  if (active && !target.focused) {
    await chrome.windows.update(target.id, {
      focused: true,
      ...(target.state === 'minimized' && { state: 'normal' }),
    })
  }
  return tab
}

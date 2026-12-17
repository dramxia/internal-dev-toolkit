// 用户点击批次完成通知时直接打开运行记录，不更改工具箱的侧边栏入口。
export async function openRunCenter() {
  await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html#service-runs') })
}

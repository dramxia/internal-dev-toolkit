'use strict'

const { spawnSync } = require('node:child_process')
const { readdirSync } = require('node:fs')
const path = require('node:path')

// 保留已有专项前缀。新文件名用 e2e、native 或 browser 标明专项，其余加入日常测试。
function group(name) {
  const parts = name.slice(0, -'.test.js'.length).split('-')
  if (/^ks-(07-|flow)/.test(name) || parts.includes('e2e')) return 'e2e'
  if (name.startsWith('ks-native') || parts.includes('native')) return 'native'
  if (/^ks-(03-|ui|loader)/.test(name) || parts.includes('browser')) return 'browser'
  return 'platform'
}

const suite = process.argv[2]
const files = readdirSync('tests', { recursive: true })
  .filter(file => {
    const name = path.basename(file)
    return /^ks-.*\.test\.js$/.test(name) && group(name) === suite
  })
  .sort()
  .map(name => path.join('tests', name))
if (!files.length) throw new Error(`找不到 KubeSphere 测试组 ${suite}`)

console.log(files.join('\n'))
const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], { stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1

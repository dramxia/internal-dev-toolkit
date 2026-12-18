const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const root = path.resolve(__dirname, '..')

test('C1 仅在内存执行构建辅助函数，校验清单、专用脚本、Chrome 116 及生产 JSX 参数', () => {
  const source = fs.readFileSync(path.join(root, 'scripts/build.js'), 'utf8')
  const output = new Map()
  let options
  const context = {
    __dirname: path.join(root, 'scripts'),
    require(name) {
      if (name === 'path') return path
      if (name === 'fs') return { writeFileSync: (file, data) => output.set(path.relative(root, file), data) }
      if (name === 'esbuild')
        return {
          buildSync(args) {
            options = args
            return { outputFiles: [{ text: 'ok' }] }
          },
        }
      if (name === path.join(root, 'src/common/projects.js')) return {}
      assert.fail(name)
    },
    console: { log() {} },
  }
  const definitions = source.slice(0, source.indexOf('\nensureDir(dist);'))
  vm.runInNewContext(definitions + '\ngenerateManifest(); buildServices("panel.tsx")', context)
  assert.equal(output.size, 2)
  assert.equal(output.get('manifest.json'), output.get('dist/manifest.json'))
  const manifest = JSON.parse(output.get('manifest.json'))
  assert.equal(manifest.minimum_chrome_version, '116')
  for (const name of ['alarms', 'notifications', 'sidePanel', 'nativeMessaging', 'webNavigation'])
    assert.ok(manifest.permissions.includes(name))
  const sessions = manifest.content_scripts.filter((s) => s.js.includes('ks-session.js'))
  assert.equal(sessions.length, 1)
  assert.deepEqual(sessions[0].matches, ['https://kubesphere.hwzxs.com/*'])
  assert.equal(sessions[0].all_frames, undefined)
  assert.equal(options.format, 'iife')
  assert.equal(options.target, 'chrome116')
  assert.equal(options.write, false)
  assert.equal(options.minify, true)
  assert.equal(options.legalComments, 'inline')
  assert.equal(options.jsx, 'automatic')
  assert.equal(options.define['process.env.NODE_ENV'], '"production"')
  assert.match(source, /writeGenerated\('ks-session\.js', buildServices\('session\.ts'\)\)/)
  assert.match(source, /writeGenerated\('services\.js', buildServices\('panel\.tsx'\)\)/)
  assert.match(source, /bundle\(backgroundFiles,[^;]*'\\n;\\n' \+ buildServices\('background\.ts'\)/)
  assert.match(source, /popupStyles = \[[^\]]*'services'/)
  const popupFiles = vm.runInNewContext('popupFiles', context)
  assert.ok(popupFiles.includes('src/popup/service-loader.js'))
  assert.ok(popupFiles.indexOf('src/popup/service-loader.js') < popupFiles.indexOf('src/popup/index.js'))
  assert.equal(popupFiles.some(file => file.startsWith('src/kubesphere/')), false)
})

'use strict'
// 仅替换本机 Git 端口。使用真实一键确认、声明占用、批次交接与分区存储，沿用 02 离线平台。
const assert = require('node:assert/strict')
const vm = require('node:vm')
const path = require('node:path')
const { webcrypto } = require('node:crypto')
const { buildSync } = require('esbuild')
const { target, expected, serviceId, eventually } = require('./ks-02-fixture')

let code
function workflow(f) {
  code ??= buildSync({
    stdin: {
      contents: [
        "export { prepare, start } from './release/workflow'",
        "export { snapshot } from './release/state'",
        "export { changeRelease, changeMate } from './mate/storage'",
      ].join('\n'),
      resolveDir: path.resolve(__dirname, '../src/kubesphere'),
    },
    bundle: true, write: false, format: 'iife', globalName: 'release', target: 'chrome116',
  }).outputFiles[0].text
  const chrome = { ...f.chrome, runtime: { ...f.chrome.runtime, connectNative() {
    let receive
    return {
      onDisconnect: { addListener() {} }, onMessage: { addListener(fn) { receive = fn } }, disconnect() {},
      postMessage({ action, id, commit, info, target: branch }) {
        const reply = {
          ksInspect: { info: {
            repoId: 'fixture', path: '/fixture', host: target.host, repository: target.repository,
            remote: 'origin', remotes: ['origin'], branches: ['feature', branch], branch: 'feature',
            target: branch, head: 'b'.repeat(40), targetHead: 'c'.repeat(40), indexTree: 'd'.repeat(40),
            staged: 0, unstaged: 0, untracked: 0, ahead: 0,
          } },
          ksCommit: { info }, ksMerge: { commit: expected, skipped: false }, ksVerify: { verified: commit === expected },
        }[action]
        assert.ok(reply, action)
        receive(structuredClone({ ok: true, id, ...reply }))
      },
    }
  } } }
  return vm.runInNewContext(code + '\nrelease', {
    chrome, crypto: webcrypto, fetch: f.server.fetch.bind(f.server), structuredClone, URL, AbortSignal,
    TextEncoder, TextDecoder, DOMException, setTimeout, clearTimeout, console,
    InternalDevToolkit: { componentInspectorBackground: { readyNativeHost: async () => 'offline' } },
  })
}

async function oneClick(f) {
  const app = workflow(f)
  await app.changeRelease(state => state.bindings.push({
    id: 'fixture', name: '接口服务', revision: 1, confirm: 'always', serviceId, target: target.branch,
    host: target.host, repository: target.repository, path: '/fixture', repoId: 'fixture', remote: 'origin',
  }))
  const { accountSubject: subject, accountEpoch: epoch } = f.data.mate
  const { token, confirm } = await app.prepare('fixture', { subject, epoch })
  assert.equal(confirm, true)
  const { jobId } = await app.start({ token }, { subject, epoch })
  await eventually(() => f.data.mate.batches[0]?.releaseJobId === jobId || f.data.ksRelease.jobs[0]?.finished)
  const batch = f.data.mate.batches[0]
  assert.equal(batch?.releaseJobId, jobId, f.data.ksRelease.jobs[0]?.error)
  return batch.id
}

async function deploy(f) {
  const { token, items } = await f.ok('preview', { ids: [serviceId], branch: target.branch, target: 'pre',
    expectedCommits: { [serviceId]: expected } })
  assert.ok(token, items[0].error)
  return (await f.ok('submit', { token })).batchId
}

async function verifyCandidate(f, pack) {
  const { items: [item] } = await f.ok('preview', pack)
  assert.equal(item.candidateStatus, 'unverified')
  const expectedRun = item.candidateRun
  const { run } = await f.ok('packageHistory', { id: serviceId, runName: expectedRun.runName,
    expectedRun, expectedSignature: item.signature, expectedCommit: item.expectedCommit, checks: pack.checks })
  return run
}

module.exports = { workflow, oneClick, deploy, verifyCandidate }

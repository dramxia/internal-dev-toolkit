'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { Server, fixture, project, expected, serviceId, otherId, eventually } = require('./ks-02-fixture')
const deploy = { ids: [serviceId], target: 'pre', branch: 'develop' }
const pack = { ...deploy, target: 'package', branch: 'release' }
const logs = s => s.requests.filter(r => r.path.endsWith('/log/')).length
const original = s => s.runs.find(r => r.metadata.namespace === project)

async function online(s) {
  const f = await fixture(s)
  await f.ok('sync')
  return f
}
async function submit(f, payload) {
  const { token } = await f.ok('preview', payload)
  assert.ok(token)
  return f.ok('submit', { token })
}
function duplicate(s, x, create = s.run.bind(s)) {
  const y = create(project, x.spec.parameters)
  y.metadata.annotations = structuredClone(x.metadata.annotations)
  y.spec.parameters.find(p => p.name === 'IDT_REQUEST_ID').value = randomUUID()
  assert.notEqual(y.metadata.uid, x.metadata.uid)
  assert.notEqual(y.metadata.name, x.metadata.name)
  assert.equal(s.number(y), s.number(x))
  return y
}
function sameNumberOnCreate(s) {
  const create = s.run.bind(s)
  const log = s.log.bind(s)
  s.run = (...args) => {
    const x = create(...args)
    const y = duplicate(s, x, create)
    s.log = r => log(r).replace(expected, r === y ? 'e'.repeat(40) : expected)
    return x
  }
}
for (const payload of [deploy, pack]) {
  test('S04 ' + payload.target + ' 同项目同流水线不同运行重号，零日志、零错误提交、零复用', async () => {
    const s = new Server()
    s.pageSize = 1
    sameNumberOnCreate(s)
    const f = await online(s)
    await submit(f, payload)
    const t = await f.done()
    assert.equal(t.phase, 'unverified')
    assert.equal(t.run.runName, 'run-1')
    assert.equal(t.checkedOutCommit, undefined)
    assert.equal(t.image, undefined)
    assert.equal(t.images, undefined)
    assert.match([...f.notices.values()][0].title, /待核验/)
    const [item] = (await f.ok('preview', payload)).items
    assert.equal(item.candidateRun, undefined)
    assert.equal(item.reusable, undefined)
    assert.equal(logs(s), 0)
    assert.equal(s.posts.length, 1)
  })

  test('S04 ' + payload.target + ' 读取日志时新增同号运行，不能采纳已返回的提交或镜像', async () => {
    const s = new Server()
    const log = s.log.bind(s)
    s.log = x => {
      duplicate(s, x)
      return log(x).replace(expected, 'e'.repeat(40))
    }
    const f = await online(s)
    await submit(f, payload)
    const t = await f.done()
    assert.deepEqual([t.phase, t.checkedOutCommit, t.image, t.images], ['unverified', undefined, undefined, undefined])
    assert.equal(logs(s), 1)
    assert.equal(s.posts.length, 1)
  })
}

test('S04 查包指定原运行、完整身份及签名，末页重号不能交接，仅其他项目同号可以核实', async () => {
  const s = new Server().seedPackages()
  const x = original(s)
  const y = duplicate(s, x)
  const log = s.log.bind(s)
  s.log = r => log(r).replace(expected, r === y ? 'd'.repeat(40) : expected)
  const f = await online(s)
  const { runs, signature } = await f.ok('packageHistory', { id: serviceId })
  const old = runs.find(r => r.runName === x.metadata.name)
  assert.equal(old.match, 'exact')
  assert.equal(old.uid, x.metadata.uid)
  assert.ok(signature)
  s.pageSize = 1
  s.runs.reverse()
  s.allowed = false
  const detail = { id: serviceId, runName: old.runName, expectedRun: old, expectedSignature: signature }
  for (const request of [detail, { id: serviceId, runName: old.runName }]) {
    const { run } = await f.ok('packageHistory', request)
    assert.equal(run.verification.status, 'unavailable')
    assert.match(run.verification.missingEvidence.join(), /构建编号/)
    assert.equal(run.verification.checkedOutCommit, null)
    assert.equal(logs(s), 0)
  }
  s.runs.splice(s.runs.indexOf(y), 1)
  assert.equal(s.number(s.runs[0]), s.number(s.runs[1]))
  const good = await f.ok('packageHistory', detail)
  assert.equal(good.run.verification.status, 'complete')
  assert.equal(good.run.verification.checkedOutCommit, expected)
  assert.equal(logs(s), 1)
  assert.equal(s.posts.length, 0)
})

test('S04 取日志前后分别核对整份历史，缺号、重复、缺页、总数漂移或主体被替换都要停止', async () => {
  for (const after of [false, true]) for (const mode of ['number', 'duplicate', 'empty', 'total', 'owner', 'absent', 'denied']) {
    const s = new Server().seedPackages()
    const x = original(s)
    s.pageSize = 1
    s.run(project, [])
    const fetch = s.fetch.bind(s)
    s.fetch = async (url, ...args) => {
      const u = new URL(url)
      const response = await fetch(url, ...args)
      if (!u.pathname.endsWith('/pipelineruns') || !!logs(s) !== after || u.searchParams.get('page') !== '2')
        return response
      const page = await response.json()
      if (mode === 'number') page.items[0].metadata.annotations = {}
      if (mode === 'duplicate') page.items = [original(s)]
      if (mode === 'empty') page.items = []
      if (mode === 'total') page.totalItems++
      if (mode === 'owner') page.items[0].metadata.uid = randomUUID()
      if (mode === 'absent') {
        page.items[0].metadata.name = 'different'
        page.items[0].metadata.uid = randomUUID()
        page.items[0].metadata.annotations['devops.kubesphere.io/jenkins-pipelinerun-id'] = '77'
      }
      return Response.json(page, { status: mode === 'denied' ? 403 : 200 })
    }
    const f = await online(s)
    const { run } = await f.ok('packageHistory', { id: serviceId, runName: x.metadata.name })
    assert.equal(run.verification.status, 'unavailable', mode)
    assert.equal(run.verification.checkedOutCommit, null)
    assert.match(run.verification.missingEvidence.join(), mode === 'denied' ? /无权/ : /编号|分页/)
    assert.equal(logs(s), Number(after))
    assert.equal(s.posts.length, 0)
  }
})

test('S04 等待实例时出现重号，旧日志不再用于判成功，未受影响的其他项目继续完成', async () => {
  const s = Object.assign(new Server(), { rolling: true })
  const f = await online(s)
  await submit(f, { ...deploy, ids: [serviceId, otherId] })
  const tasks = () => f.data.mate.batches[0].tasks
  await eventually(() => tasks().every(t => t.readinessUntil))
  assert.equal(logs(s), 2)
  duplicate(s, original(s))
  s.rolling = false
  await f.ok('poll')
  await f.done()
  assert.deepEqual(Array.from(tasks(), t => t.phase), ['unverified', 'success'])
  assert.equal(tasks()[0].checkedOutCommit, undefined)
  assert.equal(logs(s), 2)
  assert.equal(s.posts.length, 2)
})

test('S04 在途运行的编号也被尾页旧记录占用，不能签发复用票', async () => {
  const s = Object.assign(new Server(), { phase: 'Running', pageSize: 1 })
  const f = await online(s)
  await submit(f, deploy)
  await eventually(() => f.first().lastCheckedAt)
  duplicate(s, original(s)).status.phase = 'Succeeded'
  s.runs.reverse()
  const g = await online(s)
  const result = await g.ok('preview', deploy)
  assert.equal(result.token, '')
  assert.equal(result.items[0].duplicate, undefined)
  assert.equal(logs(s), 0)
  assert.equal(s.posts.length, 1)
})

test('S04 无总数按空页结束，首尾各核实完整列表，短页后追加重号不能交接', async () => {
  for (const conflict of [false, true]) {
    const s = new Server().seedPackages()
    const x = original(s)
    s.pageSize = 1
    if (conflict) {
      duplicate(s, x)
      s.runs.reverse()
    }
    const fetch = s.fetch.bind(s)
    s.fetch = async (url, ...args) => {
      const reply = await fetch(url, ...args)
      if (!new URL(url).pathname.endsWith('/pipelineruns')) return reply
      const { items } = await reply.json()
      return Response.json({ items })
    }
    const f = await online(s)
    const { run } = await f.ok('packageHistory', { id: serviceId, runName: x.metadata.name })
    assert.equal(run.verification.status, conflict ? 'unavailable' : 'complete')
    const pages = s.requests.filter(r => r.path.endsWith('/pipelineruns')).map(r => r.page)
    assert.deepEqual(pages, conflict ? ['1', '2'] : ['1', '2', '1', '2'])
    assert.equal(logs(s), Number(!conflict))
  }
})

test('S04 翻历史沿用同一截止时间，超时后停止翻页和读取日志', async () => {
  const s = new Server().seedPackages()
  s.pageSize = 1
  s.run(project, [])
  const fetch = s.fetch.bind(s)
  s.fetch = async (url, ...args) => {
    const reply = await fetch(url, ...args)
    if (new URL(url).pathname.endsWith('/pipelineruns')) f.release.offset += 36_000
    return reply
  }
  const f = await online(s)
  const { run } = await f.ok('packageHistory', { id: serviceId, runName: 'run-1' })
  assert.equal(run.verification.status, 'unavailable')
  assert.match(run.verification.missingEvidence.join(), /超时/)
  assert.equal(s.requests.filter(r => r.path.endsWith('/pipelineruns')).length, 1)
  assert.equal(logs(s), 0)
})

test('S04 丢回执后按请求号自动回查和手工关联都不认领重号运行，修正后可核实原请求', async () => {
  const s = Object.assign(new Server(), { dropReply: true })
  sameNumberOnCreate(s)
  const f = await online(s)
  const { batchId } = await submit(f, deploy)
  await eventually(() => f.first().checkFailures)
  assert.equal(f.first().run, undefined)
  const args = { batchId, id: serviceId, runName: 'run-1' }
  assert.equal((await f.send('resolve', args)).ok, false)
  assert.equal(f.first().run, undefined)
  assert.equal(logs(s), 0)
  s.runs.shift()
  await f.ok('resolve', args)
  await f.ok('poll')
  assert.equal((await f.done()).phase, 'success')
  assert.equal(logs(s), 1)
  assert.equal(s.posts.length, 1)
})

const assert = require('node:assert/strict')
const test = require('node:test')
const vm = require('node:vm')
const { readFileSync } = require('node:fs')
const code = readFileSync(require.resolve('../devtools/service-routes.js'), 'utf8')
const common = { host: 'api.invalid:443', method: 'GET', system: '教务', environment: 'test',
  serviceId: 'cluster:school:student', basis: '离线路由审查单', reviewedAt: '2026-12-18' }
function routes(rules) {
  return vm.runInNewContext((rules ? code.replace('const reviewed = [];', 'const reviewed = ' + JSON.stringify(rules) + ';') : code) +
    '\nIDTServiceRoutes', { URL })
}
const sample = routes([
  { ...common, template: '/student/**' },
  { ...common, template: '/student/:id' },
  { ...common, template: '/student/stats', serviceId: 'cluster:admin:stats' },
  { ...common, template: '/student/:id/score', rewrite: '/v1/score/:id' },
  { ...common, template: '/student/:id', method: 'POST', serviceId: 'cluster:school:update' },
  { ...common, template: '/student/:id', host: 'api.invalid:9000', environment: 'pre' },
  { ...common, template: '/split/:id' },
  { ...common, template: '/split/:id', serviceId: 'cluster:other:student' },
  { ...common, template: '/eq/:a/code' },
  { ...common, template: '/eq/:b/code', environment: 'prod' },
])
const base = 'https://api.invalid'
const cases = [
  ['动态标识、查询与片段', base + '/student/secret123?token=private#fragment', 'GET', '/student/:id', 'candidate'],
  ['具体路径优先', base + '/student/stats', 'GET', '/student/stats', 'candidate', 'cluster:admin:stats'],
  ['前缀按段', base + '/student/secret123/details', 'GET', '/student/**', 'candidate'],
  ['相似名称不命中', base + '/student-admin', 'GET', '', 'unmapped'],
  ['不同端口', base + ':9000/student/secret123', 'GET', '/student/:id', 'candidate', null, 'pre'],
  ['不同方法', base + '/student/secret123', 'POST', '/student/:id', 'candidate', 'cluster:school:update'],
  ['重写', base + '/student/secret123/score', 'GET', '/student/:id/score', 'candidate'],
  ['同名分流', base + '/split/secret123', 'GET', '/split/:id', 'ambiguous'],
  ['等价规则', base + '/eq/secret123/code', 'GET', '/eq/:a/code | /eq/:b/code', 'ambiguous'],
  ['未知代理', 'http://localhost:5173/student/secret123', 'GET', '', 'proxy'],
  ['伪造主机', base + '.example/student/secret123', 'GET', '', 'unmapped'],
  ['编码斜杠', base + '/student/secret123%2Fscore', 'GET', '', 'unmapped'],
  ['拒绝凭据', 'https://private:secret123@api.invalid/student/stats', 'GET', '', 'unmapped'],
  ['路径需选择系统和环境', '/student/secret123?token=private', 'GET', '', 'choose'],
  ['拒绝路径回退', base + '/other/../student/stats', 'GET', '', 'unmapped'],
  ['端口按协议补全', 'http://api.invalid/student/stats', 'GET', '', 'unmapped'],
]
for (const [name, input, method, template, reason, service, env] of cases) {
  test('路由 · ' + name, () => {
    const match = sample.paste(input, method)
    assert.equal(match.template, template)
    assert.equal(match.reason, reason)
    assert.doesNotMatch(JSON.stringify(match), /private|secret123|fragment|token=/)
    if (service) assert.equal(match.candidates[0].serviceId, service)
    if (env) assert.equal(match.candidates[0].environment, env)
    if (name === '重写') assert.equal(match.candidates[0].rewrite, '/v1/score/:id')
    if (reason === 'ambiguous') assert.equal(match.candidates.length, 2)
    if (template) assert.deepEqual(sample.candidates(match.host, method, template), match)
  })
}
test('样本只存在于离线进程，粘贴路径只匹配手选的系统和环境', () => {
  assert.equal(routes().paste(base + '/student/stats', 'GET').candidates.length, 0)
  assert.equal(sample.paste('/student/stats', 'GET', '教务', 'pre').candidates[0].environment, 'pre')
  assert.equal(sample.paste('/student/stats', 'GET', '其他', 'pre').candidates.length, 0)
})

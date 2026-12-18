'use strict'

// 只在测试进程内组合已提交的分区。保留底层引用，使旧测试可以模拟用户数据变化。
// structuredClone(view) 同时携带真实物理键，重启走分区路径，单独 {mate, ksRelease} 走迁移路径。
function partKey(raw, name) {
  return 'ks.' + name + (raw['ks.schema']?.alternate.includes(name) ? '.next' : '')
}

function aggregate(raw) {
  if (!raw['ks.schema']) return { mate: raw.mate, ksRelease: raw.ksRelease }
  const get = name => raw[partKey(raw, name)]
  const ordered = name => {
    const rows = new Map([...get(name + '.active'), ...get(name + '.history')].map(row => [row.id, row]))
    return get(name + '.order').map(([id]) => rows.get(id))
  }
  const { services, inactiveServices, owner, ...catalog } = get('catalog')
  const { flags, ...preferences } = get('preferences')
  const saved = new Map(flags.map(row => [row.id, row]))
  const restore = row => ({ ...row, favorite: false, lastUsed: 0, ...saved.get(row.id) })
  const mate = { ...catalog, ...preferences, services: services.map(restore),
    inactiveServices: inactiveServices?.map(restore), batches: ordered('batches'), releaseJobIds: get('ids') }
  const connection = get('connection')
  for (const key of Object.keys(connection)) {
    Object.defineProperty(mate, key, {
      enumerable: true, get: () => connection[key], set: value => { connection[key] = value },
    })
  }
  return { mate, ksRelease: { ...get('bindings'), jobs: ordered('jobs') } }
}

function memoryStorage(seed = {}, hooks = {}) {
  const raw = seed.disk ?? seed
  const data = { disk: raw, get mate() { return aggregate(raw).mate }, get ksRelease() { return aggregate(raw).ksRelease } }
  const reads = [], writes = [], removals = []
  const counts = {}
  function reset() {
    reads.length = writes.length = removals.length = 0
    for (const key of Object.keys(counts)) delete counts[key]
  }
  const local = {
    async get(request) {
      const keys = request == null ? Object.keys(raw) : [request].flat()
      reads.push(keys)
      const values = Object.fromEntries(keys.filter(k => Object.hasOwn(raw, k)).map(k => [k, raw[k]]))
      await hooks.read?.(values, raw)
      return structuredClone(values)
    },
    async set(input) {
      const patch = JSON.parse(JSON.stringify(input))
      const keys = Object.keys(patch)
      writes.push(keys)
      for (const k of keys) {
        const name = k.replace(/\.next$/, '')
        counts[name] = (counts[name] || 0) + 1
      }
      await hooks.set?.(patch, raw)
      const next = { ...raw, ...patch }
      const visible = keys.some(k => k === 'ks.schema' ||
        (raw['ks.schema'] && partKey(raw, k.slice(3).replace(/\.next$/, '')) === k))
      if (hooks.commit && visible) await hooks.commit(aggregate(next))
      const changes = Object.fromEntries(keys.map(k => [k, { oldValue: raw[k], newValue: patch[k] }]))
      Object.assign(raw, patch)
      hooks.changed?.(structuredClone(changes), 'local')
    },
    async remove(keys) {
      const list = [keys].flat()
      removals.push(list)
      await hooks.remove?.(list, raw)
      const changes = {}
      for (const k of list) {
        if (Object.hasOwn(raw, k)) changes[k] = { oldValue: raw[k] }
        delete raw[k]
      }
      if (Object.keys(changes).length) hooks.changed?.(structuredClone(changes), 'local')
    },
  }
  return { raw, data, local, reads, writes, removals, counts, reset }
}

module.exports = { aggregate, memoryStorage, partKey }

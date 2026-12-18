/* 同一份代码用于开发者工具、原页面的隔离环境、后台和侧栏。仅维护者随代码审核后登记。
   每条规则填写 host（含端口）、method、template（按段，:name 占一段，末尾 /** 表示前缀）、
   system、environment、serviceId（完整目录键）、basis、reviewedAt，可选 rewrite（重写模板）。
   不从页面、模拟规则、登录地址、服务别名或用户输入生成规则。示例只在离线测试里。 */
(() => {
  'use strict';
  const reviewed = [];
  const methods = /^(GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS)$/;
  const proxy = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1\]|[^:]+\.localhost):/;
  const authority = u => u.hostname + ':' + (u.port || (u.protocol === 'https:' ? '443' : '80'));
  const hostOk = host => {
    if (typeof host !== 'string' || host.length > 260 || !/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\]):[1-9]\d{0,4}$/.test(host)) return false;
    try { return authority(new URL('https://' + host)) === host; } catch { return false; }
  };
  const safeTemplate = t => typeof t === 'string' && t.length <= 300 &&
    /^(?:\/(?:[a-zA-Z0-9._~-]+|:[a-zA-Z][a-zA-Z0-9_]*))+(?:\/\*\*)?$/.test(t) &&
    !t.split('/').some(part => part === '.' || part === '..');
  const rules = reviewed.filter(r => hostOk(r.host) && methods.test(r.method) && safeTemplate(r.template) &&
    ['test', 'pre', 'prod'].includes(r.environment) && /^[\w.-]+:[\w.-]+:[\w.-]+$/.test(r.serviceId) &&
    r.system && r.basis && Number.isFinite(Date.parse(r.reviewedAt)) && (!r.rewrite || safeTemplate(r.rewrite)));

  function rank(template, parts) {
    const pattern = template.slice(1).split('/');
    const prefix = pattern.at(-1) === '**';
    if (prefix) pattern.pop();
    if (parts.length < pattern.length || (!prefix && parts.length !== pattern.length)) return 0;
    if (!pattern.every((part, i) => part.startsWith(':') || part === parts[i])) return 0;
    return pattern.filter(p => !p.startsWith(':')).length * 1000 + pattern.length * 2 + Number(!prefix);
  }

  function result(host, method, rows, choose = false) {
    const candidates = rows.map(({ system, environment, serviceId, template, basis, reviewedAt, rewrite }) =>
      ({ system, environment, serviceId, template, basis, reviewedAt, ...(rewrite ? { rewrite } : {}) }));
    const template = [...new Set(rows.map(r => r.template))].sort().join(' | ');
    const reason = choose ? 'choose' : proxy.test(host) ? 'proxy' :
      !rows.length ? 'unmapped' : rows.length > 1 ? 'ambiguous' : 'candidate';
    return { host, method, template, candidates, reason };
  }

  function paste(input, method = '', system, environment) {
    const text = String(input).trim().split(/[?#]/, 1)[0];
    const pathOnly = text.startsWith('/') && !text.startsWith('//');
    if ((!pathOnly && !/^https?:\/\/[^/]/i.test(text)) || /[\s\\\x00-\x1f]/.test(text) ||
        (method && !methods.test(method))) return result('', '', []);
    let url;
    try { url = new URL(text, 'https://invalid.invalid'); } catch { return result('', '', []); }
    const host = pathOnly ? '' : authority(url);
    if (url.username || url.password || (!pathOnly && !hostOk(host))) return result('', '', []);
    if (pathOnly && (!system || !environment)) return result('', method, [], true);
    // 不把编码分隔符、路径回退或重复斜杠当作同一条网关路径。
    if (/\/{2}|%(?:2f|5c|25|2e)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(text.replace(/^https?:\/\//i, '')))
      return result(host, method, []);
    const parts = url.pathname.slice(1).split('/');
    if (parts.some(p => !p)) return result(host, method, []);
    const groups = new Map();
    for (const rule of rules) {
      if (pathOnly ? rule.system !== system || rule.environment !== environment : rule.host !== host) continue;
      if (method && rule.method !== method) continue;
      const score = rank(rule.template, parts);
      if (!score) continue;
      const key = rule.host + ' ' + rule.method;
      const best = groups.get(key);
      if (!best || best.score < score) groups.set(key, { score, rows: [rule] });
      else if (best.score === score) best.rows.push(rule);
    }
    return result(host, method, [...groups.values()].flatMap(g => g.rows), !method);
  }

  function candidates(host, method, template) {
    const templates = template.split(' | ');
    return result(host, method, rules.filter(r => r.host === host && r.method === method && templates.includes(r.template)));
  }

  function valid(value) {
    if (!value || Object.keys(value).sort().join() !== 'durationMs,evidence,host,method,source,startedAt,status,template,timestamp') return false;
    const { host, method, template, startedAt, timestamp, durationMs, status, source, evidence } = value;
    return hostOk(host) && typeof method === 'string' && methods.test(method) &&
      typeof template === 'string' && template.length <= 1024 && candidates(host, method, template).template === template &&
      [startedAt, timestamp, durationMs, status].every(Number.isSafeInteger) &&
      startedAt > 0 && durationMs >= 0 && timestamp - startedAt === durationMs &&
      (status === 0 || (status >= 100 && status < 600)) &&
      ['original', 'modified', 'local', 'unknown'].includes(source) &&
      (evidence === 'page' || (evidence === 'browser' && status > 0 && ['original', 'modified'].includes(source)));
  }

  function summarize(row) {
    const { host, method, template } = paste(row.url, row.method);
    const { startedAt, timestamp, durationMs, status, source, evidence } = row;
    const value = { host, method, template, startedAt, timestamp, durationMs, status, source, evidence };
    return valid(value) ? value : null;
  }
  globalThis.IDTServiceRoutes = Object.freeze({ paste, candidates, valid, summarize,
    systems: [...new Set(rules.map(r => r.system))] });
})();

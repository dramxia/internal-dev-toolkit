import { parse } from '@vue/compiler-dom';

const normalize = value => String(value || '').replace(/\s+/g, ' ').trim();
const tagName = value => value.replace(/[-_]/g, '').toLowerCase();
const matchesTag = (tag, tags) => tags?.some(value => tagName(value) === tagName(tag));

export function indexVueTemplate(code) {
  const ast = parse(code, { parseMode: 'sfc' });
  const template = ast.children.find(node => node.type === 1 && node.tag === 'template');
  if (!template || template.props.some(prop => prop.name === 'src' || (prop.name === 'lang' && prop.value?.content !== 'html'))) return [];
  const nodes = [], root = { children: [] };
  function visit(children, parent, flexible = false) {
    for (const node of children || []) {
      if (node.type !== 1) continue;
      const optional = flexible || node.props.some(prop => prop.type === 7 && ['if', 'else-if', 'else', 'for'].includes(prop.name));
      if (['template', 'transition', 'transition-group', 'keep-alive', 'teleport', 'suspense', 'slot'].includes(node.tag)) {
        visit(node.children, parent, true);
        continue;
      }
      const attrs = new Map(node.props.filter(prop => prop.type === 6).map(prop => [prop.name, prop.value?.content || '']));
      const text = node.children.every(child => child.type === 2 || child.type === 3)
        ? normalize(node.children.filter(child => child.type === 2).map(child => child.content).join('')) : '';
      const item = { tag: node.tag, attrs, text, parent, flexible: optional, children: [], position: { line: node.loc.start.line, column: node.loc.start.column } };
      nodes.push(item); parent.children.push(item);
      visit(node.children, item);
    }
  }
  visit(template.children, root);
  return nodes;
}

export function locateVueElement(nodes, path) {
  if (!path?.length) return null;
  let best = null, bestScore = -1, ambiguous = false;
  for (const candidate of nodes) {
    let source = candidate, score = 0, valid = true;
    for (const live of path) {
      if (!source?.tag || !matchesTag(source.tag, live.tags)) { valid = false; break; }
      const attrs = new Map(live.attrs);
      // 模板里的静态属性必须吻合；运行时多出来的动态类名仍可保留。
      for (const [name, value] of source.attrs) {
        if (name === 'class') {
          const classes = new Set(normalize(attrs.get(name)).split(' '));
          if (!normalize(value).split(' ').every(item => classes.has(item))) { valid = false; break; }
          score += 3;
        } else if (/^(?:id|name|type|placeholder|title|alt|role|aria-label|data-[\w-]+)$/.test(name)) {
          if (attrs.get(name) !== value) { valid = false; break; }
          score += 5;
        }
      }
      if (!valid) break;
      if (source.text) {
        if (normalize(live.text) !== source.text) { valid = false; break; }
        score += 5;
      }
      const peers = source.parent.children;
      if (live.siblings && !source.flexible) {
        const index = peers.indexOf(source);
        const prefix = peers.slice(0, index + 1), suffix = peers.slice(index);
        if (prefix.every(peer => !peer.flexible) && prefix.every((peer, i) => matchesTag(peer.tag, live.siblings[i]))) {
          if (live.index !== index) { valid = false; break; }
          score += 2;
        }
        if (suffix.every(peer => !peer.flexible) && suffix.every((peer, i) => matchesTag(peer.tag, live.siblings[live.siblings.length - suffix.length + i]))) {
          if (live.index !== live.siblings.length - suffix.length) { valid = false; break; }
          score += 2;
        }
      }
      source = source.parent;
    }
    if (!valid || source?.tag) continue;
    if (score > bestScore) { best = candidate.position; bestScore = score; ambiguous = false; }
    else if (score === bestScore) ambiguous = true;
  }
  return ambiguous ? null : best;
}

const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const stylesheet = /<link rel="stylesheet" href="(src\/popup\/styles\/[\w-]+\.css)">/g;

function readFixture() {
  const styles = [];
  const source = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
  const html = source.replace(stylesheet, (_, file) => {
    const css = fs.readFileSync(path.join(root, file), 'utf8');
    styles.push(css);
    return `<style>\n${css}\n</style>`;
  });
  if (styles.length !== 5) throw new Error('popup.html 应按顺序加载五个本地样式文件');
  return { html, css: styles.join('\n') };
}

module.exports = {
  readPopupHtml: () => readFixture().html,
  readPopupCss: () => readFixture().css,
};

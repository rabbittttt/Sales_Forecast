// Exercise the same ordered sections embedded by core/template_assets.py.
const fs = require('node:fs');
const path = require('node:path');

// Compile candidate expressions without executing them. A comma inside a call
// or a semicolon inside a function body cannot terminate a complete expression.
function binding(file, name) {
  const source = fs.readFileSync(path.join(__dirname, '../templates', file), 'utf8');
  const match = new RegExp('(?:\\bconst\\s+|,\\s*)' + name + '\\s*=\\s*(?=(?:\\w+|\\([^)]*\\))\\s*=>)').exec(source);
  if (!match) throw new Error('Missing ' + name + ' in ' + file);
  const tail = source.slice(match.index + match[0].length);
  for (const end of tail.matchAll(/[,;]/g)) {
    const expression = tail.slice(0, end.index);
    try { new Function('return (' + expression + ')'); }
    catch (error) { if (error instanceof SyntaxError) continue; throw error; }
    return expression;
  }
  throw new Error('Incomplete ' + name + ' in ' + file);
}

exports.smallShape = (math, context) => new Function('window', 'context', 'targetState',
  'const shapes=new Map();return (' + binding('small-order-workspace.js', 'referenceDailyShape') + ');'
)({ForecastMath:math}, context, () => ({}));

exports.launchRate = (math, root) => new Function('window', 'root',
  'return (' + binding('launch-workspace.js', 'rate') + ');'
)({ForecastMath:math}, root);

exports.readTemplate = function readTemplate(entry) {
  const read = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return read(entry).replace(/^\/\* @include ([\w-]+\.(?:js|css)) \*\/$/gm, (_, name) =>
    read(path.join(path.dirname(entry), name)).replace(/\n$/, ''));
};

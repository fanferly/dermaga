// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Lumiera (fanferly)
'use strict';
/*
 * Writes src/renderer/icons.js with the shapes of the Lucide icons the window uses, taken
 * from the lucide-static package. Only these shapes are shipped. Run: npm run icons
 */
const fs = require('fs');
const path = require('path');

const USED = [
  'a-arrow-down', 'a-arrow-up', 'arrow-down', 'arrow-down-up', 'arrow-left', 'arrow-right', 'arrow-up', 'bell', 'bookmark', 'check',
  'chevron-down', 'chevron-right', 'chevron-up', 'columns-2', 'download', 'ellipsis', 'eye', 'file', 'file-symlink', 'folder',
  'folder-plus', 'folder-symlink', 'house', 'locate-fixed', 'panel-left-close', 'panel-left-open', 'panel-right', 'panel-right-close', 'pause', 'pencil',
  'play', 'plus', 'refresh-cw', 'search', 'server', 'settings', 'square-split-horizontal', 'square-split-vertical', 'square-terminal', 'trash-2', 'triangle-alert',
  'upload', 'x',
];
const SHAPES = ['path', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'rect'];
const source = path.join(__dirname, '..', 'node_modules', 'lucide-static');

function shapes(name) {
  const svg = fs.readFileSync(path.join(source, 'icons', `${name}.svg`), 'utf8');
  const inner = svg.slice(svg.indexOf('>', svg.indexOf('<svg')) + 1, svg.lastIndexOf('</svg>'));
  const found = [...inner.matchAll(/<([a-z]+)\b([^>]*?)\/>/g)].map(([, tag, attributes]) => {
    if (!SHAPES.includes(tag)) throw new Error(`Unexpected <${tag}> in ${name}`);
    return [tag, Object.fromEntries([...attributes.matchAll(/([a-z0-9-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]]))];
  });
  if (!found.length || inner.replace(/<[a-z]+\b[^>]*?\/>/g, '').trim()) throw new Error(`Cannot read ${name}`);
  return found;
}

function build() {
  const { version } = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
  return [
    '// SPDX-License-Identifier: ISC',
    `// Icon shapes from Lucide ${version} (https://lucide.dev), some of them from Feather (MIT).`,
    '// Licenses: THIRD_PARTY_NOTICES.txt. Written by scripts/icons.js; do not edit.',
    "'use strict';",
    'const ICON_SHAPES = {',
    ...USED.map((name) => `  '${name}': ${JSON.stringify(shapes(name))},`),
    '};',
    '',
    '/* An icon that takes the colour of the text around it. */',
    'function icon(name, size = 16) {',
    "  const make = (tag, attributes) => {",
    "    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);",
    '    for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v);',
    '    return node;',
    '  };',
    "  const svg = make('svg', { class: 'icon-svg', 'data-name': name, viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',",
    "    'stroke-width': '1.75', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' });",
    '  svg.append(...ICON_SHAPES[name].map(([tag, attributes]) => make(tag, attributes)));',
    '  return svg;',
    '}',
    '',
  ].join('\n');
}

if (require.main === module) fs.writeFileSync(path.join(__dirname, '..', 'src', 'renderer', 'icons.js'), build());

module.exports = { build, USED };

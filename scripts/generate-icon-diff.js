#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { Resvg } = require('@resvg/resvg-js');

const associationMaps = [
  'fileExtensions', 'fileNames', 'languageIds', 'folderNames', 'folderNamesExpanded',
  'rootFolderNames', 'rootFolderNamesExpanded',
];
const defaults = ['file', 'folder', 'folderExpanded', 'rootFolder', 'rootFolderExpanded'];
const palette = {
  light: { background: '#ffffff', border: '#cdd5e0' },
  dark: { background: '#25282b', border: '#454a52' },
};
const appearances = ['light', 'dark'];
const font = { darwin: 'Menlo', win32: 'Consolas' }[process.platform] || 'DejaVu Sans Mono';

function git(...args) {
  return execFileSync('git', args, { maxBuffer: 16 * 1024 * 1024 });
}

function resolvePath(directory, relativePath) {
  return path.posix.normalize(path.posix.join(directory, relativePath));
}

function loadSnapshot(ref) {
  const sha = git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).toString().trim();
  const blobs = new Map();
  for (const entry of git('ls-tree', '-r', '-z', sha).toString().split('\0')) {
    const tab = entry.indexOf('\t');
    const [mode, type, id] = entry.slice(0, tab).split(' ');
    if (type === 'blob' && (mode === '100644' || mode === '100755')) {
      blobs.set(entry.slice(tab + 1), id);
    }
  }

  const readJson = (file) => {
    const blob = blobs.get(file);
    if (!blob) throw new Error(`${ref}: missing ${file}`);
    return JSON.parse(git('cat-file', 'blob', blob));
  };

  const iconFiles = new Set([...blobs.keys()].filter((file) => /^themes\/icons\/.*\.(svg|png)$/i.test(file)));
  const variants = new Map();
  for (const contribution of readJson('package.json').contributes?.iconThemes || []) {
    const file = resolvePath('', contribution.path);
    const theme = readJson(file);
    const name = contribution.label.match(/^\|\s*([^|]+?)\s*\|/)?.[1] || contribution.label;
    const appearance = contribution.id.endsWith('-light') ? 'light' : 'dark';
    const icons = new Map();
    for (const [id, definition] of Object.entries(theme.iconDefinitions || {})) {
      if (!definition.iconPath) continue;
      const iconPath = resolvePath(path.posix.dirname(file), definition.iconPath);
      if (!/\.(svg|png)$/i.test(iconPath)) continue;
      iconFiles.add(iconPath);
      icons.set(id, iconPath);
    }

    const collect = (overrides = {}) => {
      const associations = new Map();
      for (const section of associationMaps) {
        for (const [label, id] of [
          ...Object.entries(theme[section] || {}),
          ...Object.entries(overrides[section] || {}),
        ]) {
          const key = section === 'languageIds' ? label : label.toLowerCase();
          associations.set(JSON.stringify([section, key]), icons.get(id));
        }
      }
      for (const section of defaults) {
        associations.set(JSON.stringify([section, '']), icons.get(overrides[section] ?? theme[section]));
      }
      return associations;
    };

    variants.set(`${contribution.id}:base`, { name, appearance, associations: collect() });
    if (theme.light) {
      variants.set(`${contribution.id}:light`, { name, appearance: 'light', associations: collect(theme.light) });
    }
  }
  return { sha, blobs, iconFiles, variants };
}

function union(left, right) {
  return new Set([...left, ...right]);
}

function icon(snapshot, file, appearance) {
  const blob = snapshot.blobs.get(file);
  return blob ? { blob, type: path.extname(file).toLowerCase(), appearance } : undefined;
}

function changesBetween(before, after) {
  const files = new Map();
  for (const file of [...union(before.iconFiles, after.iconFiles)].sort()) {
    if (before.blobs.get(file) === after.blobs.get(file)) continue;
    const appearance = /_dark\.(svg|png)$/i.test(file) ? 'dark' : 'light';
    const key = file.replace(/(?:_(?:light|dark))?\.(?:svg|png)$/i, '');
    if (!files.has(key)) {
      files.set(key, { label: key.replace(/^themes\/icons\//, ''), light: [], dark: [] });
    }
    files.get(key)[appearance].push({
      before: icon(before, file, appearance),
      after: icon(after, file, appearance),
      file: path.posix.basename(file),
    });
  }

  const associationsByKey = new Map();
  for (const id of union(before.variants.keys(), after.variants.keys())) {
    const oldVariant = before.variants.get(id);
    const newVariant = after.variants.get(id);
    const oldMap = oldVariant?.associations || new Map();
    const newMap = newVariant?.associations || new Map();
    const { name, appearance } = newVariant || oldVariant;

    for (const key of union(oldMap.keys(), newMap.keys())) {
      const [section, label] = JSON.parse(key);
      const oldFile = oldMap.get(key);
      const newFile = newMap.get(key);
      const isFileAssociation = section === 'fileNames' || section === 'fileExtensions';
      if (oldFile === newFile &&
        (!isFileAssociation || before.blobs.get(oldFile) === after.blobs.get(newFile))) continue;
      const oldIcon = icon(before, oldFile, oldVariant?.appearance);
      const newIcon = icon(after, newFile, newVariant?.appearance);
      if (!oldIcon && !newIcon) continue;

      if (!associationsByKey.has(key)) {
        associationsByKey.set(key, {
          label: section === 'fileExtensions' ? `.${label}` : label || section,
          light: new Map(),
          dark: new Map(),
        });
      }
      const pairs = associationsByKey.get(key)[appearance];
      const pair = JSON.stringify([oldIcon, newIcon]);
      if (!pairs.has(pair)) pairs.set(pair, { before: oldIcon, after: newIcon, variants: new Set() });
      pairs.get(pair).variants.add(name);
    }
  }

  const associations = new Map();
  for (const { label, light, dark } of associationsByKey.values()) {
    const describe = (pairs) => [...pairs.values()].map(({ variants, ...pair }) => ({
      ...pair,
      caption: [...variants].sort().join(' + '),
    }));
    const pairs = { light: describe(light), dark: describe(dark) };
    const group = JSON.stringify(pairs);
    if (!associations.has(group)) associations.set(group, { ...pairs, labels: new Set() });
    associations.get(group).labels.add(label);
  }

  return {
    files: [...files.values()].sort((a, b) => a.label.localeCompare(b.label, 'en')),
    associations: [...associations.values()].map(({ labels, ...row }) => {
      const sorted = [...labels].sort();
      const first = sorted[0];
      return {
        ...row,
        label: sorted.length > 1 ? `${first} +${sorted.length - 1}` : first,
      };
    }).sort((a, b) => a.label.localeCompare(b.label, 'en')),
  };
}

function escapeXml(value) {
  return value.replace(/[\x00-\x1f\x7f\ufffe\uffff]/g, ' ').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
  }[char]));
}

function renderDiff(changes, beforeSha, afterSha) {
  const total = changes.files.length + changes.associations.length;
  const columns = total > 80 ? 3 : total > 24 ? 2 : 1;
  const cellWidth = 328;
  const width = 24 + columns * cellWidth;
  const images = new Map();
  const elements = [];
  const text = (value, x, y, size, color = '#172234') =>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" xml:space="preserve">${escapeXml(value)}</text>`;
  const clip = (value, length) => {
    const chars = [...value];
    return chars.length > length ? `${chars.slice(0, length - 1).join('')}…` : value;
  };

  function swatch(artwork, x, y) {
    if (!artwork) return text('—', x + 7, y + 18, 12, '#7b8798');
    const { blob, type, appearance } = artwork;
    const { background, border } = palette[appearance];
    const rect = `<rect x="${x}" y="${y}" width="27" height="27" rx="5" fill="${background}" stroke="${border}"/>`;
    if (!images.has(blob)) {
      const source = git('cat-file', 'blob', blob);
      try {
        let png = source;
        if (type === '.svg') {
          const options = { font: { loadSystemFonts: false } };
          const svg = new Resvg(source, options);
          const mode = svg.width >= svg.height ? 'width' : 'height';
          png = new Resvg(source, { ...options, fitTo: { mode, value: 40 } }).render().asPng();
        }
        images.set(blob, png.toString('base64'));
      } catch {
        images.set(blob, null);
      }
    }
    const image = images.get(blob);
    return rect + (image
      ? `<image href="data:image/png;base64,${image}" x="${x + 4}" y="${y + 4}" width="19" height="19"/>`
      : text('?', x + 9, y + 18, 12, '#ef7171'));
  }

  elements.push(text('Icon theme diff', 18, 27, 19));
  elements.push(text(`${beforeSha.slice(0, 7)} → ${afterSha.slice(0, 7)}`, 18, 48, 12, '#4d617b'));
  if (total > 0) {
    elements.push(text(`Icon cards: ${changes.files.length}  ·  Association groups: ${changes.associations.length}`, 18, 66, 11, '#4d617b'));
  }
  let top = total > 0 ? 75 : 60;

  for (const [heading, rows] of [['Icon files', changes.files], ['Icon associations', changes.associations]]) {
    if (rows.length === 0) continue;
    elements.push(text(heading, 18, top + 18, 14));
    top += 26;

    for (let start = 0; start < rows.length; start += columns) {
      let rowHeight = 0;
      for (const [column, card] of rows.slice(start, start + columns).entries()) {
        const x = 14 + column * cellWidth;
        const width = cellWidth - 6;
        const batchHeight = (pairs) => pairs.reduce((height, pair) =>
          height + (pair.caption || pairs.length > 1 ? 46 : 32), 0);
        const height = 28 + Math.max(batchHeight(card.light), batchHeight(card.dark));
        rowHeight = Math.max(rowHeight, height);
        elements.push(`<rect x="${x}" y="${top}" width="${width}" height="${height}" rx="7" fill="#ffffff" stroke="#e1e6ed"/>`);
        elements.push(text(clip(card.label, 43), x + 10, top + 17, 11));
        elements.push(`<path d="M${x + 10} ${top + 23}H${x + width - 10} M${x + width / 2} ${top + 28}V${top + height - 6}" stroke="#e1e6ed"/>`);

        for (const [index, appearance] of appearances.entries()) {
          const pairX = x + index * width / 2 + 10;
          let pairY = top + 27;
          const pairs = card[appearance];
          for (const pair of pairs) {
            const label = appearance === 'light' ? 'Light' : 'Dark';
            const caption = pair.caption || (pairs.length > 1 ? pair.file : '');
            elements.push(text(label, pairX, pairY + 17, 10, '#4d617b'));
            elements.push(swatch(pair.before, pairX + 45, pairY));
            elements.push(text('→', pairX + 80, pairY + 18, 12, '#4d617b'));
            elements.push(swatch(pair.after, pairX + 99, pairY));
            if (caption) elements.push(text(clip(caption, 24), pairX, pairY + 40, 9, '#4d617b'));
            pairY += caption ? 46 : 32;
          }
        }
      }
      top += rowHeight + 5;
    }
    top += 10;
  }
  if (total === 0) {
    elements.push(text('No icon changes.', 18, top + 20, 13));
    top += 34;
  }

  const height = top + 4;
  if (height > 12000) throw new Error('Too many changes for a single preview image');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="${width}" height="${height}" fill="#f3f6fa"/>
    <g font-family="monospace">${elements.join('')}</g>
  </svg>`;
  return new Resvg(svg, {
    font: { monospaceFamily: font, defaultFontFamily: font },
    fitTo: { mode: 'zoom', value: total > 80 ? 1 : 2 },
  }).render().asPng();
}

const [baseRef, headRef, output = 'icon-diff.png'] = process.argv.slice(2);
if (!baseRef || !headRef) {
  console.error('Usage: npm run preview:diff -- <before-ref> <after-ref> [output.png]');
  process.exit(1);
}

const before = loadSnapshot(baseRef);
const after = loadSnapshot(headRef);
const changes = changesBetween(before, after);
fs.writeFileSync(output, renderDiff(changes, before.sha, after.sha));
console.log(changes.files.length + changes.associations.length);

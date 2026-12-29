'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';
const ARCHIVE_PASSCODE = (process.env.ARCHIVE_PASSCODE || '').trim();
const REMOTE_ARCHIVE_BASE_URL = (
  process.env.REMOTE_ARCHIVE_BASE_URL ||
  'https://raw.githubusercontent.com/jianmanshu/oldamoy/main'
).replace(/\/+$/, '');

// Cloud Run HTTP/1.1 non-chunked response limit is 32 MiB.
// Keep fixed-length responses <= 24 MiB and Range chunks <= 8 MiB;
// stream larger non-Range downloads with Transfer-Encoding: chunked.
const CHUNKED_THRESHOLD_BYTES = 24 * 1024 * 1024;
const MAX_RANGE_CHUNK_BYTES = 8 * 1024 * 1024;

const ALLOWED_TOP_PREFIXES = [
  '00_', '01_', '02_', '03_', '04_',
  '05_', '06_', '07_', '08_', '09_'
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const FOLDER_LABELS = {
  '00_检索索引与工具': '总览索引与检目工具',
  '01_老地图与海图': '古地图与海图考释',
  '02_地方志与中文古籍': '明清方志与中文史籍',
  '03_西文与日文近代文献': '西文与日文近代文献',
  '04_历史照片与影像': '历史照片逐图详解',
  '05_侨批报刊与民间杂件': '侨批报刊与民间文书',
  '06_考证笔记与专题研究': '深度考证与地标研究',
  '07_厦门方言与音韵文献': '厦门方言·十五音与白话字',
  '08_厦门人文民俗与艺文': '岁时信仰·书院戏曲与艺文',
  '09_厦门饮食物产与茶俗': '山海饮食·工夫茶与沙茶源流',
  'ROOT': '档案库总览说明'
};

// RFC-4180 CSV parser (UTF-8 BOM safe)
function parseCSV(rawText) {
  const text = rawText.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\n') {
        row.push(field.replace(/\r$/, ''));
        if (row.some(cell => cell.trim() !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.replace(/\r$/, ''));
    if (row.some(cell => cell.trim() !== '')) rows.push(row);
  }
  return rows;
}

// Resolve relative path inside ROOT_DIR with Unicode NFC/NFD fallback across OSes
function resolveArchiveFile(relPathInput) {
  if (!relPathInput || typeof relPathInput !== 'string') return null;
  const normalizedRel = relPathInput.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalizedRel || normalizedRel.includes('\0')) return null;

  const segments = normalizedRel.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some(s => s === '.' || s === '..' || s.startsWith('.'))) return null;

  const top = segments[0];
  const isAllowedTop =
    top === 'README.md' ||
    ALLOWED_TOP_PREFIXES.some(prefix => top.startsWith(prefix));
  if (!isAllowedTop) return null;

  let currentPath = ROOT_DIR;
  const matchedSegments = [];

  for (const seg of segments) {
    const directCandidate = path.join(currentPath, seg);
    if (fs.existsSync(directCandidate)) {
      currentPath = directCandidate;
      matchedSegments.push(seg);
      continue;
    }
    // Fallback: NFC normalized segment matching inside currentPath
    let stat;
    try {
      stat = fs.statSync(currentPath);
    } catch {
      return null;
    }
    if (!stat.isDirectory()) return null;

    const targetNFC = seg.normalize('NFC');
    let entries;
    try {
      entries = fs.readdirSync(currentPath);
    } catch {
      return null;
    }
    const found = entries.find(e => e.normalize('NFC') === targetNFC);
    if (!found) return null;
    currentPath = path.join(currentPath, found);
    matchedSegments.push(found);
  }

  const resolved = path.resolve(currentPath);
  const rootResolved = path.resolve(ROOT_DIR);
  if (!resolved.startsWith(rootResolved + path.sep)) return null;

  try {
    const st = fs.statSync(resolved);
    if (!st.isFile()) return null;
    return {
      absPath: resolved,
      relPath: matchedSegments.join('/'),
      stat: st
    };
  } catch {
    return null;
  }
}

function slugifyHeading(text, idx) {
  const clean = text
    .replace(/[`*_~[\]()<>]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 48);
  return 'sec-' + idx + (clean ? '-' + clean : '');
}

function extractHeadingsAndExcerpt(mdContent, fallbackTitle) {
  const lines = mdContent.replace(/^\uFEFF/, '').split(/\r?\n/);
  const toc = [];
  let title = '';
  let inCode = false;
  const excerptParts = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim().startsWith('```')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;

    const hMatch = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (hMatch) {
      const level = hMatch[1].length;
      const rawText = hMatch[2].replace(/#+$/, '').trim();
      const cleanText = rawText.replace(/\*\*(.+?)\*\*/g, '$1').replace(/`(.+?)`/g, '$1');
      if (!title && level === 1) title = cleanText;
      toc.push({
        level,
        text: cleanText,
        slug: slugifyHeading(cleanText, toc.length + 1),
        line: i + 1
      });
      continue;
    }

    if (excerptParts.join('').length < 180) {
      const trimmed = line.trim();
      if (
        trimmed &&
        !trimmed.startsWith('|') &&
        !trimmed.startsWith('---') &&
        !trimmed.startsWith('>') &&
        !trimmed.startsWith('!')
      ) {
        const plain = trimmed
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .replace(/[*_`~]/g, '');
        if (plain.length > 8) excerptParts.push(plain);
      }
    }
  }

  return {
    title: title || fallbackTitle,
    toc,
    excerpt: excerptParts.join(' ').slice(0, 170)
  };
}

function walkMarkdownFiles() {
  const results = [];
  const readmePath = path.join(ROOT_DIR, 'README.md');
  if (fs.existsSync(readmePath)) {
    results.push('README.md');
  }

  const topEntries = fs.readdirSync(ROOT_DIR, { withFileTypes: true });
  for (const entry of topEntries) {
    if (!entry.isDirectory()) continue;
    if (!ALLOWED_TOP_PREFIXES.some(p => entry.name.startsWith(p))) continue;

    const stack = [entry.name];
    while (stack.length > 0) {
      const relDir = stack.pop();
      const absDir = path.join(ROOT_DIR, relDir);
      const children = fs.readdirSync(absDir, { withFileTypes: true });
      for (const ch of children) {
        const childRel = relDir + '/' + ch.name;
        if (ch.isDirectory()) {
          stack.push(childRel);
        } else if (ch.isFile() && ch.name.toLowerCase().endsWith('.md')) {
          results.push(childRel);
        }
      }
    }
  }
  return results.sort((a, b) => {
    if (a === 'README.md') return 1;
    if (b === 'README.md') return -1;
    return a.localeCompare(b, 'zh-CN');
  });
}

// In-memory index loaded at startup
let PHOTOS = [];
let BOOKS = [];
let DOCS = []; // includes content in memory (~2.6 MB total)
let DOCS_PUBLIC = []; // metadata without full markdown content
let DOC_BY_PATH = new Map();
let REMOTE_FILES_BY_NFC = new Map();

function resolveRemoteArchiveFile(relPathInput) {
  if (!relPathInput || typeof relPathInput !== 'string') return null;
  const normalizedRel = relPathInput.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalizedRel || normalizedRel.includes('\0')) return null;

  const segments = normalizedRel.split('/').filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some(s => s === '.' || s === '..' || s.startsWith('.'))) return null;

  const top = segments[0];
  const isAllowedTop =
    top === 'README.md' ||
    ALLOWED_TOP_PREFIXES.some(prefix => top.startsWith(prefix));
  if (!isAllowedTop) return null;

  const entry = REMOTE_FILES_BY_NFC.get(segments.join('/').normalize('NFC'));
  if (!entry) return null;
  return {
    remote: true,
    relPath: entry.relPath,
    stat: {
      size: entry.sizeBytes,
      mtimeMs: entry.mtimeMs || 0
    }
  };
}

function buildArchiveIndex() {
  // 0. Load remote asset manifest (for large files streamed from GitHub raw when omitted from container image)
  REMOTE_FILES_BY_NFC.clear();
  const remoteManifestPath = path.join(ROOT_DIR, 'data', 'remote-files.json');
  if (fs.existsSync(remoteManifestPath)) {
    const manifestObj = JSON.parse(fs.readFileSync(remoteManifestPath, 'utf8'));
    for (const [nfcKey, entry] of Object.entries(manifestObj)) {
      if (entry && entry.relPath) {
        REMOTE_FILES_BY_NFC.set(nfcKey.normalize('NFC'), entry);
      }
    }
  }

  // 1. Load Photos
  const photosPath = path.join(ROOT_DIR, 'data', 'photos.json');
  if (fs.existsSync(photosPath)) {
    PHOTOS = JSON.parse(fs.readFileSync(photosPath, 'utf8'));
  }

  // 2. Load Bibliography CSV (文献书目登记表.csv)
  const csvResolved = resolveArchiveFile('00_检索索引与工具/文献书目登记表.csv');
  const bookByNormRel = new Map();
  BOOKS = [];

  if (csvResolved) {
    const csvRows = parseCSV(fs.readFileSync(csvResolved.absPath, 'utf8'));
    for (let i = 1; i < csvRows.length; i++) {
      const r = csvRows[i];
      if (!r[0]) continue;
      const rawRel = (r[1] || '').trim().replace(/\\/g, '/');
      const isOffline = !rawRel || rawRel.startsWith('（');
      const resolvedFile = isOffline ? null : (resolveArchiveFile(rawRel) || resolveRemoteArchiveFile(rawRel));
      const actualRel = resolvedFile ? resolvedFile.relPath : (isOffline ? '' : rawRel);
      const lowerRel = actualRel.toLowerCase();
      let fileType = 'offline';
      if (resolvedFile) {
        if (lowerRel.endsWith('.pdf')) fileType = 'pdf';
        else if (lowerRel.endsWith('.md')) fileType = 'md';
        else fileType = 'other';
      }

      const topFolder = actualRel.includes('/') ? actualRel.split('/')[0] : '';
      const book = {
        id: (r[0] || '').trim(),
        relPath: actualRel,
        category: (r[2] || '').trim(),
        title: (r[3] || '').trim(),
        author: (r[4] || '').trim(),
        era: (r[5] || '').trim(),
        language: (r[6] || '').trim(),
        editionOrSize: (r[7] || '').trim(),
        summary: (r[8] || '').trim(),
        sourcePlatform: (r[9] || '').trim(),
        sourceUrl: (r[10] || '').trim().startsWith('http') ? (r[10] || '').trim() : '',
        status: (r[11] || '').trim(),
        fileType,
        topFolder,
        sizeBytes: resolvedFile ? resolvedFile.stat.size : 0,
        sizeMB: resolvedFile ? Number((resolvedFile.stat.size / (1024 * 1024)).toFixed(2)) : 0
      };
      BOOKS.push(book);
      if (actualRel) {
        bookByNormRel.set(actualRel.normalize('NFC'), book);
      }
    }
  }

  // 3. Load and index all 31 Markdown files
  const mdRelPaths = walkMarkdownFiles();
  DOCS = [];
  DOCS_PUBLIC = [];
  DOC_BY_PATH.clear();

  mdRelPaths.forEach((relPath, idx) => {
    const absPath = path.join(ROOT_DIR, relPath);
    const stat = fs.statSync(absPath);
    const content = fs.readFileSync(absPath, 'utf8').replace(/^\uFEFF/, '');
    const baseName = path.basename(relPath, '.md');
    const { title, toc, excerpt } = extractHeadingsAndExcerpt(content, baseName);
    const topFolder = relPath.includes('/') ? relPath.split('/')[0] : 'ROOT';
    const folderLabel = FOLDER_LABELS[topFolder] || topFolder;
    const matchedBook = bookByNormRel.get(relPath.normalize('NFC')) || null;
    const isIndexGuide =
      topFolder === '00_检索索引与工具' ||
      topFolder === 'ROOT' ||
      baseName.includes('本目录') ||
      baseName.includes('模板');

    const docMeta = {
      id: 'DOC-' + String(idx + 1).padStart(2, '0'),
      relPath,
      fileName: path.basename(relPath),
      title: matchedBook ? matchedBook.title : title,
      headingTitle: title,
      topFolder,
      folderLabel,
      docKind: matchedBook
        ? (matchedBook.category.includes('专题') ? '专题考证与史料汇编' : '点校古籍与历史文献')
        : (isIndexGuide ? '馆藏目录与检索工具' : '专题考证与地标研究'),
      author: matchedBook ? matchedBook.author : (isIndexGuide ? '本库编纂整理' : '本库专题考证'),
      era: matchedBook ? matchedBook.era : '',
      summary: matchedBook ? matchedBook.summary : excerpt,
      excerpt,
      bookId: matchedBook ? matchedBook.id : '',
      sourcePlatform: matchedBook ? matchedBook.sourcePlatform : '',
      sourceUrl: matchedBook ? matchedBook.sourceUrl : '',
      sizeKB: Number((stat.size / 1024).toFixed(1)),
      charCount: content.replace(/\s+/g, '').length,
      headingCount: toc.length
    };

    const fullDoc = Object.assign({}, docMeta, { toc, content });
    DOCS.push(fullDoc);
    DOCS_PUBLIC.push(docMeta);
    DOC_BY_PATH.set(relPath.normalize('NFC'), fullDoc);
  });

  console.log(
    `[OldAmoy] Indexed ${PHOTOS.length} photos, ${BOOKS.length} catalog books (${BOOKS.filter(b => b.fileType === 'pdf').length} PDFs), and ${DOCS.length} Markdown documents.`
  );
}

function searchAll(rawQuery) {
  const q = (rawQuery || '').trim();
  if (!q) return { query: '', photos: [], books: [], docs: [] };

  const terms = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  if (terms.length === 0) return { query: '', photos: [], books: [], docs: [] };

  const matchesAll = (haystack) => {
    const lower = haystack.toLowerCase();
    return terms.every(t => lower.includes(t));
  };

  // 1. Photos
  const matchedPhotos = PHOTOS.filter(it => {
    const hay = [
      it.id, it.cnTitle, it.trueEra, it.modernSpot,
      it.cnExplain, it.rawCaption, it.creator, it.catGroup, it.fileName
    ].join(' ');
    return matchesAll(hay);
  }).slice(0, 60);

  // 2. Books / PDFs
  const matchedBooks = BOOKS.filter(b => {
    const hay = [
      b.id, b.title, b.author, b.era, b.category,
      b.language, b.summary, b.relPath
    ].join(' ');
    return matchesAll(hay);
  });

  // 3. Full-text across all 31 Markdown classics & monographs
  const matchedDocs = [];
  for (const doc of DOCS) {
    const metaHay = [doc.title, doc.author, doc.era, doc.summary, doc.relPath].join(' ');
    const fullLower = (metaHay + '\n' + doc.content).toLowerCase();
    if (!terms.every(t => fullLower.includes(t))) continue;

    // Count occurrences & extract up to 3 rich snippets from content
    const contentLower = doc.content.toLowerCase();
    const primaryTerm = terms[0];
    let count = 0;
    let pos = 0;
    const hitPositions = [];

    while (true) {
      const foundIdx = contentLower.indexOf(primaryTerm, pos);
      if (foundIdx === -1) break;
      count++;
      if (hitPositions.length < 4 && (hitPositions.length === 0 || foundIdx - hitPositions[hitPositions.length - 1] > 140)) {
        hitPositions.push(foundIdx);
      }
      pos = foundIdx + Math.max(1, primaryTerm.length);
    }

    const snippets = hitPositions.slice(0, 3).map(idx => {
      // Find nearest heading above idx
      const before = doc.content.slice(0, idx);
      const lineNum = before.split('\n').length;
      let nearestHeading = '';
      let nearestSlug = '';
      for (let h = doc.toc.length - 1; h >= 0; h--) {
        if (doc.toc[h].line <= lineNum) {
          nearestHeading = doc.toc[h].text;
          nearestSlug = doc.toc[h].slug;
          break;
        }
      }
      const start = Math.max(0, idx - 52);
      const end = Math.min(doc.content.length, idx + primaryTerm.length + 68);
      const rawSnippet = doc.content
        .slice(start, end)
        .replace(/\r?\n+/g, ' ')
        .replace(/[#*`>|]/g, '')
        .trim();
      return {
        heading: nearestHeading,
        slug: nearestSlug,
        text: (start > 0 ? '…' : '') + rawSnippet + (end < doc.content.length ? '…' : '')
      };
    });

    matchedDocs.push({
      id: doc.id,
      relPath: doc.relPath,
      title: doc.title,
      author: doc.author,
      era: doc.era,
      folderLabel: doc.folderLabel,
      docKind: doc.docKind,
      sizeKB: doc.sizeKB,
      matchCount: count || 1,
      snippets
    });
  }

  matchedDocs.sort((a, b) => b.matchCount - a.matchCount);

  return {
    query: q,
    terms,
    photos: matchedPhotos,
    books: matchedBooks,
    docs: matchedDocs
  };
}

function sendJson(req, res, statusCode, payload, cacheSeconds = 60) {
  const jsonStr = JSON.stringify(payload);
  const acceptEnc = req.headers['accept-encoding'] || '';
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheSeconds > 0 ? `public, max-age=${cacheSeconds}` : 'no-store'
  };

  if (acceptEnc.includes('gzip') && Buffer.byteLength(jsonStr) > 1024) {
    zlib.gzip(Buffer.from(jsonStr, 'utf8'), (err, compressed) => {
      if (err) {
        res.writeHead(statusCode, headers);
        res.end(jsonStr);
        return;
      }
      headers['Content-Encoding'] = 'gzip';
      headers['Vary'] = 'Accept-Encoding';
      headers['Content-Length'] = compressed.length;
      res.writeHead(statusCode, headers);
      res.end(compressed);
    });
  } else {
    headers['Content-Length'] = Buffer.byteLength(jsonStr);
    res.writeHead(statusCode, headers);
    res.end(jsonStr);
  }
}

function serveStaticTextFile(req, res, absPath, mimeType) {
  fs.readFile(absPath, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const acceptEnc = req.headers['accept-encoding'] || '';
    const headers = {
      'Content-Type': mimeType,
      'Cache-Control': 'public, max-age=300'
    };
    if (acceptEnc.includes('gzip') && buf.length > 1024) {
      zlib.gzip(buf, (zErr, compressed) => {
        if (zErr) {
          headers['Content-Length'] = buf.length;
          res.writeHead(200, headers);
          res.end(buf);
          return;
        }
        headers['Content-Encoding'] = 'gzip';
        headers['Vary'] = 'Accept-Encoding';
        headers['Content-Length'] = compressed.length;
        res.writeHead(200, headers);
        res.end(compressed);
      });
    } else {
      headers['Content-Length'] = buf.length;
      res.writeHead(200, headers);
      res.end(buf);
    }
  });
}

// Stream archive binary/media files with RFC-7233 HTTP Range (206) and chunked encoding (>24 MiB)
function serveArchiveMedia(req, res, resolvedInfo, forceDownload) {
  const { absPath, relPath, stat } = resolvedInfo;
  const total = stat.size;
  const ext = path.extname(absPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const fileName = path.basename(relPath);
  const encodedName = encodeURIComponent(fileName);
  const disposition = forceDownload
    ? `attachment; filename*=UTF-8''${encodedName}`
    : `inline; filename*=UTF-8''${encodedName}`;
  const etag = `W/"${total.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

  if (!req.headers.range && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Disposition': disposition,
    'Cache-Control': 'public, max-age=86400',
    'ETag': etag,
    'X-Total-Bytes': String(total)
  };

  if (req.method === 'HEAD') {
    if (total <= CHUNKED_THRESHOLD_BYTES) {
      baseHeaders['Content-Length'] = total;
    }
    res.writeHead(200, baseHeaders);
    res.end();
    return;
  }

  const rangeHeader = req.headers.range;
  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const parts = rangeHeader.replace(/bytes=/, '').split(',')[0].trim().split('-');
    let start = parts[0] ? parseInt(parts[0], 10) : NaN;
    let end = parts[1] ? parseInt(parts[1], 10) : NaN;

    if (Number.isNaN(start) && !Number.isNaN(end)) {
      // Suffix byte-range-spec: bytes=-65536
      const suffixLen = Math.min(end, MAX_RANGE_CHUNK_BYTES);
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    } else {
      if (Number.isNaN(start) || start < 0) start = 0;
      if (Number.isNaN(end) || end >= total) {
        // Cap open-ended range requests on large PDFs to MAX_RANGE_CHUNK_BYTES (8 MiB)
        // so every 206 response stays well under Cloud Run's 32 MiB non-chunked ceiling.
        end = total > CHUNKED_THRESHOLD_BYTES
          ? Math.min(total - 1, start + MAX_RANGE_CHUNK_BYTES - 1)
          : total - 1;
      } else if (end - start + 1 > CHUNKED_THRESHOLD_BYTES) {
        end = start + MAX_RANGE_CHUNK_BYTES - 1;
      }
    }

    if (start >= total || start > end) {
      res.writeHead(416, {
        'Content-Range': `bytes */${total}`,
        'Content-Type': 'text/plain; charset=utf-8'
      });
      res.end('Requested Range Not Satisfiable');
      return;
    }

    const chunkSize = end - start + 1;
    const rangeHeaders = Object.assign({}, baseHeaders, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': chunkSize
    });
    res.writeHead(206, rangeHeaders);

    const stream = fs.createReadStream(absPath, { start, end, highWaterMark: 128 * 1024 });
    req.on('close', () => stream.destroy());
    stream.on('error', () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
    return;
  }

  // Non-Range GET request:
  // For files > 24 MiB (e.g. the 5 large Amoy dictionaries 32-53 MB), omit Content-Length
  // so Node.js streams with Transfer-Encoding: chunked, cleanly bypassing Cloud Run's 32 MiB buffer limit.
  if (total <= CHUNKED_THRESHOLD_BYTES) {
    baseHeaders['Content-Length'] = total;
  }
  res.writeHead(200, baseHeaders);

  const stream = fs.createReadStream(absPath, { highWaterMark: 256 * 1024 });
  req.on('close', () => stream.destroy());
  stream.on('error', () => {
    if (!res.writableEnded) res.destroy();
  });
  stream.pipe(res);
}

// Stream archive binary/media files from GitHub raw when omitted from container image
function proxyRemoteArchiveMedia(req, res, remoteInfo, forceDownload) {
  const { relPath, stat } = remoteInfo;
  const total = stat.size;
  const ext = path.extname(relPath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const fileName = path.basename(relPath);
  const encodedName = encodeURIComponent(fileName);
  const disposition = forceDownload
    ? `attachment; filename*=UTF-8''${encodedName}`
    : `inline; filename*=UTF-8''${encodedName}`;
  const etag = `W/"${total.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;

  if (!req.headers.range && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag });
    res.end();
    return;
  }

  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
    'Content-Disposition': disposition,
    'Cache-Control': 'public, max-age=86400',
    'ETag': etag,
    'X-Total-Bytes': String(total)
  };

  if (req.method === 'HEAD') {
    if (total <= CHUNKED_THRESHOLD_BYTES) {
      baseHeaders['Content-Length'] = total;
    }
    res.writeHead(200, baseHeaders);
    res.end();
    return;
  }

  let rangeSpec = null;
  let respStatus = 200;
  let respHeaders = Object.assign({}, baseHeaders);

  const rangeHeader = req.headers.range;
  if (rangeHeader && rangeHeader.startsWith('bytes=')) {
    const parts = rangeHeader.replace(/bytes=/, '').split(',')[0].trim().split('-');
    let start = parts[0] ? parseInt(parts[0], 10) : NaN;
    let end = parts[1] ? parseInt(parts[1], 10) : NaN;

    if (Number.isNaN(start) && !Number.isNaN(end)) {
      const suffixLen = Math.min(end, MAX_RANGE_CHUNK_BYTES);
      start = Math.max(0, total - suffixLen);
      end = total - 1;
    } else {
      if (Number.isNaN(start) || start < 0) start = 0;
      if (Number.isNaN(end) || end >= total) {
        end = total > CHUNKED_THRESHOLD_BYTES
          ? Math.min(total - 1, start + MAX_RANGE_CHUNK_BYTES - 1)
          : total - 1;
      } else if (end - start + 1 > CHUNKED_THRESHOLD_BYTES) {
        end = start + MAX_RANGE_CHUNK_BYTES - 1;
      }
    }

    if (start >= total || start > end) {
      res.writeHead(416, {
        'Content-Range': `bytes */${total}`,
        'Content-Type': 'text/plain; charset=utf-8'
      });
      res.end('Requested Range Not Satisfiable');
      return;
    }

    const chunkSize = end - start + 1;
    rangeSpec = `bytes=${start}-${end}`;
    respStatus = 206;
    respHeaders = Object.assign({}, baseHeaders, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': chunkSize
    });
  } else if (total <= CHUNKED_THRESHOLD_BYTES) {
    respHeaders['Content-Length'] = total;
  }

  const encodedPath = relPath.split('/').map(encodeURIComponent).join('/');
  const initialUrl = `${REMOTE_ARCHIVE_BASE_URL}/${encodedPath}`;

  function fetchUpstream(targetUrl, redirectsLeft) {
    const u = new URL(targetUrl);
    const client = u.protocol === 'http:' ? http : https;
    const upHeaders = { 'User-Agent': 'OldAmoy-Archive/1.0' };
    if (rangeSpec) upHeaders['Range'] = rangeSpec;

    const upReq = client.get(u, { headers: upHeaders }, (upRes) => {
      if ([301, 302, 307, 308].includes(upRes.statusCode) && upRes.headers.location && redirectsLeft > 0) {
        upRes.resume();
        const nextUrl = new URL(upRes.headers.location, u).toString();
        fetchUpstream(nextUrl, redirectsLeft - 1);
        return;
      }

      if (upRes.statusCode !== 200 && upRes.statusCode !== 206) {
        upRes.resume();
        if (!res.headersSent) {
          res.writeHead(upRes.statusCode === 404 ? 404 : 502, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(upRes.statusCode === 404 ? 'Archive File Not Found' : 'Upstream Archive Unavailable');
        }
        return;
      }

      if (respStatus === 206 && upRes.statusCode === 200) {
        // Upstream ignored Range; serve full stream safely
        delete respHeaders['Content-Range'];
        if (total > CHUNKED_THRESHOLD_BYTES) {
          delete respHeaders['Content-Length'];
        } else {
          respHeaders['Content-Length'] = total;
        }
        res.writeHead(200, respHeaders);
      } else {
        res.writeHead(respStatus, respHeaders);
      }

      req.on('close', () => upRes.destroy());
      upRes.on('error', () => {
        if (!res.writableEnded) res.destroy();
      });
      upRes.pipe(res);
    });

    upReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Upstream Archive Unavailable');
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
    req.on('close', () => upReq.destroy());
  }

  fetchUpstream(initialUrl, 3);
}

function checkOptionalAuth(req, res) {
  if (!ARCHIVE_PASSCODE) return true;
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const pass = idx >= 0 ? decoded.slice(idx + 1) : decoded;
    if (pass === ARCHIVE_PASSCODE) return true;
  }
  res.writeHead(401, {
    'WWW-Authenticate': 'Basic realm="Old Amoy Digital Archive"',
    'Content-Type': 'text/plain; charset=utf-8'
  });
  res.end('请输入档案馆访问口令 (Authentication Required)');
  return false;
}

buildArchiveIndex();

const server = http.createServer((req, res) => {
  try {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;

    // Health check endpoint (always unauthenticated for Cloud Run startup/liveness probes)
    if (pathname === '/api/health' || pathname === '/healthz') {
      sendJson(req, res, 200, {
        ok: true,
        site: 'oldamoy.cloud.run',
        counts: {
          photos: PHOTOS.length,
          annotatedPhotos: PHOTOS.filter(p => Boolean(p.annotatedRelPath)).length,
          pdfs: BOOKS.filter(b => b.fileType === 'pdf').length,
          catalogBooks: BOOKS.length,
          markdownDocs: DOCS.length
        }
      }, 0);
      return;
    }

    if (!checkOptionalAuth(req, res)) return;

    // API: Full catalog metadata
    if (pathname === '/api/catalog') {
      sendJson(req, res, 200, {
        photos: PHOTOS,
        books: BOOKS,
        docs: DOCS_PUBLIC
      }, 120);
      return;
    }

    // API: Single Markdown document + TOC
    if (pathname === '/api/doc') {
      const reqPath = (parsedUrl.searchParams.get('path') || '').replace(/\\/g, '/');
      const doc = DOC_BY_PATH.get(reqPath.normalize('NFC'));
      if (!doc) {
        sendJson(req, res, 404, { error: '未找到指定文献', path: reqPath }, 0);
        return;
      }
      sendJson(req, res, 200, doc, 300);
      return;
    }

    // API: Unified full-text search
    if (pathname === '/api/search') {
      const q = parsedUrl.searchParams.get('q') || '';
      sendJson(req, res, 200, searchAll(q), 30);
      return;
    }

    // Archive file streaming: /files/<relPath>
    if (pathname.startsWith('/files/')) {
      const encodedRel = pathname.slice('/files/'.length);
      let decodedRel;
      try {
        decodedRel = encodedRel.split('/').map(decodeURIComponent).join('/');
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Bad Request');
        return;
      }
      const forceDownload = parsedUrl.searchParams.get('download') === '1';
      const resolved = resolveArchiveFile(decodedRel);
      if (resolved) {
        serveArchiveMedia(req, res, resolved, forceDownload);
        return;
      }
      const remoteResolved = resolveRemoteArchiveFile(decodedRel);
      if (remoteResolved) {
        proxyRemoteArchiveMedia(req, res, remoteResolved, forceDownload);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Archive File Not Found');
      return;
    }

    // Legacy standalone HTML viewer compatibility (for relative image paths if accessed directly)
    let decodedRootPath = '';
    try {
      decodedRootPath = pathname.slice(1).split('/').map(decodeURIComponent).join('/');
    } catch {
      decodedRootPath = '';
    }
    if (decodedRootPath && ALLOWED_TOP_PREFIXES.some(p => decodedRootPath.startsWith(p))) {
      const resolved = resolveArchiveFile(decodedRootPath);
      if (resolved) {
        serveArchiveMedia(req, res, resolved, false);
        return;
      }
      const remoteResolved = resolveRemoteArchiveFile(decodedRootPath);
      if (remoteResolved) {
        proxyRemoteArchiveMedia(req, res, remoteResolved, false);
        return;
      }
    }
    if (decodedRootPath === '厦门历史影像图文详解与标注馆.html') {
      serveStaticTextFile(req, res, path.join(ROOT_DIR, '厦门历史影像图文详解与标注馆.html'), MIME_TYPES['.html']);
      return;
    }

    // Public frontend assets
    if (pathname === '/' || pathname === '/index.html') {
      serveStaticTextFile(req, res, path.join(PUBLIC_DIR, 'index.html'), MIME_TYPES['.html']);
      return;
    }

    const safePublicAsset = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '').replace(/^[/\\]+/, '');
    const candidatePublic = path.join(PUBLIC_DIR, safePublicAsset);
    if (candidatePublic.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(candidatePublic) && fs.statSync(candidatePublic).isFile()) {
      const ext = path.extname(candidatePublic).toLowerCase();
      serveStaticTextFile(req, res, candidatePublic, MIME_TYPES[ext] || 'application/octet-stream');
      return;
    }

    // SPA fallback to index.html for clean routes
    serveStaticTextFile(req, res, path.join(PUBLIC_DIR, 'index.html'), MIME_TYPES['.html']);
  } catch (err) {
    console.error('[OldAmoy Error]', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    if (!res.writableEnded) {
      res.end('Internal Server Error');
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[OldAmoy] 老厦门历史文献与影像数字档案馆 listening on http://${HOST}:${PORT}`);
});

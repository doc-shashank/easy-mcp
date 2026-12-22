'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const {
  MAX_READ_BYTES,
  MAX_READ_FILES_BATCH,
  MAX_READ_FILES_TOTAL_BYTES,
  bufferToUtf8Text,
  readTextFileAsync,
  extractFileOutline
} = require('../shared/fs-helpers');
const { formatBytesShort, safePrefix, sanitizeFsError, allocateWaterFillingBudget } = require('../shared/output');

function parsePositiveLineNum(v, fallback) {
  if (v === undefined || v === null) return fallback;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 1) throw new Error('start_line and end_line must be positive integers');
  return n;
}

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB ceiling for MCP ImageContent
const MAX_TEXT_BASE64_RAW_FALLBACK_BYTES = 45 * 1024; // 45 KB raw fallback when Pillow is unavailable
const MAX_TEXT_BASE64_CHARS = 90000; // keep text-mode base64 under typical MCP text limits
const DEFAULT_TEXT_BASE64_MAX_WIDTH = 420;
const DEFAULT_GRID_MAX_WIDTH = 640;
const DEFAULT_TEXT_BASE64_QUALITY = 50;
const MAX_IMAGE_GRID_ITEMS = 4;
const MAX_IMAGE_CACHE_ENTRIES = 10;
const imageEncodeCache = new Map();

const WEBP_RESIZE_PY = [
  'import sys, io, json, base64',
  'from PIL import Image',
  'src, max_w, qual, crop_arg = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]',
  'im = Image.open(src)',
  'has_alpha = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)',
  'im = im.convert("RGBA" if has_alpha else "RGB")',
  'if crop_arg:',
  '    cx, cy, cw, ch = [float(v) for v in crop_arg.split(",")]',
  '    x0 = max(0, min(im.width - 1, int(round(cx * im.width))))',
  '    y0 = max(0, min(im.height - 1, int(round(cy * im.height))))',
  '    x1 = max(x0 + 1, min(im.width, int(round((cx + cw) * im.width))))',
  '    y1 = max(y0 + 1, min(im.height, int(round((cy + ch) * im.height))))',
  '    im = im.crop((x0, y0, x1, y1))',
  'if im.width > max_w:',
  '    new_h = max(1, int(round(im.height * max_w / im.width)))',
  '    im = im.resize((max_w, new_h), Image.LANCZOS)',
  'buf = io.BytesIO()',
  'im.save(buf, format="WEBP", quality=qual, method=4)',
  'raw = buf.getvalue()',
  'print(json.dumps({"mimeType": "image/webp", "width": im.width, "height": im.height, "bytes": len(raw), "base64": base64.b64encode(raw).decode("ascii")}))'
].join('\n');

const WEBP_GRID_PY = [
  'import sys, io, json, base64',
  'from PIL import Image, ImageDraw',
  'items = json.loads(sys.argv[1])',
  'max_w, qual = int(sys.argv[2]), int(sys.argv[3])',
  'cols = 2',
  'rows = (len(items) + cols - 1) // cols',
  'gap = 6',
  'header_h = 18',
  'bg = (18, 20, 24)',
  'hdr_bg = (32, 36, 44)',
  'txt_fg = (235, 238, 244)',
  'cell_w = max(64, (max_w - gap * (cols + 1)) // cols)',
  'max_cell_h = cell_w * 2',
  'tiles = []',
  'for idx, item in enumerate(items):',
  '    im = Image.open(item["path"])',
  '    if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):',
  '        im = im.convert("RGBA")',
  '        flat = Image.new("RGB", im.size, bg)',
  '        flat.paste(im, mask=im.split()[-1])',
  '        im = flat',
  '    else:',
  '        im = im.convert("RGB")',
  '    scale = min(cell_w / max(1, im.width), max_cell_h / max(1, im.height))',
  '    if scale < 1.0 or im.width > cell_w:',
  '        nw = max(1, int(round(im.width * scale)))',
  '        nh = max(1, int(round(im.height * scale)))',
  '        im = im.resize((nw, nh), Image.LANCZOS)',
  '    lbl = f"#{idx + 1} " + str(item.get("label", ""))',
  '    max_chars = max(8, (cell_w - 10) // 6)',
  '    if len(lbl) > max_chars:',
  '        lbl = lbl[:max_chars - 1] + "~"',
  '    tiles.append((im, lbl))',
  'row_heights = []',
  'for r in range(rows):',
  '    sl = tiles[r * cols:(r + 1) * cols]',
  '    row_heights.append(header_h + max((t[0].height for t in sl), default=1))',
  'canvas_w = cols * cell_w + gap * (cols + 1)',
  'canvas_h = sum(row_heights) + gap * (rows + 1)',
  'canvas = Image.new("RGB", (canvas_w, canvas_h), bg)',
  'draw = ImageDraw.Draw(canvas)',
  'y = gap',
  'for r in range(rows):',
  '    rh = row_heights[r]',
  '    for c in range(cols):',
  '        i = r * cols + c',
  '        if i >= len(tiles):',
  '            break',
  '        im, lbl = tiles[i]',
  '        x = gap + c * (cell_w + gap)',
  '        draw.rectangle([x, y, x + cell_w - 1, y + header_h - 1], fill=hdr_bg)',
  '        draw.text((x + 5, y + 3), lbl, fill=txt_fg)',
  '        px = x + (cell_w - im.width) // 2',
  '        py = y + header_h + (rh - header_h - im.height) // 2',
  '        canvas.paste(im, (px, py))',
  '    y += rh + gap',
  'buf = io.BytesIO()',
  'canvas.save(buf, format="WEBP", quality=qual, method=4)',
  'raw = buf.getvalue()',
  'print(json.dumps({"mimeType": "image/webp", "width": canvas.width, "height": canvas.height, "bytes": len(raw), "base64": base64.b64encode(raw).decode("ascii")}))'
].join('\n');

function parseNormalizedCrop(crop) {
  if (crop === undefined || crop === null) return null;
  if (!Array.isArray(crop) || crop.length !== 4) {
    throw new Error('crop must be a 4-number array [x, y, width, height] with normalized values in 0..1');
  }
  const nums = crop.map(Number);
  if (nums.some(n => !Number.isFinite(n))) {
    throw new Error('crop values must be finite numbers in 0..1');
  }
  const [x, y, w, h] = nums;
  if (x < 0 || x >= 1 || y < 0 || y >= 1 || w <= 0 || h <= 0) {
    throw new Error('crop [x, y, width, height] must satisfy 0 <= x,y < 1 and width,height > 0');
  }
  const cw = Math.min(w, 1 - x);
  const ch = Math.min(h, 1 - y);
  return [x, y, cw, ch];
}

function encodeCompactWebpBase64Async(absPath, maxWidth, quality, cropNorm = null) {
  const cropArg = cropNorm ? cropNorm.map(n => n.toFixed(6)).join(',') : '';
  const runBin = (bin) => new Promise((resolve, reject) => {
    execFile(
      bin,
      ['-c', WEBP_RESIZE_PY, absPath, String(maxWidth), String(quality), cropArg],
      { windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          err.stderr = stderr;
          return reject(err);
        }
        try {
          const parsed = JSON.parse(String(stdout || '').trim());
          if (!parsed || typeof parsed.base64 !== 'string') {
            return reject(new Error('Invalid WebP encoder output'));
          }
          resolve(parsed);
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
  });
  return runBin(process.platform === 'win32' ? 'python' : 'python3')
    .catch((err) => {
      if (err && err.code === 'ENOENT') {
        return runBin(process.platform === 'win32' ? 'python3' : 'python');
      }
      throw err;
    });
}

function encodeImageGridWebpAsync(items, maxWidth, quality) {
  const itemsJson = JSON.stringify(items);
  const runBin = (bin) => new Promise((resolve, reject) => {
    execFile(
      bin,
      ['-c', WEBP_GRID_PY, itemsJson, String(maxWidth), String(quality)],
      { windowsHide: true, timeout: 20000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          err.stderr = stderr;
          return reject(err);
        }
        try {
          const parsed = JSON.parse(String(stdout || '').trim());
          if (!parsed || typeof parsed.base64 !== 'string') {
            return reject(new Error('Invalid WebP grid encoder output'));
          }
          resolve(parsed);
        } catch (parseErr) {
          reject(parseErr);
        }
      }
    );
  });
  return runBin(process.platform === 'win32' ? 'python' : 'python3')
    .catch((err) => {
      if (err && err.code === 'ENOENT') {
        return runBin(process.platform === 'win32' ? 'python3' : 'python');
      }
      throw err;
    });
}

function detectImageFormat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47 &&
    buf[4] === 0x0D && buf[5] === 0x0A && buf[6] === 0x1A && buf[7] === 0x0A
  ) {
    let dims = null;
    if (buf.length >= 24 && buf.toString('ascii', 12, 16) === 'IHDR') {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) dims = { width, height };
    }
    return { mimeType: 'image/png', dims };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) {
    let dims = null;
    let offset = 2;
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xFF) break;
      while (offset < buf.length && buf[offset] === 0xFF) offset++;
      if (offset >= buf.length) break;
      const marker = buf[offset++];
      if (marker === 0xD9 || marker === 0xDA) break;
      if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) continue;
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;
      if (
        (marker >= 0xC0 && marker <= 0xC3) ||
        (marker >= 0xC5 && marker <= 0xC7) ||
        (marker >= 0xC9 && marker <= 0xCB) ||
        (marker >= 0xCD && marker <= 0xCF)
      ) {
        if (offset + 7 <= buf.length) {
          const height = buf.readUInt16BE(offset + 3);
          const width = buf.readUInt16BE(offset + 5);
          if (width > 0 && height > 0) dims = { width, height };
        }
        break;
      }
      offset += segLen;
    }
    return { mimeType: 'image/jpeg', dims };
  }

  // GIF: GIF87a or GIF89a
  if (
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    const dims = (width > 0 && height > 0) ? { width, height } : null;
    return { mimeType: 'image/gif', dims };
  }

  // WebP: RIFF....WEBP
  if (
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    let dims = null;
    if (buf.length >= 30) {
      const chunk = buf.toString('ascii', 12, 16);
      if (chunk === 'VP8X') {
        const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
        const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
        if (width > 0 && height > 0) dims = { width, height };
      } else if (chunk === 'VP8 ' && buf[23] === 0x9D && buf[24] === 0x01 && buf[25] === 0x2A) {
        const width = buf.readUInt16LE(26) & 0x3FFF;
        const height = buf.readUInt16LE(28) & 0x3FFF;
        if (width > 0 && height > 0) dims = { width, height };
      } else if (chunk === 'VP8L' && buf[20] === 0x2F) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3FFF) + 1;
        const height = ((bits >> 14) & 0x3FFF) + 1;
        if (width > 0 && height > 0) dims = { width, height };
      }
    }
    return { mimeType: 'image/webp', dims };
  }

  // BMP: BM
  if (buf[0] === 0x42 && buf[1] === 0x4D && buf.length >= 26) {
    const width = Math.abs(buf.readInt32LE(18));
    const height = Math.abs(buf.readInt32LE(22));
    const dims = (width > 0 && height > 0) ? { width, height } : null;
    return { mimeType: 'image/bmp', dims };
  }

  return null;
}

const tools = [
    {
      name: 'read_file',

      friendlyName: "Read Single File",

      summary: "Read a UTF-8 text file or a specific 1-based line slice with line numbers.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      const hasRange = (m.startLine != null && m.endLine != null && (m.ranged || a.start_line != null || a.end_line != null))
        || (a.start_line != null || a.end_line != null);
      if (hasRange) {
        const s = m.startLine ?? a.start_line ?? 1;
        const e = m.endLine ?? a.end_line ?? m.totalLines ?? 'end';
        return `Read ${p} #${s} - #${e}`;
      }
      return `Read ${p}`;

      },
      category: 'File Read',
      description: 'Read a UTF-8 text file from the project folder. Returns compact line-numbered content (N|line). Full reads soft-cap at 350 lines / 25 KB; pass start_line and end_line (1-based inclusive) to read specific slices (capped at 1,000 lines / 60 KB per call).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, description: 'Relative path to the file inside the project folder.' },
          start_line: { type: 'number', description: 'Optional 1-based starting line number (inclusive).' },
          end_line: { type: 'number', description: 'Optional 1-based ending line number (inclusive; must be >= start_line).' }
        },
        required: ['path']
      },
      async run({ path: p, start_line, end_line }, _ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const abs = deps.pathGuard.resolveInProject(p);
        deps.pathGuard.assertNotSensitive(abs);
        const rel = deps.pathGuard.relOf(abs);
        let rawText;
        try {
          rawText = await readTextFileAsync(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            throw new Error(`Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          }
          throw deps.fs.wrapFsErr(err, rel);
        }
        const lines = rawText.replace(/\r\n/g, '\n').split('\n');
        const total = lines.length;
        const ranged = start_line !== undefined || end_line !== undefined;
        const start = parsePositiveLineNum(start_line, 1);
        const rawEnd = parsePositiveLineNum(end_line, total);
        if (rawEnd < start) throw new Error('end_line must be >= start_line');
        if (start > total) {
          return {
            text: `File: ${rel} (${total} lines — requested start_line ${start} is past end of file)`,
            meta: { path: rel, startLine: start, endLine: start, totalLines: total, ranged }
          };
        }
        const maxLines = ranged ? 1000 : 350;
        const maxChars = ranged ? 60000 : 25000;
        const requestedEnd = Math.min(total, rawEnd);
        const buildHeader = (endLn, isCapped) => (ranged || isCapped)
          ? `File: ${rel} (lines ${start}-${endLn} of ${total})`
          : `File: ${rel} (${total} lines)`;
        const buildFooter = (endLn) => ranged
          ? `\n\n[Showing lines ${start}-${endLn} of ${total} (capped at ${maxLines} lines / ${(maxChars / 1000).toFixed(0)} KB). Pass start_line=${endLn + 1} to continue.]`
          : `\n\n[Showing lines ${start}-${endLn} of ${total}. Pass start_line/end_line to read more, or use file_outline / search_files to jump to a specific symbol.]`;
        const maxHeaderLen = Math.max(buildHeader(requestedEnd, false).length, buildHeader(requestedEnd, true).length);
        const maxFooterLen = buildFooter(requestedEnd).length;
        const fullBodyBudget = Math.max(0, maxChars - buildHeader(requestedEnd, false).length - 2);
        const cappedBodyBudget = Math.max(0, maxChars - maxHeaderLen - 2 - maxFooterLen);
        const outLines = [];
        let charCount = 0;
        let actualEnd = start - 1;
        let capped = false;
        for (let ln = start; ln <= requestedEnd; ln++) {
          if (outLines.length >= maxLines) { capped = true; break; }
          const formatted = `${ln}|${lines[ln - 1]}`;
          const nextChars = charCount + (outLines.length ? 1 : 0) + formatted.length;
          if (nextChars > fullBodyBudget) {
            capped = true;
            if (outLines.length === 0 && cappedBodyBudget > 0) {
              const clipped = cappedBodyBudget > 1 ? safePrefix(formatted, cappedBodyBudget - 1) + '…' : safePrefix(formatted, cappedBodyBudget);
              outLines.push(clipped);
              charCount = clipped.length;
              actualEnd = ln;
            }
            break;
          }
          outLines.push(formatted);
          charCount = nextChars;
          actualEnd = ln;
        }
        if (capped) {
          while (outLines.length > 0) {
            const h = buildHeader(actualEnd, true);
            const f = buildFooter(actualEnd);
            if (h.length + 2 + charCount + f.length <= maxChars) break;
            if (outLines.length === 1) {
              const room = Math.max(0, maxChars - h.length - 2 - f.length);
              outLines[0] = room > 1 ? safePrefix(outLines[0], room - 1) + '…' : safePrefix(outLines[0], room);
              charCount = outLines[0].length;
              break;
            }
            const popped = outLines.pop();
            charCount -= popped.length + 1;
            actualEnd--;
          }
        }
        const header = buildHeader(actualEnd, capped);
        const footer = capped ? buildFooter(actualEnd) : '';
        return {
          text: `${header}\n\n${outLines.join('\n')}${footer}`,
          meta: { path: rel, startLine: start, endLine: actualEnd, totalLines: total, ranged }
        };
      }
    },
    {
      name: 'read_files',

      friendlyName: "Read Multiple Files",

      summary: "Batch-read up to 20 files or targeted line ranges in a single call.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const items = Array.isArray(m.files) && m.files.length
        ? m.files
        : (Array.isArray(m.paths) && m.paths.length
          ? m.paths.map(p => ({ path: p }))
          : (Array.isArray(a.ranges)
            ? a.ranges.map(r => ({ path: r?.path, startLine: r?.start_line, endLine: r?.end_line, ranged: r?.start_line != null || r?.end_line != null })).filter(x => x.path)
            : (Array.isArray(a.paths) ? a.paths.map(p => ({ path: p })) : [])));
      const parts = items.slice(0, 3).map(it => {
        const ranged = it.ranged !== false && (it.ranged === true || it.startLine != null || it.endLine != null);
        return fileNameOf(it.path) + (ranged && it.startLine != null && it.endLine != null ? ` #${it.startLine} - #${it.endLine}` : '');
      });
      const more = items.length > 3 ? `, +${items.length - 3} more` : '';
      return `Read ${items.length} file${items.length === 1 ? '' : 's'}${parts.length ? ' : ' + parts.join(', ') + more : ''}`;

      },
      category: 'File Read',
      description: 'Read several text files at once (up to 20 files). Pass paths: [string] for whole files or ranges: [{ path, start_line?, end_line? }] for targeted slices. Compact N| line numbers; fairly budgeted up to 60 KB total.',
      inputSchema: {
        type: 'object',
        properties: {
          paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 }, description: 'List of relative file paths to read in full (up to 20).' },
          ranges: {
            type: 'array',
            minItems: 1,
            description: 'List of targeted file slices to read (up to 20); mutually exclusive with paths.',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', minLength: 1, description: 'Relative file path inside the project.' },
                start_line: { type: 'number', description: 'Optional 1-based start line (inclusive).' },
                end_line: { type: 'number', description: 'Optional 1-based end line (inclusive).' }
              },
              required: ['path']
            }
          }
        }
      },
      async run({ paths, ranges }, _ctx, deps) {
        const hasPaths = Array.isArray(paths) && paths.length > 0;
        const hasRanges = Array.isArray(ranges) && ranges.length > 0;
        if (hasPaths && hasRanges) {
          throw new Error('Provide either paths or ranges, not both.');
        }
        const items = [];
        if (hasRanges) {
          for (const r of ranges) {
            if (!r || typeof r.path !== 'string' || !r.path.trim()) throw new Error('Each entry in ranges must have a non-empty string path');
            items.push({ path: r.path, start_line: r.start_line, end_line: r.end_line });
          }
        } else if (hasPaths) {
          for (const p of paths) {
            if (typeof p !== 'string' || !p.trim()) throw new Error('Each entry in paths must be a non-empty string');
            items.push({ path: p });
          }
        } else {
          throw new Error('Provide a non-empty paths array or ranges array');
        }
        if (items.length > MAX_READ_FILES_BATCH) {
          throw new Error(`Too many files in read_files (limit ${MAX_READ_FILES_BATCH} per call)`);
        }
        const projectRoot = deps.getProjectRoot();
        const canonicalRoot = deps.pathGuard.realpathOrAncestor(projectRoot);
        const CUMULATIVE_CHARS = 60000;
        let totalBytes = 0;
        const readPaths = [];
        const fileMetas = [];
        const fileCache = new Map();
        const entries = [];
        let successCount = 0;
        let failedCount = 0;
        const skippedCount = 0;
        let firstError = '';

        // Pass 1: resolve, validate, and collect all entries in request order
        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx];
          const p = item.path;
          try {
            const abs = deps.pathGuard.resolveInProject(p);
            deps.pathGuard.assertNotSensitive(abs);
            const cacheKey = process.platform === 'win32' ? abs.toLowerCase() : abs;
            let cached = fileCache.get(cacheKey);
            if (!cached) {
              const rel = deps.pathGuard.relOf(abs);
              const st = await fs.promises.stat(abs);
              if (st.isDirectory()) {
                const err = new Error('Path is a directory, not a file');
                err.code = 'EISDIR';
                throw err;
              }
              if (st.size > MAX_READ_BYTES) {
                throw new Error(`File too large to read as text (${(st.size / 1048576).toFixed(1)} MB, limit 10 MB)`);
              }
              if (totalBytes + st.size > MAX_READ_FILES_TOTAL_BYTES) {
                throw new Error(`Cumulative read_files size limit (${MAX_READ_FILES_TOTAL_BYTES / 1048576} MB) exceeded`);
              }
              const text = bufferToUtf8Text(await fs.promises.readFile(abs));
              totalBytes += st.size;
              const lines = text.replace(/\r\n/g, '\n').split('\n');
              cached = { rel, lines, total: lines.length };
              fileCache.set(cacheKey, cached);
            }
            const { rel, lines, total } = cached;
            const ranged = item.start_line != null || item.end_line != null;
            const start = parsePositiveLineNum(item.start_line, 1);
            const rawEnd = item.end_line != null ? parsePositiveLineNum(item.end_line, total) : total;
            if (item.end_line != null && rawEnd < start) throw new Error('end_line must be >= start_line');
            if (start > total) {
              successCount++;
              readPaths.push(rel);
              const metaObj = { path: rel, startLine: start, endLine: start, ranged };
              fileMetas.push(metaObj);
              const block = `===== ${rel} (${total} lines — requested start_line ${start} is past end of file) =====`;
              entries.push({ kind: 'fixed', block, fullLen: block.length, metaObj });
              continue;
            }
            const end = Math.min(total, rawEnd);
            successCount++;
            readPaths.push(rel);
            const metaObj = { path: rel, startLine: start, endLine: end, ranged };
            fileMetas.push(metaObj);
            const rangeLabel = ranged ? ` (lines ${start}-${end} of ${total})` : ` (${total} lines)`;
            const fullHeader = `===== ${rel}${rangeLabel} =====`;
            let bodyLen = 0;
            for (let ln = start; ln <= end; ln++) {
              bodyLen += (ln > start ? 1 : 0) + String(ln).length + 1 + lines[ln - 1].length;
            }
            entries.push({
              kind: 'file',
              rel,
              lines,
              total,
              start,
              end,
              ranged,
              metaObj,
              fullLen: fullHeader.length + 1 + bodyLen,
              block: ''
            });
          } catch (e) {
            failedCount++;
            const cleanErr = sanitizeFsError(e, p, projectRoot, canonicalRoot, deps.fs.getExtraRootsForRedaction());
            if (!firstError) firstError = cleanErr;
            const block = `===== ${p} =====\n[error] ${cleanErr}`;
            entries.push({ kind: 'fixed', block, fullLen: block.length });
          }
        }

        const hadError = failedCount > 0;
        const allFailed = failedCount > 0 && successCount === 0;
        let header = '';
        if (failedCount > 0 && successCount > 0) {
          header = `read_files: ${successCount} succeeded, ${failedCount} failed (see [error] entries below)\n\n`;
        }

        // Pass 2: shortest-first water-filling across all entries within CUMULATIVE_CHARS
        const totalSepLen = entries.length > 1 ? (entries.length - 1) * 2 : 0;
        const initialBudget = Math.max(0, CUMULATIVE_CHARS - header.length - totalSepLen);
        allocateWaterFillingBudget(entries, initialBudget, (e) => e.fullLen, (entry, share) => {
          if (entry.kind === 'fixed') {
            if (entry.block.length > share) {
              entry.block = safePrefix(entry.block, share);
            }
            return entry.block.length;
          }
          const { rel, lines, total, start, end, ranged, metaObj } = entry;
          if (entry.fullLen <= share) {
            const formatted = [];
            for (let ln = start; ln <= end; ln++) formatted.push(`${ln}|${lines[ln - 1]}`);
            const rangeLabel = ranged ? ` (lines ${start}-${end} of ${total})` : ` (${total} lines)`;
            entry.block = `===== ${rel}${rangeLabel} =====\n${formatted.join('\n')}`;
            metaObj.endLine = end;
            return entry.block.length;
          }
          // Truncate to fit strictly within share
          const buildFileBlock = (outLines, actualEnd, fileChars) => {
            const rangeLabel = ` (lines ${start}-${actualEnd} of ${total})`;
            const note = `\n[truncated at ${formatBytesShort(fileChars)} — use read_file with start_line=${actualEnd + 1}]`;
            return `===== ${rel}${rangeLabel} =====\n${outLines.join('\n')}${note}`;
          };
          const probeHeaderLen = `===== ${rel} (lines ${start}-${end} of ${total}) =====\n`.length;
          const probeNoteLen = `\n[truncated at 999.9 KB — use read_file with start_line=${end + 1}]`.length;
          const lineBudget = Math.max(0, share - probeHeaderLen - probeNoteLen);
          const formatted = [];
          let fileChars = 0;
          let actualEnd = start - 1;
          for (let ln = start; ln <= end; ln++) {
            const lineStr = `${ln}|${lines[ln - 1]}`;
            const nextChars = fileChars + (formatted.length ? 1 : 0) + lineStr.length;
            if (nextChars > lineBudget) {
              if (formatted.length === 0 && lineBudget > 0) {
                const clipped = lineBudget > 1 ? safePrefix(lineStr, lineBudget - 1) + '…' : safePrefix(lineStr, lineBudget);
                formatted.push(clipped);
                fileChars = clipped.length;
                actualEnd = ln;
              }
              break;
            }
            formatted.push(lineStr);
            fileChars = nextChars;
            actualEnd = ln;
          }
          let block = formatted.length > 0
            ? buildFileBlock(formatted, actualEnd, fileChars)
            : `===== ${rel} (lines ${start}-${start} of ${total}) =====\n[truncated — use read_file with start_line=${start}]`;
          while (block.length > share && formatted.length > 1) {
            const popped = formatted.pop();
            fileChars -= popped.length + 1;
            actualEnd--;
            block = buildFileBlock(formatted, actualEnd, fileChars);
          }
          if (block.length > share) {
            if (formatted.length === 1) {
              const overhead = buildFileBlock([''], actualEnd, fileChars).length;
              const room = Math.max(0, share - overhead);
              formatted[0] = room > 1 ? safePrefix(formatted[0], room - 1) + '…' : safePrefix(formatted[0], room);
              fileChars = formatted[0].length;
              block = buildFileBlock(formatted, actualEnd, fileChars);
            }
            if (block.length > share) {
              block = safePrefix(block, share);
            }
          }
          metaObj.endLine = Math.max(start, actualEnd);
          entry.block = block;
          return entry.block.length;
        });

        const out = entries.map(e => e.block);
        return {
          text: header + out.join('\n\n'),
          meta: {
            paths: readPaths.length ? readPaths : items.map(x => String(x.path)),
            files: fileMetas.length ? fileMetas : items.map(x => ({ path: String(x.path), startLine: x.start_line, endLine: x.end_line, ranged: x.start_line != null || x.end_line != null })),
            totalBytes,
            hadError,
            partialErrors: (failedCount > 0 && successCount > 0) ? failedCount : 0,
            skippedCount
          },
          isError: allFailed,
          error: allFailed ? firstError : ''
        };
      }
    },
    {
      name: 'read_image',

      friendlyName: "Read Image",

      summary: "Read 1 image (or 2-4 images as a labeled contact-sheet grid) as MCP ImageContent or compact text base64.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { fileNameOf }) {
      const gridPaths = Array.isArray(m.paths) && m.paths.length > 0 ? m.paths : (Array.isArray(a.paths) && a.paths.length > 0 ? a.paths : null);
      if (gridPaths) return `Read ${gridPaths.length} images (grid)`;
      const p = fileNameOf(m.path || a.path || '(unknown)');
      return `Read image ${p}`;
      },
      category: 'File Read',
      description: 'Read a raster image file (PNG, JPEG, WebP, GIF, BMP) from the project folder, or pass paths (2-4 images) to stitch them into one labeled contact-sheet grid in a single call. By default returns standard MCP ImageContent (base64 + mimeType) plus metadata. For text-only MCP clients that strip image blocks (such as Gemini), pass as_text_base64: true (defaults: max_width=420 for single image, 640 for grid, quality=50; use crop: [x, y, w, h] in 0..1 on a single image to zoom into fine details instead of passing large widths like 1000+) to get a compact WebP base64 payload in text (MIME + BASE64_START..BASE64_END) to decode and view in your sandbox; if your client can display sandbox images to the user, show the decoded preview inline unless the user asks not to. Max input size: 10 MB per image.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', minLength: 1, description: 'Relative path to a single image file inside the project folder. Mutually exclusive with paths.' },
          paths: {
            type: 'array',
            minItems: 2,
            maxItems: 4,
            items: { type: 'string', minLength: 1 },
            description: 'Optional list of 2-4 relative image paths inside the project folder to stitch into a single labeled 2-column contact-sheet grid. Mutually exclusive with path.'
          },
          as_text_base64: { type: 'boolean', description: 'Optional. If true, return a compact WebP base64 payload inside the text response so text-only MCP clients can decode and view it in a sandbox. Default: false.' },
          max_width: { type: 'number', description: 'Optional max width in pixels (64-1600). Default: 420 for single image, 640 for multi-image grid.' },
          quality: { type: 'number', description: 'Optional WebP quality (20-95). Default: 50.' },
          crop: {
            type: 'array',
            minItems: 4,
            maxItems: 4,
            items: { type: 'number' },
            description: 'Optional normalized crop box [x, y, width, height] with values in 0..1 (single-image as_text_base64 mode only) to inspect a region at high detail without increasing base64 size.'
          }
        }
      },
      async run({ path: p, paths, as_text_base64 = false, max_width, quality, crop }, _ctx, deps) {
        const hasPath = p !== undefined && p !== null && String(p).trim() !== '';
        const hasPaths = Array.isArray(paths) && paths.length > 0;
        if (hasPath && hasPaths) {
          throw new Error('Provide either path or paths, not both');
        }
        if (!hasPath && !hasPaths) {
          throw new Error('Provide either path (single image) or paths (2-4 images)');
        }

        if (hasPaths) {
          if (paths.length < 2 || paths.length > MAX_IMAGE_GRID_ITEMS) {
            throw new Error(`paths must contain between 2 and ${MAX_IMAGE_GRID_ITEMS} image paths`);
          }
          if (crop !== undefined && crop !== null) {
            throw new Error('crop is only supported for single-image path, not multi-image paths');
          }
          const validated = [];
          for (const rawPath of paths) {
            if (!rawPath || !String(rawPath).trim()) {
              throw new Error('Every entry in paths must be a non-empty string');
            }
            const absItem = deps.pathGuard.resolveInProject(rawPath);
            deps.pathGuard.assertNotSensitive(absItem);
            const relItem = deps.pathGuard.relOf(absItem);
            let stItem;
            try {
              stItem = await fs.promises.stat(absItem);
            } catch (err) {
              if (err && err.code === 'ENOENT') {
                throw new Error(`Not found: ${rawPath}.${await deps.fs.suggestNearbyFilesAsync(absItem)}`);
              }
              throw deps.fs.wrapFsErr(err, relItem);
            }
            if (stItem.isDirectory()) {
              const err = new Error('Path is a directory, not an image file');
              err.code = 'EISDIR';
              throw deps.fs.wrapFsErr(err, relItem);
            }
            if (stItem.size === 0) {
              throw new Error(`Image file is empty: ${relItem}`);
            }
            if (stItem.size > MAX_IMAGE_BYTES) {
              throw new Error(`Image file too large (${(stItem.size / 1048576).toFixed(1)} MB; max ${(MAX_IMAGE_BYTES / 1048576).toFixed(0)} MB): ${relItem}`);
            }
            let bufItem;
            try {
              bufItem = await fs.promises.readFile(absItem);
            } catch (err) {
              throw deps.fs.wrapFsErr(err, relItem);
            }
            const detectedItem = detectImageFormat(bufItem);
            if (!detectedItem) {
              throw new Error(`Unsupported or invalid image format for "${relItem}". Supported formats: PNG, JPEG, WebP, GIF, BMP.`);
            }
            validated.push({
              abs: absItem,
              rel: relItem,
              label: path.basename(relItem),
              mtimeMs: stItem.mtimeMs,
              size: stItem.size
            });
          }

          const targetWidth = max_width !== undefined
            ? Math.min(1600, Math.max(200, Math.floor(Number(max_width) || DEFAULT_GRID_MAX_WIDTH)))
            : DEFAULT_GRID_MAX_WIDTH;
          const targetQuality = quality !== undefined
            ? Math.min(95, Math.max(20, Math.floor(Number(quality) || DEFAULT_TEXT_BASE64_QUALITY)))
            : DEFAULT_TEXT_BASE64_QUALITY;

          const cacheKey = `grid|${validated.map(v => `${v.abs}:${v.mtimeMs}:${v.size}`).join('|')}|${targetWidth}|${targetQuality}`;
          let outMime = 'image/webp';
          let outBase64 = '';
          let outWidth = null;
          let outHeight = null;
          let outBytes = 0;
          let cached = false;
          let encodeMs = 0;

          const hit = imageEncodeCache.get(cacheKey);
          if (hit) {
            imageEncodeCache.delete(cacheKey);
            imageEncodeCache.set(cacheKey, hit);
            outMime = hit.mimeType;
            outBase64 = hit.base64;
            outWidth = hit.width;
            outHeight = hit.height;
            outBytes = hit.bytes;
            cached = true;
          } else {
            const tEnc0 = Date.now();
            try {
              const encoded = await encodeImageGridWebpAsync(
                validated.map(v => ({ path: v.abs, label: v.label })),
                targetWidth,
                targetQuality
              );
              encodeMs = Date.now() - tEnc0;
              outMime = encoded.mimeType;
              outBase64 = encoded.base64;
              outWidth = encoded.width;
              outHeight = encoded.height;
              outBytes = encoded.bytes;
            } catch (encErr) {
              encodeMs = Date.now() - tEnc0;
              throw new Error(`Multi-image contact-sheet grid requires Python + Pillow: ${encErr.message}`);
            }
            if (as_text_base64 && outBase64.length > MAX_TEXT_BASE64_CHARS) {
              throw new Error(`Encoded grid base64 payload too large (${outBase64.length} chars > ${MAX_TEXT_BASE64_CHARS}). Retry with a smaller max_width (e.g. 560) or lower quality (e.g. 45).`);
            }
            imageEncodeCache.set(cacheKey, {
              mimeType: outMime,
              base64: outBase64,
              width: outWidth,
              height: outHeight,
              bytes: outBytes,
              transcoded: true
            });
            if (imageEncodeCache.size > MAX_IMAGE_CACHE_ENTRIES) {
              const oldestKey = imageEncodeCache.keys().next().value;
              imageEncodeCache.delete(oldestKey);
            }
          }

          const rels = validated.map(v => v.rel);
          const outDimsStr = (outWidth && outHeight) ? `, ${outWidth}x${outHeight}` : '';
          const timingStr = cached ? 'cached' : `${encodeMs}ms`;
          const labelsList = validated.map((v, idx) => `#${idx + 1} ${v.label}`).join(', ');
          const textSummary = `Image grid (${validated.length} images: ${labelsList}) (${outMime}${outDimsStr}, ${formatBytesShort(outBytes)}, base64=${outBase64.length} chars, ${timingStr})`;

          if (as_text_base64) {
            const payloadText = `${textSummary}\nMIME: ${outMime}\nBASE64_START\n${outBase64}\nBASE64_END`;
            return {
              text: textSummary,
              content: [
                { type: 'text', text: payloadText }
              ],
              meta: {
                paths: rels,
                grid: true,
                mimeType: outMime,
                bytes: outBytes,
                asTextBase64: true,
                encodeMs,
                cached,
                ...(outWidth && outHeight ? { width: outWidth, height: outHeight } : {})
              }
            };
          }

          return {
            text: textSummary,
            content: [
              { type: 'image', data: outBase64, mimeType: outMime },
              { type: 'text', text: textSummary }
            ],
            meta: {
              paths: rels,
              grid: true,
              mimeType: outMime,
              bytes: outBytes,
              encodeMs,
              cached,
              ...(outWidth && outHeight ? { width: outWidth, height: outHeight } : {})
            }
          };
        }

        const cropNorm = parseNormalizedCrop(crop);
        const abs = deps.pathGuard.resolveInProject(p);
        deps.pathGuard.assertNotSensitive(abs);
        const rel = deps.pathGuard.relOf(abs);
        let st;
        try {
          st = await fs.promises.stat(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            throw new Error(`Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          }
          throw deps.fs.wrapFsErr(err, rel);
        }
        if (st.isDirectory()) {
          const err = new Error('Path is a directory, not an image file');
          err.code = 'EISDIR';
          throw deps.fs.wrapFsErr(err, rel);
        }
        if (st.size === 0) {
          throw new Error(`Image file is empty: ${rel}`);
        }
        if (st.size > MAX_IMAGE_BYTES) {
          throw new Error(`Image file too large (${(st.size / 1048576).toFixed(1)} MB; max ${(MAX_IMAGE_BYTES / 1048576).toFixed(0)} MB): ${rel}`);
        }
        let buf;
        try {
          buf = await fs.promises.readFile(abs);
        } catch (err) {
          throw deps.fs.wrapFsErr(err, rel);
        }
        const detected = detectImageFormat(buf);
        if (!detected) {
          throw new Error(`Unsupported or invalid image format for "${rel}". Supported formats: PNG, JPEG, WebP, GIF, BMP.`);
        }
        const { mimeType, dims } = detected;
        const dimsStr = dims ? `, ${dims.width}x${dims.height}` : '';
        const summaryText = `Image: ${rel} (${mimeType}${dimsStr}, ${formatBytesShort(buf.length)})`;

        if (as_text_base64) {
          const targetWidth = max_width !== undefined
            ? Math.min(1600, Math.max(64, Math.floor(Number(max_width) || DEFAULT_TEXT_BASE64_MAX_WIDTH)))
            : DEFAULT_TEXT_BASE64_MAX_WIDTH;
          const targetQuality = quality !== undefined
            ? Math.min(95, Math.max(20, Math.floor(Number(quality) || DEFAULT_TEXT_BASE64_QUALITY)))
            : DEFAULT_TEXT_BASE64_QUALITY;
          const cropKey = cropNorm ? cropNorm.map(n => n.toFixed(4)).join(',') : '';
          const cacheKey = `${abs}|${st.mtimeMs}|${st.size}|${targetWidth}|${targetQuality}|${cropKey}`;
          let outMime = mimeType;
          let outBase64 = '';
          let outWidth = dims ? dims.width : null;
          let outHeight = dims ? dims.height : null;
          let outBytes = buf.length;
          let transcoded = false;
          let cached = false;
          let encodeMs = 0;

          const hit = imageEncodeCache.get(cacheKey);
          if (hit) {
            imageEncodeCache.delete(cacheKey);
            imageEncodeCache.set(cacheKey, hit);
            outMime = hit.mimeType;
            outBase64 = hit.base64;
            outWidth = hit.width;
            outHeight = hit.height;
            outBytes = hit.bytes;
            transcoded = hit.transcoded;
            cached = true;
          } else {
            const tEnc0 = Date.now();
            try {
              const encoded = await encodeCompactWebpBase64Async(abs, targetWidth, targetQuality, cropNorm);
              encodeMs = Date.now() - tEnc0;
              outMime = encoded.mimeType;
              outBase64 = encoded.base64;
              outWidth = encoded.width;
              outHeight = encoded.height;
              outBytes = encoded.bytes;
              transcoded = true;
            } catch (encErr) {
              encodeMs = Date.now() - tEnc0;
              if (!cropNorm && buf.length <= MAX_TEXT_BASE64_RAW_FALLBACK_BYTES) {
                outBase64 = buf.toString('base64');
              } else {
                throw new Error(`as_text_base64${cropNorm ? ' with crop' : ''} requires Python + Pillow${cropNorm ? '' : ` for images larger than 45 KB (${formatBytesShort(buf.length)})`}: ${encErr.message}`);
              }
            }
            if (outBase64.length > MAX_TEXT_BASE64_CHARS) {
              throw new Error(`Encoded base64 payload too large (${outBase64.length} chars > ${MAX_TEXT_BASE64_CHARS}). Retry with a smaller max_width (e.g. 420), lower quality (e.g. 50), or use crop.`);
            }
            imageEncodeCache.set(cacheKey, {
              mimeType: outMime,
              base64: outBase64,
              width: outWidth,
              height: outHeight,
              bytes: outBytes,
              transcoded
            });
            if (imageEncodeCache.size > MAX_IMAGE_CACHE_ENTRIES) {
              const oldestKey = imageEncodeCache.keys().next().value;
              imageEncodeCache.delete(oldestKey);
            }
          }
          const outDimsStr = (outWidth && outHeight) ? `, ${outWidth}x${outHeight}` : '';
          const timingStr = cached ? 'cached' : `${encodeMs}ms`;
          const cropStr = cropNorm ? `, crop=[${cropNorm.map(n => Number(n.toFixed(2))).join(',')}]` : '';
          const textSummary = `Image: ${rel} (${outMime}${outDimsStr}, ${formatBytesShort(outBytes)}, base64=${outBase64.length} chars, ${timingStr}${cropStr}${transcoded ? `, from ${mimeType}${dimsStr}` : ''})`;
          const payloadText = `${textSummary}\nMIME: ${outMime}\nBASE64_START\n${outBase64}\nBASE64_END`;
          return {
            text: textSummary,
            content: [
              { type: 'text', text: payloadText }
            ],
            meta: {
              path: rel,
              mimeType: outMime,
              bytes: outBytes,
              asTextBase64: true,
              encodeMs,
              cached,
              ...(cropNorm ? { crop: cropNorm } : {}),
              ...(outWidth && outHeight ? { width: outWidth, height: outHeight } : {})
            }
          };
        }

        return {
          text: summaryText,
          content: [
            { type: 'image', data: buf.toString('base64'), mimeType },
            { type: 'text', text: summaryText }
          ],
          meta: {
            path: rel,
            mimeType,
            bytes: buf.length,
            ...(dims ? { width: dims.width, height: dims.height } : {})
          }
        };
      }
    },
    {
      name: 'file_outline',

      friendlyName: "File Outline",

      summary: "Extract functions, classes, exports, or headings with line numbers.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      const p = fileNameOf(m.path || a.path || '(unknown)');
      return `Checked outline of ${p}`;

      },
      category: 'File Read',
      description: 'Extract structural symbols (functions, classes, methods, exports, headings, or top-level JSON/YAML keys) with 1-based line numbers without reading the entire body. Supports JS/TS, C#/.csproj/.sln, Python, Go, Rust, Java, C/C++, SQL, Markdown, JSON, YAML, and generic source files.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Relative path to the source or config file to outline.' } },
        required: ['path']
      },
      async run({ path: p }, _ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const abs = deps.pathGuard.resolveInProject(p);
        deps.pathGuard.assertNotSensitive(abs);
        const rel = deps.pathGuard.relOf(abs);
        let rawText;
        try {
          rawText = await readTextFileAsync(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          throw deps.fs.wrapFsErr(err, rel);
        }
        const noteStr = '\n\n[note: outline capped at 200 symbols / 15 KB]';
        const totalLinesEst = rawText.replace(/\r\n/g, '\n').split('\n').length;
        const headerEstLen = `Outline: ${rel} (200 symbols, ${totalLinesEst} lines)`.length;
        const bodyBudget = Math.max(0, 15000 - headerEstLen - 2 - noteStr.length);
        const { symbols, truncated, totalLines } = extractFileOutline(rawText, abs, bodyBudget);
        const header = `Outline: ${rel} (${symbols.length} symbol${symbols.length === 1 ? '' : 's'}, ${totalLines} lines)`;
        const body = symbols.length ? symbols.join('\n') : '(no top-level symbols detected)';
        const note = truncated ? noteStr : '';
        return {
          text: `${header}\n\n${body}${note}`,
          meta: { path: rel, symbolCount: symbols.length, totalLines }
        };
      }
    },
    {
      name: 'get_file_info',

      friendlyName: "Get File Info",

      summary: "Get size, file/directory type, and timestamps for a path.",

      annotations: {"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false},

      formatSummary(a, m, { isDot, fileNameOf }) {
      return `Checked file info of ${fileNameOf(m.path || a.path || '(unknown)')}`;

      },
      category: 'File Read',
      description: 'Get size, type and timestamps for a file or folder.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string', minLength: 1, description: 'Relative path to the file or directory.' } },
        required: ['path']
      },
      async run({ path: p }, _ctx, deps) {
        if (!String(p).trim()) throw new Error('path must be a non-empty string');
        const abs = deps.pathGuard.resolveInProject(p);
        deps.pathGuard.assertNotSensitive(abs);
        const rel = deps.pathGuard.relOf(abs);
        let st;
        try {
          st = await fs.promises.stat(abs);
        } catch (err) {
          if (err && err.code === 'ENOENT') throw new Error(`Not found: ${p}.${await deps.fs.suggestNearbyFilesAsync(abs)}`);
          throw deps.fs.wrapFsErr(err, rel);
        }
        const modified = st.mtime.toISOString();
        const created = st.birthtime.toISOString();
        const infoType = st.isDirectory() ? 'directory' : 'file';
        return {
          text: JSON.stringify({ path: rel, type: infoType, size: st.size, modified, created }, null, 2),
          meta: { path: rel, type: infoType, size: st.size, modified, created }
        };
      }
    },
];

module.exports = { tools };

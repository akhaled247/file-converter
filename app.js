'use strict';

/* ------------------------------------------------------------------ */
/* Library URLs (loaded lazily, on first use, from CDNs)              */
/* ------------------------------------------------------------------ */
const LIBS = {
  pdfLib: 'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js',
  pdfJs: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  pdfJsWorker: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  jszip: 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
  mammoth: 'https://unpkg.com/mammoth@1.8.0/mammoth.browser.min.js',
  sheetjs: 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js',
};

/* FFmpeg.wasm 0.12 runs its core in a worker without SharedArrayBuffer,
   so it works on GitHub Pages, which cannot send COOP/COEP headers. */
const FFMPEG_ESM_URL = 'https://esm.sh/@ffmpeg/ffmpeg@0.12.15';
const FFMPEG_UTIL_URL = 'https://esm.sh/@ffmpeg/util@0.12.2';
const FFMPEG_WORKER_URL = 'https://esm.sh/@ffmpeg/ffmpeg@0.12.15/es2022/dist/esm/worker.bundle.mjs';
const FFMPEG_CORE_BASE = 'https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm';

const scriptCache = new Map();

function loadScript(url, isReady) {
  if (isReady && isReady()) return Promise.resolve();
  if (scriptCache.has(url)) return scriptCache.get(url);
  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = url;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      scriptCache.delete(url);
      reject(new Error(`Failed to load library: ${url}`));
    };
    document.head.appendChild(script);
  });
  scriptCache.set(url, promise);
  return promise;
}

const loadPdfLib = () => loadScript(LIBS.pdfLib, () => window.PDFLib).then(() => window.PDFLib);
const loadJsZip = () => loadScript(LIBS.jszip, () => window.JSZip).then(() => window.JSZip);
const loadSheetJs = () => loadScript(LIBS.sheetjs, () => window.XLSX).then(() => window.XLSX);

async function loadPdfJs() {
  await loadScript(LIBS.pdfJs, () => window.pdfjsLib);
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = LIBS.pdfJsWorker;
  return window.pdfjsLib;
}

/* ------------------------------------------------------------------ */
/* State                                                              */
/* ------------------------------------------------------------------ */
const state = { files: [], outputs: [], busy: false };
let nextId = 1;

const $ = (id) => document.getElementById(id);
const els = {
  dropzone: $('dropzone'),
  fileInput: $('fileInput'),
  workspace: $('workspace'),
  fileList: $('fileList'),
  outputs: $('outputs'),
  outputList: $('outputList'),
  progressWrap: $('progressWrap'),
  progressBar: $('progressBar'),
  statusText: $('statusText'),
  logList: $('logList'),
  mediaFormat: $('mediaFormat'),
};

/* ------------------------------------------------------------------ */
/* File classification                                                */
/* ------------------------------------------------------------------ */
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg', 'ico']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus', 'aif', 'aiff']);
const VIDEO_EXTS = new Set(['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v', '3gp', 'mpeg', 'mpg']);
const TEXT_EXTS = new Set(['txt', 'md', 'html', 'htm', 'css', 'js', 'json', 'csv', 'xml', 'log']);
const DOC_EXTS = new Set(['docx']);
const SHEET_EXTS = new Set(['xlsx', 'xls', 'ods']);

const extOf = (name) => {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
};
const baseOf = (name) => {
  const i = name.lastIndexOf('.');
  return i < 0 ? name : name.slice(0, i);
};
const categoryOf = (file) => {
  const ext = extOf(file.name);
  if (ext === 'pdf') return 'pdf';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (ext === 'zip') return 'zip';
  if (DOC_EXTS.has(ext)) return 'docx';
  if (SHEET_EXTS.has(ext)) return 'sheet';
  if (TEXT_EXTS.has(ext)) return 'text';
  return 'other';
};
const filesOf = (cat) => state.files.filter((e) => categoryOf(e.file) === cat).map((e) => e.file);

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

/* ------------------------------------------------------------------ */
/* Progress / logging / outputs                                       */
/* ------------------------------------------------------------------ */
function setProgress(percent, message) {
  els.progressBar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  if (message) els.statusText.textContent = message;
}
function log(message) {
  const li = document.createElement('li');
  li.textContent = message;
  els.logList.appendChild(li);
  els.logList.scrollTop = els.logList.scrollHeight;
}
function showProgress() { els.progressWrap.hidden = false; }

function addOutput(blob, name) {
  const url = URL.createObjectURL(blob);
  state.outputs.push({ blob, name, url });
  renderOutputs();
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function runJob(label, task) {
  if (state.busy) return;
  state.busy = true;
  document.querySelectorAll('button, select, input').forEach((el) => { el.disabled = true; });
  showProgress();
  els.logList.innerHTML = '';
  setProgress(0, label);
  try {
    await task();
    if (!els.statusText.textContent.startsWith('Done')) setProgress(100, 'Done.');
  } catch (err) {
    console.error(err);
    log(`Error: ${err.message || err}`);
    setProgress(0, 'Stopped with an error — details below.');
  } finally {
    state.busy = false;
    document.querySelectorAll('button, select, input').forEach((el) => { el.disabled = false; });
    renderControls();
  }
}

/* ------------------------------------------------------------------ */
/* Rendering                                                          */
/* ------------------------------------------------------------------ */
function renderFiles() {
  els.workspace.hidden = state.files.length === 0;
  els.fileList.innerHTML = '';
  for (const entry of state.files) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.className = 'file-name';
    name.textContent = entry.file.name;
    const meta = document.createElement('span');
    meta.className = 'file-meta';
    meta.textContent = `${categoryOf(entry.file)} · ${formatBytes(entry.file.size)}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove-btn';
    remove.dataset.remove = String(entry.id);
    remove.title = 'Remove file';
    remove.textContent = '✕';
    li.append(name, meta, remove);
    els.fileList.appendChild(li);
  }
}

const MEDIA_LABELS = {
  mp3: 'MP3 (audio)', wav: 'WAV (audio)', ogg: 'OGG (audio)', flac: 'FLAC (audio)',
  m4a: 'M4A (audio)', mp4: 'MP4 (video)', webm: 'WebM (video)', mov: 'MOV (video)', gif: 'GIF (video)',
};

function renderControls() {
  const has = (cat) => state.files.some((e) => categoryOf(e.file) === cat);
  $('imageCard').hidden = !has('image');
  $('pdfCard').hidden = !(has('pdf') || has('image'));
  $('mediaCard').hidden = !(has('audio') || has('video'));
  $('docsCard').hidden = !(has('docx') || has('sheet') || state.files.some(
    (e) => ['json', 'csv'].includes(extOf(e.file.name))));
  $('extractZipBtn').hidden = !has('zip');
  $('mergePdfsBtn').disabled = filesOf('pdf').length < 2;
  $('rotatePdfsBtn').disabled = !has('pdf');
  $('splitPdfBtn').disabled = !has('pdf');
  $('extractTextBtn').disabled = !has('pdf');
  $('pdfToImagesBtn').disabled = !has('pdf');
  $('imagesToPdfBtn').disabled = !has('image');

  const options = [];
  if (has('audio')) options.push('mp3', 'wav', 'ogg', 'flac', 'm4a');
  if (has('video')) options.push('mp4', 'webm', 'mov', 'gif', 'mp3', 'wav', 'ogg', 'flac', 'm4a');
  const signature = options.join(',');
  if (els.mediaFormat.dataset.sig !== signature) {
    els.mediaFormat.dataset.sig = signature;
    els.mediaFormat.innerHTML = '';
    for (const opt of options) {
      const el = document.createElement('option');
      el.value = opt;
      el.textContent = MEDIA_LABELS[opt] || opt;
      els.mediaFormat.appendChild(el);
    }
    els.mediaFormat.value = has('video') && !has('audio') ? 'mp4' : 'mp3';
  }
}

function renderOutputs() {
  els.outputs.hidden = state.outputs.length === 0;
  $('downloadAllBtn').disabled = state.outputs.length < 2;
  els.outputList.innerHTML = '';
  for (const out of state.outputs) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = out.url;
    a.download = out.name;
    a.textContent = `⬇ ${out.name}`;
    const meta = document.createElement('span');
    meta.className = 'file-meta';
    meta.textContent = formatBytes(out.blob.size);
    li.append(a, meta);
    els.outputList.appendChild(li);
  }
}

function renderAll() { renderFiles(); renderControls(); }

/* ------------------------------------------------------------------ */
/* Adding / removing files                                            */
/* ------------------------------------------------------------------ */
function addFiles(fileList) {
  for (const file of fileList) {
    const duplicate = state.files.some(
      (e) => e.file.name === file.name && e.file.size === file.size && e.file.lastModified === file.lastModified);
    if (!duplicate) state.files.push({ id: nextId++, file });
  }
  renderAll();
}

els.fileList.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-remove]');
  if (!btn) return;
  state.files = state.files.filter((e) => e.id !== Number(btn.dataset.remove));
  renderAll();
});

$('clearBtn').addEventListener('click', () => {
  state.files = [];
  for (const out of state.outputs) URL.revokeObjectURL(out.url);
  state.outputs = [];
  renderAll();
  renderOutputs();
});

$('browseBtn').addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => {
  addFiles(els.fileInput.files);
  els.fileInput.value = '';
});
els.dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); els.fileInput.click(); }
});
for (const type of ['dragenter', 'dragover']) {
  els.dropzone.addEventListener(type, (event) => { event.preventDefault(); els.dropzone.classList.add('drag-over'); });
}
for (const type of ['dragleave', 'drop']) {
  els.dropzone.addEventListener(type, (event) => { event.preventDefault(); els.dropzone.classList.remove('drag-over'); });
}
els.dropzone.addEventListener('drop', (event) => addFiles(event.dataTransfer.files));
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());
document.addEventListener('paste', (event) => {
  if (event.clipboardData?.files?.length) addFiles(event.clipboardData.files);
});

/* ------------------------------------------------------------------ */
/* Image helpers                                                      */
/* ------------------------------------------------------------------ */
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('browser could not decode this image')); };
    img.src = url;
  });
}

function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('image encoding failed'))),
      type, quality);
  });
}

async function rasterizeImage(file, maxDimension = 0) {
  const img = await loadImage(file);
  let width = img.naturalWidth || img.width || 1024;
  let height = img.naturalHeight || img.height || 1024;
  if (maxDimension > 0 && Math.max(width, height) > maxDimension) {
    const s = maxDimension / Math.max(width, height);
    width = Math.round(width * s);
    height = Math.round(height * s);
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, width);
  canvas.height = Math.max(1, height);
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/* ------------------------------------------------------------------ */
/* Image conversions                                                  */
/* ------------------------------------------------------------------ */
const IMAGE_MIME = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };
const IMAGE_EXT_OUT = { png: 'png', jpeg: 'jpg', webp: 'webp' };

$('imageQuality').addEventListener('input', (e) => { $('imageQualityOut').textContent = `${e.target.value}%`; });

$('convertImagesBtn').addEventListener('click', () => runJob('Converting images…', async () => {
  const format = $('imageFormat').value;
  const scale = parseFloat($('imageScale').value);
  const quality = Number($('imageQuality').value) / 100;
  const images = filesOf('image');
  let done = 0;
  for (const file of images) {
    try {
      const img = await loadImage(file);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round((img.naturalWidth || img.width) * scale));
      canvas.height = Math.max(1, Math.round((img.naturalHeight || img.height) * scale));
      const ctx = canvas.getContext('2d');
      if (format === 'jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const blob = await canvasToBlob(canvas, IMAGE_MIME[format], quality);
      if (format === 'webp' && blob.type !== 'image/webp') {
        throw new Error('this browser cannot encode WebP');
      }
      addOutput(blob, `${baseOf(file.name)}.${IMAGE_EXT_OUT[format]}`);
      log(`Converted ${file.name}`);
    } catch (err) {
      log(`Skipped ${file.name}: ${err.message}`);
    }
    done++;
    setProgress((done / images.length) * 100, `Converting images… ${done}/${images.length}`);
  }
}));

/* ------------------------------------------------------------------ */
/* PDF tools                                                          */
/* ------------------------------------------------------------------ */
async function openPdf(file) {
  const pdfjs = await loadPdfJs();
  return pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
}

$('mergePdfsBtn').addEventListener('click', () => runJob('Merging PDFs…', async () => {
  const { PDFDocument } = await loadPdfLib();
  const merged = await PDFDocument.create();
  const pdfs = filesOf('pdf');
  for (let i = 0; i < pdfs.length; i++) {
    const doc = await PDFDocument.load(await pdfs[i].arrayBuffer());
    const pages = await merged.copyPages(doc, doc.getPageIndices());
    pages.forEach((p) => merged.addPage(p));
    setProgress(((i + 1) / pdfs.length) * 100, `Merging… ${i + 1}/${pdfs.length}`);
  }
  const bytes = await merged.save();
  addOutput(new Blob([bytes], { type: 'application/pdf' }), 'merged.pdf');
  log(`Merged ${pdfs.length} PDFs`);
}));

$('rotatePdfsBtn').addEventListener('click', () => runJob('Rotating PDFs…', async () => {
  const { PDFDocument, degrees } = await loadPdfLib();
  const delta = Number($('rotateDegrees').value);
  const pdfs = filesOf('pdf');
  for (let i = 0; i < pdfs.length; i++) {
    try {
      const doc = await PDFDocument.load(await pdfs[i].arrayBuffer());
      for (const page of doc.getPages()) {
        page.setRotation(degrees((page.getRotation().angle + delta) % 360));
      }
      addOutput(new Blob([await doc.save()], { type: 'application/pdf' }),
        `${baseOf(pdfs[i].name)}-rotated${delta}.pdf`);
      log(`Rotated ${pdfs[i].name}`);
    } catch (err) { log(`Skipped ${pdfs[i].name}: ${err.message}`); }
    setProgress(((i + 1) / pdfs.length) * 100, 'Rotating…');
  }
}));

$('splitPdfBtn').addEventListener('click', () => runJob('Splitting PDFs…', async () => {
  const { PDFDocument } = await loadPdfLib();
  const JSZip = await loadJsZip();
  const pdfs = filesOf('pdf');
  for (let i = 0; i < pdfs.length; i++) {
    try {
      const doc = await PDFDocument.load(await pdfs[i].arrayBuffer());
      if (doc.getPageCount() === 1) {
        addOutput(new Blob([await doc.save()], { type: 'application/pdf' }), pdfs[i].name);
        continue;
      }
      const zip = new JSZip();
      for (let p = 0; p < doc.getPageCount(); p++) {
        const single = await PDFDocument.create();
        const [page] = await single.copyPages(doc, [p]);
        single.addPage(page);
        zip.file(`page-${String(p + 1).padStart(3, '0')}.pdf`, await single.save());
      }
      addOutput(await zip.generateAsync({ type: 'blob' }), `${baseOf(pdfs[i].name)}-pages.zip`);
      log(`Split ${pdfs[i].name} into ${doc.getPageCount()} pages`);
    } catch (err) { log(`Skipped ${pdfs[i].name}: ${err.message}`); }
    setProgress(((i + 1) / pdfs.length) * 100, 'Splitting…');
  }
}));

$('pdfToImagesBtn').addEventListener('click', () => runJob('Rendering PDF pages…', async () => {
  const format = $('pdfImageFormat').value;
  const scale = parseFloat($('pdfImageScale').value);
  const quality = Number($('imageQuality').value) / 100;
  const pdfs = filesOf('pdf');
  for (const file of pdfs) {
    try {
      const doc = await openPdf(file);
      for (let p = 1; p <= doc.numPages; p++) {
        const page = await doc.getPage(p);
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const ctx = canvas.getContext('2d');
        if (format === 'jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
        await page.render({ canvasContext: ctx, viewport }).promise;
        const blob = await canvasToBlob(canvas, IMAGE_MIME[format], quality);
        addOutput(blob, `${baseOf(file.name)}-page-${String(p).padStart(3, '0')}.${IMAGE_EXT_OUT[format]}`);
        setProgress((p / doc.numPages) * 100, `Rendering ${file.name}… page ${p}/${doc.numPages}`);
      }
      log(`Rendered ${file.name}`);
    } catch (err) { log(`Skipped ${file.name}: ${err.message}`); }
  }
}));

$('extractTextBtn').addEventListener('click', () => runJob('Extracting text…', async () => {
  const pdfs = filesOf('pdf');
  for (let i = 0; i < pdfs.length; i++) {
    try {
      const doc = await openPdf(pdfs[i]);
      const pages = [];
      for (let p = 1; p <= doc.numPages; p++) {
        const content = await (await doc.getPage(p)).getTextContent();
        pages.push(content.items.map((item) => item.str).join(' '));
      }
      addOutput(new Blob([pages.join('\n\n')], { type: 'text/plain;charset=utf-8' }),
        `${baseOf(pdfs[i].name)}.txt`);
      log(`Extracted text from ${pdfs[i].name}`);
    } catch (err) { log(`Skipped ${pdfs[i].name}: ${err.message}`); }
    setProgress(((i + 1) / pdfs.length) * 100, 'Extracting text…');
  }
}));

$('imagesToPdfBtn').addEventListener('click', () => runJob('Building PDF from images…', async () => {
  const { PDFDocument } = await loadPdfLib();
  const doc = await PDFDocument.create();
  const images = filesOf('image');
  for (let i = 0; i < images.length; i++) {
    try {
      const raw = new Uint8Array(await images[i].arrayBuffer());
      let embedded;
      if (raw[0] === 0xff && raw[1] === 0xd8) {
        embedded = await doc.embedJpg(raw);
      } else {
        const canvas = await rasterizeImage(images[i], 2000);
        const pngBlob = await canvasToBlob(canvas, 'image/png');
        embedded = await doc.embedPng(new Uint8Array(await pngBlob.arrayBuffer()));
      }
      const { width, height } = embedded;
      const page = doc.addPage([width, height]);
      page.drawImage(embedded, { x: 0, y: 0, width, height });
    } catch (err) { log(`Skipped ${images[i].name}: ${err.message}`); }
    setProgress(((i + 1) / images.length) * 100, 'Building PDF…');
  }
  addOutput(new Blob([await doc.save()], { type: 'application/pdf' }), 'images.pdf');
}));

/* ------------------------------------------------------------------ */
/* Archives                                                           */
/* ------------------------------------------------------------------ */
$('zipSelectedBtn').addEventListener('click', () => runJob('Creating ZIP…', async () => {
  const JSZip = await loadJsZip();
  const zip = new JSZip();
  const used = new Set();
  for (const entry of state.files) {
    let name = entry.file.name;
    let n = 1;
    while (used.has(name)) { used.add(name); name = `${baseOf(entry.file.name)}-${n++}.${extOf(entry.file.name)}`; }
    used.add(name);
    zip.file(name, entry.file);
  }
  addOutput(await zip.generateAsync({ type: 'blob' }), 'selected-files.zip');
  log(`Zipped ${state.files.length} file(s)`);
}));

$('extractZipBtn').addEventListener('click', () => runJob('Extracting ZIP…', async () => {
  const JSZip = await loadJsZip();
  const zips = filesOf('zip');
  for (const file of zips) {
    try {
      const zip = await JSZip.loadAsync(file);
      const names = Object.values(zip.files).filter((f) => !f.dir).map((f) => f.name).sort();
      for (const name of names) {
        const blob = await zip.file(name).async('blob');
        addOutput(blob, `${baseOf(file.name)}__${name.replaceAll('/', '__')}`);
      }
      log(`Extracted ${names.length} file(s) from ${file.name}`);
    } catch (err) { log(`Skipped ${file.name}: ${err.message}`); }
  }
}));

/* ------------------------------------------------------------------ */
/* Audio / video via ffmpeg.wasm                                      */
/* ------------------------------------------------------------------ */
let ffmpegInstance = null;

async function ensureFfmpeg() {
  if (ffmpegInstance) return ffmpegInstance;
  const [{ FFmpeg }, { toBlobURL }] = await Promise.all([
    import(FFMPEG_ESM_URL),
    import(FFMPEG_UTIL_URL),
  ]);
  ffmpegInstance = new FFmpeg();
  ffmpegInstance.on('progress', ({ progress }) => {
    if (progress >= 0) setProgress(Math.round(progress * 100), 'Converting with FFmpeg…');
  });
  setProgress(2, 'Loading FFmpeg core (~25 MB, first use only)…');
  await ffmpegInstance.load({
    classWorkerURL: await toBlobURL(FFMPEG_WORKER_URL, 'text/javascript'),
    coreURL: await toBlobURL(`${FFMPEG_CORE_BASE}/ffmpeg-core.js`, 'text/javascript'),
    wasmURL: await toBlobURL(`${FFMPEG_CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm'),
  });
  return ffmpegInstance;
}

const MEDIA_MIME = {
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', gif: 'image/gif',
};
const AUDIO_OUT = new Set(['mp3', 'wav', 'ogg', 'flac', 'm4a']);
const VIDEO_OUT = new Set(['mp4', 'webm', 'mov', 'gif', 'mp3', 'wav', 'ogg', 'flac', 'm4a']);

function mediaArgs(target, bitrate, input, output) {
  const pre = ['-y', '-i', input];
  switch (target) {
    case 'mp3': return [...pre, '-vn', '-c:a', 'libmp3lame', '-b:a', bitrate, output];
    case 'wav': return [...pre, '-vn', '-c:a', 'pcm_s16le', output];
    case 'ogg': return [...pre, '-vn', '-c:a', 'libvorbis', '-q:a', '5', output];
    case 'flac': return [...pre, '-vn', '-c:a', 'flac', output];
    case 'm4a': return [...pre, '-vn', '-c:a', 'aac', '-b:a', bitrate, output];
    case 'mp4': return [...pre, '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-movflags', '+faststart', output];
    case 'mov': return [...pre, '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', output];
    case 'webm': return [...pre, '-c:v', 'libvpx-vp9', '-b:v', '0', '-c:a', 'libopus', output];
    case 'gif': return [...pre, '-vf', 'fps=12,scale=480:-1:flags=lanczos', '-preset', 'fast', output];
    default: throw new Error(`Unsupported target format: ${target}`);
  }
}

$('convertMediaBtn').addEventListener('click', () => runJob('Converting media…', async () => {
  const target = $('mediaFormat').value;
  const bitrate = $('mediaBitrate').value;
  const ffmpeg = await ensureFfmpeg();
  const media = state.files.map((e) => e.file).filter((f) => ['audio', 'video'].includes(categoryOf(f)));
  for (let i = 0; i < media.length; i++) {
    const file = media[i];
    const cat = categoryOf(file);
    const allowed = cat === 'audio' ? AUDIO_OUT : VIDEO_OUT;
    if (!allowed.has(target)) { log(`Skipped ${file.name}: cannot convert ${cat} to ${target}`); continue; }
    const input = `input${i}.${extOf(file.name) || (cat === 'audio' ? 'mp3' : 'mp4')}`;
    const output = `output${i}.${target}`;
    try {
      await ffmpeg.writeFile(input, new Uint8Array(await file.arrayBuffer()));
      const code = await ffmpeg.exec(mediaArgs(target, bitrate, input, output));
      if (code !== 0) throw new Error('FFmpeg failed');
      const data = await ffmpeg.readFile(output);
      addOutput(new Blob([data], { type: MEDIA_MIME[target] || 'application/octet-stream' }),
        `${baseOf(file.name)}.${target}`);
      log(`Converted ${file.name} → ${target}`);
    } catch (err) {
      log(`Skipped ${file.name}: conversion failed (${err.message || 'unsupported codec'})`);
    } finally {
      try { await ffmpeg.deleteFile(input); } catch { /* already gone */ }
      try { await ffmpeg.deleteFile(output); } catch { /* already gone */ }
    }
    setProgress(((i + 1) / media.length) * 100, `Converting media… ${i + 1}/${media.length}`);
  }
}));

/* ------------------------------------------------------------------ */
/* CSV helpers                                                        */
/* ------------------------------------------------------------------ */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else { quoted = false; }
      } else { field += c; }
    } else if (c === '"' && field === '') {
      quoted = true;
    } else if (c === ',') {
      row.push(field); field = '';
    } else if (c === '\n') {
      row.push(field); rows.push(row); row = []; field = '';
    } else if (c !== '\r') {
      field += c;
    }
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

function csvToObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const headers = rows[0];
  return rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, i) => { obj[h] = r[i] ?? ''; });
    return obj;
  });
}

function escapeCsv(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function objectsToCsv(rows) {
  if (!rows.length) return '';
  const headers = [];
  for (const r of rows) {
    if (r && typeof r === 'object') {
      for (const k of Object.keys(r)) if (!headers.includes(k)) headers.push(k);
    }
  }
  if (!headers.length) return rows.map((r) => escapeCsv(r)).join('\n');
  const lines = [headers.map(escapeCsv).join(',')];
  for (const r of rows) lines.push(headers.map((h) => escapeCsv(r?.[h])).join(','));
  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Documents & data                                                   */
/* ------------------------------------------------------------------ */
$('convertDocsBtn').addEventListener('click', () => runJob('Converting documents…', async () => {
  const docs = state.files.map((e) => e.file).filter((f) => ['docx', 'sheet'].includes(categoryOf(f)));
  for (const file of docs) {
    try {
      if (categoryOf(file) === 'docx') {
        await loadScript(LIBS.mammoth, () => window.mammoth);
        const { value } = await window.mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() });
        addOutput(new Blob([value], { type: 'text/plain;charset=utf-8' }), `${baseOf(file.name)}.txt`);
      } else {
        const XLSX = await loadSheetJs();
        const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
        const csv = XLSX.utils.sheet_to_csv(wb.Sheets[wb.SheetNames[0]]);
        addOutput(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${baseOf(file.name)}.csv`);
      }
      log(`Converted ${file.name}`);
    } catch (err) { log(`Skipped ${file.name}: ${err.message}`); }
  }
}));

$('convertTextBtn').addEventListener('click', () => runJob('Converting data files…', async () => {
  const targets = state.files.map((e) => e.file)
    .filter((f) => ['json', 'csv'].includes(extOf(f.name)));
  for (const file of targets) {
    try {
      const text = await file.text();
      if (extOf(file.name) === 'json') {
        const value = JSON.parse(text);
        addOutput(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }),
          `${baseOf(file.name)}-formatted.json`);
        if (Array.isArray(value)) {
          addOutput(new Blob([objectsToCsv(value)], { type: 'text/csv;charset=utf-8' }),
            `${baseOf(file.name)}.csv`);
        }
      } else {
        const rows = csvToObjects(text);
        addOutput(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }),
          `${baseOf(file.name)}.json`);
        const XLSX = await loadSheetJs();
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Sheet1');
        const data = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
        addOutput(new Blob([data], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        }), `${baseOf(file.name)}.xlsx`);
      }
      log(`Converted ${file.name}`);
    } catch (err) { log(`Skipped ${file.name}: ${err.message}`); }
  }
}));

/* ------------------------------------------------------------------ */
/* Download all outputs                                               */
/* ------------------------------------------------------------------ */
$('downloadAllBtn').addEventListener('click', () => runJob('Packing results…', async () => {
  const JSZip = await loadJsZip();
  const zip = new JSZip();
  const used = new Set();
  for (const out of state.outputs) {
    let name = out.name;
    let n = 1;
    while (used.has(name)) { used.add(name); name = `${baseOf(out.name)}-${n++}.${extOf(out.name)}`; }
    used.add(name);
    zip.file(name.replaceAll('/', '__'), out.blob);
  }
  const blob = await zip.generateAsync({ type: 'blob' });
  downloadBlob(blob, 'converted-files.zip');
  log('Downloaded all results as converted-files.zip');
}));

renderAll();

'use strict';

// Libraries load from CDNs only when a tool needs them.
const LIBS = {
  pdfLib: 'https://unpkg.com/pdf-lib@1.17.1/dist/pdf-lib.min.js',
  pdfJs: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  pdfJsWorker: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  jszip: 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
  mammoth: 'https://unpkg.com/mammoth@1.8.0/mammoth.browser.min.js',
  sheetjs: 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js',
};

// FFmpeg.wasm 0.12 does not need SharedArrayBuffer, so it works on
// GitHub Pages, which cannot send COOP/COEP headers.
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

// Files and results held in memory while the page is open.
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
  progressTrack: $('progressTrack'),
  statusText: $('statusText'),
  logList: $('logList'),
  mediaFormat: $('mediaFormat'),
};

// Which tool a file belongs to, based on its extension.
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

// Progress messages, logging, and finished results.
function setProgress(percent, message, indeterminate = false) {
  const bar = els.progressBar;
  bar.classList.toggle('indeterminate', indeterminate);
  if (indeterminate) {
    bar.style.width = '';
    els.progressTrack.removeAttribute('aria-valuenow');
  } else {
    const clamped = Math.max(0, Math.min(100, Math.round(percent || 0)));
    bar.style.width = `${clamped}%`;
    els.progressTrack.setAttribute('aria-valuenow', String(clamped));
  }
  if (message) els.statusText.textContent = message;
}

let progressTimer = null;

function stopElapsedTimer() {
  if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
}

function startElapsedTimer(label) {
  stopElapsedTimer();
  const started = Date.now();
  const tick = () => {
    const seconds = Math.round((Date.now() - started) / 1000);
    setProgress(null, `${label} ${seconds}s elapsed…`, true);
  };
  tick();
  progressTimer = setInterval(tick, 1000);
}

function yieldToBrowser() {
  return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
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
  document.querySelectorAll('button, select, input, textarea').forEach((el) => { if (el.id !== 'themeToggle' && !el.classList.contains('tab-btn')) el.disabled = true; });
  showProgress();
  els.logList.innerHTML = '';
  setProgress(0, label);
  try {
    await task();
    if (!els.statusText.textContent.startsWith('Done')) setProgress(100, 'Done.');
  } catch (err) {
    console.error(err);
    log(`Error: ${err.message || err}`);
    setProgress(0, 'Stopped with an error. Details are below.');
  } finally {
    stopElapsedTimer();
    state.busy = false;
    document.querySelectorAll('button, select, input, textarea').forEach((el) => { if (el.id !== 'themeToggle' && !el.classList.contains('tab-btn')) el.disabled = false; });
    renderControls();
  }
}

// Show and hide tool cards for the current files.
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

// Add files from the picker, drag and drop, or paste.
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

// Decode images and draw them to a canvas.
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

// PNG, JPG, and WebP conversion, with optional resizing.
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
    setProgress((done / images.length) * 100, `Converting ${file.name}… (${done + 1}/${images.length})`);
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

// PDF tools.
async function openPdf(file) {
  const pdfjs = await loadPdfJs();
  return pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
}

$('mergePdfsBtn').addEventListener('click', () => runJob('Merging PDFs…', async () => {
  const { PDFDocument } = await loadPdfLib();
  const merged = await PDFDocument.create();
  const pdfs = filesOf('pdf');
  for (let i = 0; i < pdfs.length; i++) {
    setProgress((i / pdfs.length) * 100, `Merging ${pdfs[i].name}… (${i + 1}/${pdfs.length})`);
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
    setProgress((i / pdfs.length) * 100, `Rotating ${pdfs[i].name}… (${i + 1}/${pdfs.length})`);
    try {
      const doc = await PDFDocument.load(await pdfs[i].arrayBuffer());
      for (const page of doc.getPages()) {
        page.setRotation(degrees((page.getRotation().angle + delta) % 360));
      }
      addOutput(new Blob([await doc.save()], { type: 'application/pdf' }),
        `${baseOf(pdfs[i].name)}-rotated${delta}.pdf`);
      log(`Rotated ${pdfs[i].name}`);
    } catch (err) { log(`Skipped ${pdfs[i].name}: ${err.message}`); }
    setProgress(((i + 1) / pdfs.length) * 100, `Rotating… ${i + 1}/${pdfs.length}`);
  }
}));

$('splitPdfBtn').addEventListener('click', () => runJob('Splitting PDFs…', async () => {
  const { PDFDocument } = await loadPdfLib();
  const JSZip = await loadJsZip();
  const pdfs = filesOf('pdf');
  const loaded = [];
  for (let i = 0; i < pdfs.length; i++) {
    setProgress((i / pdfs.length) * 100, `Reading ${pdfs[i].name}… (${i + 1}/${pdfs.length})`, true);
    try {
      loaded.push({ file: pdfs[i], doc: await PDFDocument.load(await pdfs[i].arrayBuffer()) });
    } catch (err) { log(`Skipped ${pdfs[i].name}: ${err.message}`); }
  }
  const totalPages = loaded.reduce((sum, e) => sum + e.doc.getPageCount(), 0);
  if (!totalPages) throw new Error('No readable PDFs were found.');
  let pagesDone = 0;
  for (const { file, doc } of loaded) {
    const count = doc.getPageCount();
    if (count === 1) {
      addOutput(new Blob([await doc.save()], { type: 'application/pdf' }), file.name);
      pagesDone++;
      setProgress((pagesDone / totalPages) * 100, `Split ${file.name}… ${pagesDone}/${totalPages} pages`);
      continue;
    }
    const zip = new JSZip();
    const base = pagesDone / totalPages;
    for (let p = 0; p < count; p++) {
      setProgress(((pagesDone + p) / totalPages) * 100, `Splitting ${file.name}… page ${p + 1}/${count}`);
      const single = await PDFDocument.create();
      const [page] = await single.copyPages(doc, [p]);
      single.addPage(page);
      zip.file(`page-${String(p + 1).padStart(3, '0')}.pdf`, await single.save());
    }
    pagesDone += count;
    const segment = count / totalPages;
    const blob = await zip.generateAsync({ type: 'blob' }, (meta) => {
      setProgress((base + (meta.percent / 100) * segment) * 100, `Packing pages from ${file.name}… ${Math.round(meta.percent)}%`);
    });
    addOutput(blob, `${baseOf(file.name)}-pages.zip`);
    log(`Split ${file.name} into ${count} pages`);
    setProgress((pagesDone / totalPages) * 100, `Split ${file.name}… ${pagesDone}/${totalPages} pages`);
  }
}));

$('pdfToImagesBtn').addEventListener('click', () => runJob('Rendering PDF pages…', async () => {
  const format = $('pdfImageFormat').value;
  const scale = parseFloat($('pdfImageScale').value);
  const quality = Number($('imageQuality').value) / 100;
  const pdfs = filesOf('pdf');
  const loaded = [];
  for (let i = 0; i < pdfs.length; i++) {
    setProgress((i / pdfs.length) * 100, `Reading ${pdfs[i].name}… (${i + 1}/${pdfs.length})`, true);
    try { loaded.push({ file: pdfs[i], doc: await openPdf(pdfs[i]) }); }
    catch (err) { log(`Skipped ${pdfs[i].name}: ${err.message}`); }
  }
  const totalPages = loaded.reduce((sum, e) => sum + e.doc.numPages, 0);
  let pagesDone = 0;
  for (const { file, doc } of loaded) {
    try {
      for (let p = 1; p <= doc.numPages; p++) {
        setProgress((pagesDone / totalPages) * 100, `Rendering ${file.name}… page ${p}/${doc.numPages}`);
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
        pagesDone++;
        setProgress((pagesDone / totalPages) * 100, `Rendering ${file.name}… page ${p}/${doc.numPages}`);
      }
      log(`Rendered ${file.name}`);
    } catch (err) { log(`Skipped ${file.name}: ${err.message}`); }
  }
}));

$('extractTextBtn').addEventListener('click', () => runJob('Extracting text…', async () => {
  const pdfs = filesOf('pdf');
  const loaded = [];
  for (let i = 0; i < pdfs.length; i++) {
    setProgress((i / pdfs.length) * 100, `Reading ${pdfs[i].name}… (${i + 1}/${pdfs.length})`, true);
    try { loaded.push({ file: pdfs[i], doc: await openPdf(pdfs[i]) }); }
    catch (err) { log(`Skipped ${pdfs[i].name}: ${err.message}`); }
  }
  const totalPages = loaded.reduce((sum, e) => sum + e.doc.numPages, 0);
  let pagesDone = 0;
  for (const { file, doc } of loaded) {
    try {
      const pages = [];
      for (let p = 1; p <= doc.numPages; p++) {
        setProgress((pagesDone / totalPages) * 100, `Extracting text from ${file.name}… page ${p}/${doc.numPages}`);
        const content = await (await doc.getPage(p)).getTextContent();
        pages.push(content.items.map((item) => item.str).join(' '));
        pagesDone++;
      }
      addOutput(new Blob([pages.join('\n\n')], { type: 'text/plain;charset=utf-8' }),
        `${baseOf(file.name)}.txt`);
      log(`Extracted text from ${file.name}`);
      setProgress((pagesDone / totalPages) * 100, `Extracted text from ${file.name}… ${pagesDone}/${totalPages} pages`);
    } catch (err) { log(`Skipped ${file.name}: ${err.message}`); }
  }
}));

$('imagesToPdfBtn').addEventListener('click', () => runJob('Building PDF from images…', async () => {
  const { PDFDocument } = await loadPdfLib();
  const doc = await PDFDocument.create();
  const images = filesOf('image');
  for (let i = 0; i < images.length; i++) {
    setProgress((i / images.length) * 100, `Adding ${images[i].name}… (${i + 1}/${images.length})`);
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

// ZIP creation and extraction.
$('zipSelectedBtn').addEventListener('click', () => runJob('Creating ZIP…', async () => {
  const JSZip = await loadJsZip();
  const zip = new JSZip();
  const used = new Set();
  for (let i = 0; i < state.files.length; i++) {
    const entry = state.files[i];
    setProgress((i / state.files.length) * 20, `Adding ${entry.file.name}… (${i + 1}/${state.files.length})`);
    let name = entry.file.name;
    let n = 1;
    while (used.has(name)) { used.add(name); name = `${baseOf(entry.file.name)}-${n++}.${extOf(entry.file.name)}`; }
    used.add(name);
    zip.file(name, entry.file);
  }
  const blob = await zip.generateAsync({ type: 'blob' }, (meta) => {
    setProgress(20 + meta.percent * 0.8, `Creating ZIP… ${Math.round(meta.percent)}%`);
  });
  addOutput(blob, 'selected-files.zip');
  log(`Zipped ${state.files.length} file(s)`);
}));

$('extractZipBtn').addEventListener('click', () => runJob('Extracting ZIP…', async () => {
  const JSZip = await loadJsZip();
  const zips = filesOf('zip');
  const loaded = [];
  let total = 0;
  for (let i = 0; i < zips.length; i++) {
    setProgress((i / zips.length) * 20, `Reading ${zips[i].name}… (${i + 1}/${zips.length})`, true);
    try {
      const zip = await JSZip.loadAsync(zips[i]);
      const names = Object.values(zip.files).filter((f) => !f.dir).map((f) => f.name).sort();
      loaded.push({ file: zips[i], zip, names });
      total += names.length;
    } catch (err) { log(`Skipped ${zips[i].name}: ${err.message}`); }
  }
  let done = 0;
  for (const { file, zip, names } of loaded) {
    try {
      for (const name of names) {
        setProgress((done / total) * 100, `Extracting ${name} from ${file.name}… (${done + 1}/${total})`);
        const blob = await zip.file(name).async('blob');
        addOutput(blob, `${baseOf(file.name)}__${name.replaceAll('/', '__')}`);
        done++;
      }
      log(`Extracted ${names.length} file(s) from ${file.name}`);
      setProgress((done / total) * 100, `Extracting… ${done}/${total} files`);
    } catch (err) { log(`Skipped ${file.name}: ${err.message}`); }
  }
}));

// FFmpeg.wasm. The core downloads once, on first use.
let ffmpegInstance = null;
let ffmpegProgressCallback = null;

async function ensureFfmpeg() {
  if (ffmpegInstance) return ffmpegInstance;
  const [{ FFmpeg }, { toBlobURL }] = await Promise.all([
    import(FFMPEG_ESM_URL),
    import(FFMPEG_UTIL_URL),
  ]);
  ffmpegInstance = new FFmpeg();
  ffmpegInstance.on('progress', ({ progress }) => {
    if (progress >= 0 && ffmpegProgressCallback) ffmpegProgressCallback(progress);
  });
  setProgress(null, 'Loading FFmpeg core (~25 MB, first use only)…', true);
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
    setProgress((i / media.length) * 100, `Converting ${file.name}… (${i + 1}/${media.length})`);
    if (!allowed.has(target)) {
      log(`Skipped ${file.name}: cannot convert ${cat} to ${target}`);
      setProgress(((i + 1) / media.length) * 100, `Converting media… ${i + 1}/${media.length}`);
      continue;
    }
    const input = `input${i}.${extOf(file.name) || (cat === 'audio' ? 'mp3' : 'mp4')}`;
    const output = `output${i}.${target}`;
    try {
      await ffmpeg.writeFile(input, new Uint8Array(await file.arrayBuffer()));
      ffmpegProgressCallback = (p) => {
        setProgress(((i + p) / media.length) * 100, `Converting ${file.name}… ${Math.round(p * 100)}%`);
      };
      const code = await ffmpeg.exec(mediaArgs(target, bitrate, input, output));
      if (code !== 0) throw new Error('FFmpeg failed');
      const data = await ffmpeg.readFile(output);
      addOutput(new Blob([data], { type: MEDIA_MIME[target] || 'application/octet-stream' }),
        `${baseOf(file.name)}.${target}`);
      log(`Converted ${file.name} → ${target}`);
    } catch (err) {
      log(`Skipped ${file.name}: conversion failed (${err.message || 'unsupported codec'})`);
    } finally {
      ffmpegProgressCallback = null;
      try { await ffmpeg.deleteFile(input); } catch { /* already gone */ }
      try { await ffmpeg.deleteFile(output); } catch { /* already gone */ }
    }
    setProgress(((i + 1) / media.length) * 100, `Converting media… ${i + 1}/${media.length}`);
  }
}));

// A small CSV reader and writer. SheetJS handles spreadsheets.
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

// DOCX, spreadsheet, JSON, and CSV conversions.
$('convertDocsBtn').addEventListener('click', () => runJob('Converting documents…', async () => {
  const docs = state.files.map((e) => e.file).filter((f) => ['docx', 'sheet'].includes(categoryOf(f)));
  for (let i = 0; i < docs.length; i++) {
    const file = docs[i];
    setProgress((i / docs.length) * 100, `Converting ${file.name}… (${i + 1}/${docs.length})`);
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
    setProgress(((i + 1) / docs.length) * 100, `Converting documents… ${i + 1}/${docs.length}`);
  }
}));

$('convertTextBtn').addEventListener('click', () => runJob('Converting data files…', async () => {
  const targets = state.files.map((e) => e.file)
    .filter((f) => ['json', 'csv'].includes(extOf(f.name)));
  for (let i = 0; i < targets.length; i++) {
    const file = targets[i];
    setProgress((i / targets.length) * 100, `Converting ${file.name}… (${i + 1}/${targets.length})`);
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
    setProgress(((i + 1) / targets.length) * 100, `Converting data files… ${i + 1}/${targets.length}`);
  }
}));

// Put all current results in one ZIP and download it.
$('downloadAllBtn').addEventListener('click', () => runJob('Packing results…', async () => {
  const JSZip = await loadJsZip();
  const zip = new JSZip();
  const used = new Set();
  for (let i = 0; i < state.outputs.length; i++) {
    const out = state.outputs[i];
    setProgress((i / state.outputs.length) * 20, `Packing ${out.name}… (${i + 1}/${state.outputs.length})`);
    let name = out.name;
    let n = 1;
    while (used.has(name)) { used.add(name); name = `${baseOf(out.name)}-${n++}.${extOf(out.name)}`; }
    used.add(name);
    zip.file(name.replaceAll('/', '__'), out.blob);
  }
  const blob = await zip.generateAsync({ type: 'blob' }, (meta) => {
    setProgress(20 + meta.percent * 0.8, `Packing results… ${Math.round(meta.percent)}%`);
  });
  downloadBlob(blob, 'converted-files.zip');
  log('Downloaded all results as converted-files.zip');
}));

// Transcripts: subtitles or pasted captions to markdown, and speech to text.
const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.2';

function cleanCaptionText(text) {
  return String(text || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseTimestampToken(token) {
  if (!token) return null;
  const parts = String(token).trim().replace(',', '.').split(':');
  if (!parts.length || parts.some((p) => Number.isNaN(parseFloat(p)))) return null;
  return parts.reduce((total, part) => total * 60 + parseFloat(part), 0);
}

function formatTimestamp(seconds) {
  if (seconds === null || seconds === undefined || Number.isNaN(seconds)) return '';
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(sec).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

function parseCueBlocks(text) {
  const cues = [];
  for (const block of text.replace(/\r\n?/g, '\n').split(/\n{2,}/)) {
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const idx = lines.findIndex((l) => l.includes('-->'));
    if (idx < 0) continue;
    const [startToken, endToken] = lines[idx].split('-->').map((p) => p.trim().split(/\s+/)[0]);
    const cueText = cleanCaptionText(lines.slice(idx + 1).join(' '));
    if (cueText) {
      cues.push({
        start: parseTimestampToken(startToken),
        end: parseTimestampToken(endToken),
        text: cueText,
      });
    }
  }
  return cues;
}

function parseTimedtextJson(text) {
  const data = JSON.parse(text);
  const cues = [];
  for (const event of data.events || []) {
    const cueText = cleanCaptionText((event.segs || []).map((s) => s.utf8 || '').join(''));
    if (!cueText) continue;
    const start = (event.tStartMs || 0) / 1000;
    cues.push({
      start,
      end: event.dDurationMs ? start + event.dDurationMs / 1000 : null,
      text: cueText,
    });
  }
  return cues;
}

function parsePastedTranscript(text) {
  const cues = [];
  let pendingStart = null;
  let plain = [];
  const flushPlain = () => {
    const joined = cleanCaptionText(plain.join(' '));
    if (joined) cues.push({ start: null, end: null, text: joined });
    plain = [];
  };
  const stampRe = /^(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d{1,3})?)\s*(.*)$/;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) { flushPlain(); pendingStart = null; continue; }
    const match = line.match(stampRe);
    if (match && !match[2]) {
      flushPlain();
      pendingStart = parseTimestampToken(match[1]);
    } else if (match && match[2]) {
      flushPlain();
      cues.push({ start: parseTimestampToken(match[1]), end: null, text: cleanCaptionText(match[2]) });
      pendingStart = null;
    } else if (pendingStart !== null) {
      cues.push({ start: pendingStart, end: null, text: cleanCaptionText(line) });
      pendingStart = null;
    } else {
      plain.push(line);
    }
  }
  flushPlain();
  return cues;
}

function dedupeCues(cues) {
  const out = [];
  for (const cue of cues) {
    const words = cue.text.split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    if (out.length) {
      const last = out[out.length - 1];
      const lastWords = last.text.split(/\s+/).filter(Boolean);
      let overlap = 0;
      const maxK = Math.min(lastWords.length, words.length);
      for (let k = maxK; k > 0; k--) {
        if (lastWords.slice(-k).join(' ') === words.slice(0, k).join(' ')) { overlap = k; break; }
      }
      if (overlap === words.length) {
        const withinWindow = cue.start === null || last.end === null || cue.start <= last.end + 0.5;
        if (withinWindow) continue;
      } else if (overlap > 0) {
        last.text = `${last.text} ${words.slice(overlap).join(' ')}`;
        if (cue.end !== null && cue.end !== undefined) last.end = cue.end;
        continue;
      }
    }
    out.push({ ...cue, text: words.join(' ') });
  }
  return out;
}

function cuesToMarkdown(cues, title, format) {
  const lines = [`# ${title || 'Transcript'}`, ''];
  if (format === 'paragraphs') {
    let paragraph = '';
    const flush = () => { if (paragraph) { lines.push(paragraph, ''); paragraph = ''; } };
    for (const cue of cues) {
      paragraph = paragraph ? `${paragraph} ${cue.text}` : cue.text;
      if (paragraph.length > 260 || /[.!?]["')\]]?$/.test(paragraph)) flush();
    }
    flush();
  } else {
    for (const cue of cues) {
      lines.push(cue.start === null || cue.start === undefined
        ? cue.text
        : `[${formatTimestamp(cue.start)}] ${cue.text}`);
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function showChosenFile(inputId, labelId) {
  const input = $(inputId);
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    $(labelId).textContent = file ? `${file.name} (${formatBytes(file.size)})` : '';
  });
}
showChosenFile('speechFileInput', 'speechFileName');
showChosenFile('subtitleFileInput', 'subtitleFileName');

$('convertTranscriptBtn').addEventListener('click', () => runJob('Making markdown transcript…', async () => {
  const file = $('subtitleFileInput').files?.[0];
  const pasted = $('transcriptPaste').value;
  const text = file ? await file.text() : pasted;
  if (!text.trim()) throw new Error('Choose a subtitle file or paste caption text first.');
  setProgress(20, 'Parsing captions…');
  await yieldToBrowser();

  let cues;
  const trimmed = text.trim();
  if (file && extOf(file.name) === 'json' || trimmed.startsWith('{')) {
    try { cues = parseTimedtextJson(text); }
    catch { cues = parseCueBlocks(text); }
  } else if (text.includes('-->')) {
    cues = parseCueBlocks(text);
  } else {
    cues = parsePastedTranscript(text);
  }
  setProgress(55, 'Cleaning up caption lines…');
  await yieldToBrowser();
  if ($('dedupeCaptions').checked) cues = dedupeCues(cues);
  cues = cues.filter((c) => c.text);
  if (!cues.length) throw new Error('No captions or transcript text were found in that input.');

  setProgress(80, 'Formatting markdown…');
  await yieldToBrowser();
  const title = $('transcriptTitle').value.trim() || (file ? baseOf(file.name) : 'Transcript');
  const outName = file ? `${baseOf(file.name)}.md` : 'transcript.md';
  addOutput(new Blob([cuesToMarkdown(cues, title, $('transcriptFormat').value)],
    { type: 'text/markdown;charset=utf-8' }), outName);
  log(`Made ${outName} from ${file ? file.name : 'pasted text'}`);
  setProgress(100, 'Done.');
}));

async function decodeSpeechAudio(file) {
  const ffmpeg = await ensureFfmpeg();
  const ext = (extOf(file.name) || 'media').replace(/[^a-z0-9]/gi, '') || 'media';
  const input = `speech-input.${ext}`;
  const output = 'speech-output.wav';
  await ffmpeg.writeFile(input, new Uint8Array(await file.arrayBuffer()));
  try {
    ffmpegProgressCallback = (p) => {
      setProgress(5 + Math.round(p * 10), `Preparing the audio… ${Math.round(p * 100)}%`);
    };
    const code = await ffmpeg.exec(['-y', '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-f', 'wav', output]);
    if (code !== 0) throw new Error('FFmpeg could not read this file');
    const data = await ffmpeg.readFile(output);
    const buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const probe = new OfflineCtx(1, 1, 16000);
    let decoded;
    try {
      decoded = await probe.decodeAudioData(buffer.slice(0));
    } catch {
      decoded = await new (window.AudioContext || window.webkitAudioContext)().decodeAudioData(buffer.slice(0));
    }
    if (decoded.sampleRate === 16000) return decoded.getChannelData(0);
    const ctx = new OfflineCtx(1, Math.ceil(decoded.duration * 16000), 16000);
    const source = ctx.createBufferSource();
    source.buffer = decoded;
    source.connect(ctx.destination);
    source.start();
    return (await ctx.startRendering()).getChannelData(0);
  } finally {
    ffmpegProgressCallback = null;
    try { await ffmpeg.deleteFile(input); } catch { /* already gone */ }
    try { await ffmpeg.deleteFile(output); } catch { /* already gone */ }
  }
}

let speechTranscriber = null;
let speechModelId = '';

async function loadTranscriber(modelId, onProgress) {
  if (speechTranscriber && speechModelId === modelId) return speechTranscriber;
  const { pipeline, env } = await import(TRANSFORMERS_URL);
  if (env) {
    env.allowLocalModels = false;
    if (env.backends?.onnx?.wasm) env.backends.onnx.wasm.numThreads = 1;
  }
  const options = { dtype: 'q8', progress_callback: onProgress };
  try {
    speechTranscriber = await pipeline('automatic-speech-recognition', modelId, options);
  } catch {
    speechTranscriber = await pipeline('automatic-speech-recognition', modelId, { ...options, device: 'wasm' });
  }
  speechModelId = modelId;
  return speechTranscriber;
}

$('transcribeBtn').addEventListener('click', () => runJob('Transcribing speech…', async () => {
  const file = $('speechFileInput').files?.[0];
  if (!file) throw new Error('Choose an audio or video file first.');

  setProgress(5, 'Preparing the audio…');
  const audio = await decodeSpeechAudio(file);

  setProgress(10, 'Downloading the speech model. This only happens the first time you pick this model…');
  const transcriber = await loadTranscriber($('whisperModel').value, (info) => {
    if (info.status === 'progress' || info.status === 'progress_total') {
      const pct = typeof info.progress === 'number' ? info.progress : 0;
      setProgress(15 + Math.round(pct * 0.35), `Downloading the speech model… ${Math.round(pct)}%`);
    }
  });

  startElapsedTimer('Transcribing…');
  const result = await transcriber(audio, {
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: true,
  });

  let cues = [];
  if (Array.isArray(result?.chunks)) {
    cues = result.chunks
      .map((c) => ({ start: c.timestamp?.[0] ?? null, end: c.timestamp?.[1] ?? null, text: cleanCaptionText(c.text || '') }))
      .filter((c) => c.text);
  } else if (result?.text) {
    cues = [{ start: null, end: null, text: cleanCaptionText(result.text) }];
  }
  if (!cues.length) throw new Error('No speech was found in this file.');

  stopElapsedTimer();
  setProgress(90, 'Formatting transcript…');
  const title = $('transcriptTitle').value.trim() || baseOf(file.name);
  addOutput(new Blob([cuesToMarkdown(cues, title, $('speechFormat').value)],
    { type: 'text/markdown;charset=utf-8' }), `${baseOf(file.name)}.md`);
  log(`Created transcript from ${file.name}`);
  setProgress(100, 'Done.');
}));

// Theme toggle. The system preference applies until the user picks a theme.
const themeToggle = $('themeToggle');
const systemThemeQuery = window.matchMedia('(prefers-color-scheme: dark)');

function currentTheme() {
  return document.documentElement.dataset.theme
    || (systemThemeQuery.matches ? 'dark' : 'light');
}

function syncThemeToggle() {
  const dark = currentTheme() === 'dark';
  const label = dark ? 'Switch to light theme' : 'Switch to dark theme';
  themeToggle.setAttribute('aria-label', label);
  themeToggle.title = label;
}

themeToggle.addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('file-converter-theme', next); } catch { /* private mode */ }
  syncThemeToggle();
});

if (systemThemeQuery.addEventListener) {
  systemThemeQuery.addEventListener('change', () => {
    let saved = null;
    try { saved = localStorage.getItem('file-converter-theme'); } catch { /* ignore */ }
    if (!saved) {
      document.documentElement.dataset.theme = systemThemeQuery.matches ? 'dark' : 'light';
      syncThemeToggle();
    }
  });
}
syncThemeToggle();

// Files / Transcripts tabs. Progress and results stay visible below both panels.
const tabButtons = [...document.querySelectorAll('[role="tab"]')];

function activateTab(name, focus = false) {
  for (const btn of tabButtons) {
    const active = btn.dataset.tab === name;
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
    if (active && focus) btn.focus();
  }
  $('filesPanel').hidden = name !== 'files';
  $('transcriptsPanel').hidden = name !== 'transcripts';
}

for (const btn of tabButtons) {
  btn.addEventListener('click', () => activateTab(btn.dataset.tab));
}

document.querySelector('.tabs').addEventListener('keydown', (event) => {
  const current = tabButtons.findIndex((b) => b.dataset.tab === (document.querySelector('[aria-selected="true"]')?.dataset.tab));
  let next = null;
  if (event.key === 'ArrowRight') next = (current + 1) % tabButtons.length;
  else if (event.key === 'ArrowLeft') next = (current - 1 + tabButtons.length) % tabButtons.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = tabButtons.length - 1;
  if (next !== null) {
    event.preventDefault();
    activateTab(tabButtons[next].dataset.tab, true);
  }
});

renderAll();

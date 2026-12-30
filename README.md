# File Converter

This is a static file converter that runs in your browser. Files are not
uploaded, and there is no account, queue, or rate limit. Results stay in
the open tab, so download them before closing it.

## What it does

- Images: convert between PNG, JPG, and WebP, resize, and set quality.
- PDFs: merge, rotate, split into single pages, render pages as PNG or
  JPG, extract text, or combine images into one PDF.
- Audio and video: convert formats, or pull the soundtrack out of a
  video, using FFmpeg compiled to WebAssembly.
- Archives: create ZIP files and extract the contents of a ZIP.
- Documents and data: DOCX to text, spreadsheets to CSV, JSON formatting,
  CSV to JSON, JSON arrays to CSV, and CSV to XLSX.

## Limits

- Large jobs are bounded by browser memory. A multi-GB video or hundreds
  of pages at high resolution can exhaust a tab.
- On GitHub Pages, FFmpeg runs single-threaded because Pages cannot send
  the COOP/COEP headers the multi-threaded build requires. Video
  conversion is therefore slower than native FFmpeg. The roughly 25 MB
  core downloads on first media conversion and stays cached.
- HEIC photos only decode in browsers that support them, such as Safari.
- Animated images convert from their first frame.
- There is no PDF to Word or Excel conversion. Acceptable results need
  a server-side engine such as LibreOffice.

## Deploying on GitHub Pages

1. Push this repository to GitHub.
2. In the repo, open Settings, then Pages.
3. Under Build and deployment, select Deploy from a branch. Choose
   `main` and `/ (root)`, then save.
4. Your site will be live at `https://<username>.github.io/<repo>/`.

The site also works behind a custom domain (for example, one proxied
through Cloudflare). No build step or configuration is required.

## How it works

The converter is plain HTML, CSS, and JavaScript (`index.html`,
`styles.css`, `app.js`). Libraries load from CDNs the first time a tool
needs them:

- [pdf-lib](https://github.com/Hopding/pdf-lib): PDF manipulation
- [PDF.js](https://mozilla.github.io/pdf.js/): PDF rendering and text
- [FFmpeg.wasm](https://ffmpegwasm.netlify.app/): media conversion
- [JSZip](https://stuk.github.io/jszip/): archives
- [Mammoth](https://github.com/mwilliamson/mammoth.js): DOCX to text
- [SheetJS](https://sheetjs.com/): spreadsheet reading and writing

CDNs see the asset requests themselves (IP address and timing), but not
your files.

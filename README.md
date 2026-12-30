# File Converter

A static, browser-based file converter. Everything runs locally in the
browser tab — files are never uploaded, there is no account, and there are
no server-side rate limits or queues. Outputs exist only until you close
the tab, so download them when prompted.

## Tools

- **Images** — PNG/JPG/WebP conversion, resizing, quality control
- **PDF** — merge, rotate, split into single pages, pages → PNG/JPG,
  text extraction, images → PDF
- **Audio & video** — format conversion and soundtrack extraction via
  FFmpeg compiled to WebAssembly
- **Archives** — create ZIPs, extract ZIP contents
- **Documents & data** — DOCX → text, spreadsheets → CSV, JSON formatting,
  CSV ⇄ JSON, CSV → XLSX

## Limitations

- Conversions run on your device, so very large files (multi-GB video,
  hundreds of pages at high resolution) are bounded by browser memory.
- The FFmpeg build used on GitHub Pages is single-threaded (Pages cannot
  send the COOP/COEP headers the multi-threaded build requires), so video
  conversion is slower than native FFmpeg. The ~25 MB core downloads on
  first media conversion and is cached afterwards.
- HEIC photos decode only in browsers that support them (e.g. Safari).
- Animated images convert from their first frame.
- PDF → Word/Excel is intentionally not offered: acceptable output needs
  a server-side engine such as LibreOffice.

## Deploying on GitHub Pages

1. Push this repository to GitHub.
2. In the repo, open **Settings → Pages**.
3. Under **Build and deployment**, choose **Deploy from a branch**,
   select `main` and `/ (root)`, then save.
4. Your site will be live at `https://<username>.github.io/<repo>/`.

The site also works behind a custom domain (for example proxied through
Cloudflare); no build step or configuration is required.

## How it works

Plain HTML/CSS/JS (`index.html`, `styles.css`, `app.js`) with libraries
loaded lazily from CDNs on first use:

- [pdf-lib](https://github.com/Hopding/pdf-lib) — PDF manipulation
- [PDF.js](https://mozilla.github.io/pdf.js/) — PDF rendering/text
- [FFmpeg.wasm](https://ffmpegwasm.netlify.app/) — media conversion
- [JSZip](https://stuk.github.io/jszip/) — archives
- [Mammoth](https://github.com/mwilliamson/mammoth.js) — DOCX → text
- [SheetJS](https://sheetjs.com/) — spreadsheet reading/writing

Because libraries come from CDNs, the CDN sees ordinary asset requests
(IP address, timing) — but never your files.

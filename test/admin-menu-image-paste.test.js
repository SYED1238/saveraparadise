import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

function readProjectFile(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

function loadPasteHelpers() {
  const adminJs = readProjectFile('admin.js');
  const startIdx = adminJs.indexOf('  function isAllowedRasterImageType(');
  const endIdx = adminJs.indexOf('  document.addEventListener(\'paste\'');
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'Clipboard paste helper functions must exist in admin.js');
  const snippet = adminJs.slice(startIdx, endIdx);

  return function instantiateHelpers({ navigatorObj = {}, showToast = () => {} } = {}) {
    const fn = new Function(
      'navigator',
      'showToast',
      `${snippet}; return { isAllowedRasterImageType, isAllowedRasterFile, dataUrlToImageFile, extractClipboardImageFiles, readClipboardImageFilesWithPrompt, wireImageDropzone };`
    );
    return fn(navigatorObj, showToast);
  };
}

test('Admin Dish & Category modals expose clipboard paste UI, shortcut badge, dropzones, and Dim Black CSS', () => {
  const adminHtml = readProjectFile('admin.html');
  const adminCss = readProjectFile('admin.css');
  const adminVibeCss = readProjectFile('admin-vibe.css');

  // Dish modal controls
  assert.match(adminHtml, /id="dish-image-selection-group"/);
  assert.match(adminHtml, /id="dish-preview-dropzone"/);
  assert.match(adminHtml, /id="btn-paste-dish-image"/);
  assert.match(adminHtml, /class="paste-shortcut-badge"/);

  // Category modal controls
  assert.match(adminHtml, /id="cat-image-group"/);
  assert.match(adminHtml, /id="cat-preview-dropzone"/);
  assert.match(adminHtml, /id="btn-paste-cat-image"/);

  // Light and Dim Black styles
  assert.match(adminCss, /\.paste-shortcut-badge\s*\{/);
  assert.match(adminCss, /\.btn-paste-image\s*\{/);
  assert.match(adminCss, /\.btn-paste-image\.btn-paste-image-compact\s*\{/);
  assert.match(adminCss, /\.image-selection-group\.paste-drop-active\s*\{/);
  assert.match(adminCss, /\.cat-image-group\.paste-drop-active\s*\{/);

  assert.match(adminVibeCss, /html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+\.image-selection-group/);
  assert.match(adminVibeCss, /html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+\.btn-paste-image,\s*html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+\.paste-shortcut-badge/);
  assert.match(adminVibeCss, /html\[data-kitchen-theme="dim-black"\]\s+body\.admin-body\s+\.image-selection-group\.paste-drop-active/);
});

test('Clipboard image extraction, CSP-safe data-URI decoding, and SVG XSS rejection work accurately', async () => {
  const instantiate = loadPasteHelpers();
  const {
    isAllowedRasterImageType,
    isAllowedRasterFile,
    dataUrlToImageFile,
    extractClipboardImageFiles
  } = instantiate();

  assert.equal(isAllowedRasterImageType('image/png'), true);
  assert.equal(isAllowedRasterImageType('image/jpeg; charset=binary'), true);
  assert.equal(isAllowedRasterImageType('image/webp'), true);
  assert.equal(isAllowedRasterImageType('image/svg+xml'), false);
  assert.equal(isAllowedRasterImageType('text/plain'), false);

  assert.equal(isAllowedRasterFile({ type: '', name: 'biryani.webp' }), true);
  assert.equal(isAllowedRasterFile({ type: '', name: 'payload.svg' }), false);

  // 1x1 transparent PNG base64
  const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const decoded = dataUrlToImageFile(pngDataUrl, 'pasted_dish');
  assert.ok(decoded instanceof File, 'Valid data:image/png must decode to a File without fetch()');
  assert.equal(decoded.type, 'image/png');
  assert.match(decoded.name, /^pasted_dish_\d+\.png$/);
  assert.ok(decoded.size > 0);

  // Rejects SVG data URI
  const svgDataUrl = 'data:image/svg+xml;base64,PHN2Zz48c2NyaXB0PmFsZXJ0KDEpPC9zY3JpcHQ+PC9zdmc+';
  assert.equal(dataUrlToImageFile(svgDataUrl, 'pasted_dish'), null);

  // Extracts binary clipboard items and creates named File when blob has no name
  const unnamedBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
  const itemExtracted = extractClipboardImageFiles({
    items: [
      { type: 'text/html', getAsFile: () => null },
      { type: 'image/png', getAsFile: () => unnamedBlob }
    ],
    files: []
  }, 'pasted_dish');
  assert.equal(itemExtracted.length, 1);
  assert.equal(itemExtracted[0].type, 'image/png');
  assert.match(itemExtracted[0].name, /^pasted_dish_\d+\.png$/);

  // Falls back to clipboardData.files when items yields nothing
  const explorerFile = new File([new Uint8Array([255, 216, 255])], 'kebab.jpg', { type: 'image/jpeg' });
  const filesExtracted = extractClipboardImageFiles({
    items: [],
    files: [explorerFile]
  }, 'pasted_dish');
  assert.equal(filesExtracted.length, 1);
  assert.equal(filesExtracted[0].name, 'kebab.jpg');
});

test('Async clipboard read button and drag-dropzone helpers handle happy path, fallback toast, and drop state cleanly', async () => {
  const instantiate = loadPasteHelpers();
  const toasts = [];

  // 1. Happy path via navigator.clipboard.read()
  let received = [];
  const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
  const h1 = instantiate({
    navigatorObj: {
      clipboard: {
        read: async () => [{
          types: ['text/html', 'image/png'],
          getType: async () => pngBlob
        }]
      }
    },
    showToast: (msg, type) => toasts.push({ msg, type })
  });
  await h1.readClipboardImageFilesWithPrompt('pasted_dish', async (files) => {
    received = files;
  });
  assert.equal(received.length, 1);
  assert.equal(received[0].type, 'image/png');

  // 2. Empty clipboard warning
  const emptyToasts = [];
  const h2 = instantiate({
    navigatorObj: {
      clipboard: {
        read: async () => [{
          types: ['text/plain'],
          getType: async () => new Blob(['https://example.com/not-an-image'], { type: 'text/plain' })
        }]
      }
    },
    showToast: (msg, type) => emptyToasts.push({ msg, type })
  });
  await h2.readClipboardImageFilesWithPrompt('pasted_dish', async () => {});
  assert.equal(emptyToasts[0]?.type, 'warning');
  assert.match(emptyToasts[0]?.msg, /No image found in clipboard/);

  // 3. Unsupported Clipboard.read fallback prompt
  const fallbackToasts = [];
  const h3 = instantiate({
    navigatorObj: {},
    showToast: (msg, type) => fallbackToasts.push({ msg, type })
  });
  await h3.readClipboardImageFilesWithPrompt('pasted_dish', async () => {});
  assert.equal(fallbackToasts[0]?.type, 'info');
  assert.match(fallbackToasts[0]?.msg, /Ctrl\+V/);

  // 4. Drag-and-drop dropzone wiring toggles active class and rejects non-raster files
  const listeners = {};
  const classSet = new Set();
  const dropEl = {
    contains: (node) => node === dropEl,
    classList: {
      add: (c) => classSet.add(c),
      remove: (c) => classSet.delete(c)
    },
    addEventListener: (evt, cb) => { listeners[evt] = cb; }
  };
  const dropToasts = [];
  let droppedFiles = [];
  const h4 = instantiate({ showToast: (msg, type) => dropToasts.push({ msg, type }) });
  h4.wireImageDropzone(dropEl, async (files) => { droppedFiles = files; });

  let prevented = false;
  listeners.dragover({ dataTransfer: { types: ['Files'] }, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(classSet.has('paste-drop-active'), true);

  listeners.dragleave({ relatedTarget: null });
  assert.equal(classSet.has('paste-drop-active'), false);

  const imgFile = new File([new Uint8Array([1, 2, 3])], 'tikka.webp', { type: 'image/webp' });
  await listeners.drop({ dataTransfer: { files: [imgFile] }, preventDefault: () => {} });
  assert.equal(droppedFiles.length, 1);
  assert.equal(droppedFiles[0].name, 'tikka.webp');

  const svgFile = new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' });
  await listeners.drop({ dataTransfer: { files: [svgFile] }, preventDefault: () => {} });
  assert.equal(dropToasts[0]?.type, 'warning');
});

test('admin.js wires document paste, button clicks, and dropzones for both Dish and Category modals without fetch(data:)', () => {
  const adminJs = readProjectFile('admin.js');

  assert.match(adminJs, /dishFileUpload\.addEventListener\('change',\s*\(e\)\s*=>\s*\{\s*processDishUploadFiles\(e\.target\.files\);/);
  assert.match(adminJs, /catFileUpload\.addEventListener\('change',\s*\(e\)\s*=>\s*\{\s*processCategoryUploadFile\(e\.target\.files && e\.target\.files\[0\]\);/);
  assert.match(adminJs, /document\.addEventListener\('paste',\s*async\s*\(e\)\s*=>\s*\{[\s\S]*?modalDishBackdrop[\s\S]*?modalCategoryBackdrop[\s\S]*?processDishUploadFiles[\s\S]*?processCategoryUploadFile/);
  assert.match(adminJs, /btnPasteDishImage\.addEventListener\('click'/);
  assert.match(adminJs, /btnPasteCatImage\.addEventListener\('click'/);
  assert.match(adminJs, /wireImageDropzone\(document\.getElementById\('dish-image-selection-group'\)/);
  assert.match(adminJs, /wireImageDropzone\(document\.getElementById\('cat-image-group'\)/);
  assert.doesNotMatch(adminJs, /fetch\(textVal\)/, 'Must decode data:image/ URIs cleanly without fetch() under strict CSP');
});

const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const axios = require('axios');
const path = require('node:path');
const fs = require('node:fs/promises');
const {
  buildSearchQueries,
  classifyDuckDuckGoPage,
  createTimestampedOutputFileName,
  extractLinkedInUrls,
  parseClinicInput,
  normalizeSelectedPocs,
  POC_GROUPS,
  DEFAULT_POCS,
  fetchClinicsFromGoogleSheet,
  writeResultsWorkbook,
  delay,
} = require('./services/clinic-search');
const authConfig = require('./auth-config');
const { LicenseService } = require('./services/license-service');

let OUTPUT_DIRECTORY = path.join(__dirname, '..', 'output');
let DEBUG_LOG_FILE = path.join(OUTPUT_DIRECTORY, 'clinic_search_debug.log');
let DEBUG_HTML_DIRECTORY = path.join(OUTPUT_DIRECTORY, 'debug_html');
let searchInProgress = false;
const searchWindows = new Map();
let mainWindow = null;
let debugCaptureSequence = 0;
let lastOutputFile = null;
let licenseService = null;

const SEARCH_PROVIDERS = Object.freeze([
  {
    id: 'primary',
    partition: 'persist:clinic-finder-primary-search',
    buildUrl: (query) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    allowedHosts: ['duckduckgo.com'],
    resultSelectors: ['.result__a', '.result-link', 'article[data-testid="result"] a[data-testid="result-title-a"]'],
    challengeNeedles: ['bots use duckduckgo too', 'select all squares containing a duck'],
    challengeSelectors: ['.anomaly-modal'],
    noResultNeedles: ['no results found', 'no results.', 'unfortunately, no results'],
  },
  {
    id: 'fallback',
    partition: 'persist:clinic-finder-fallback-search',
    buildUrl: (query) => `https://www.google.com/search?q=${encodeURIComponent(query)}&num=10&hl=en`,
    allowedHosts: ['google.com', 'google.co.in'],
    resultSelectors: ['#search a[href]', '#rso a[href]', '.MjjYud a[href]'],
    challengeNeedles: ['unusual traffic', 'our systems have detected', 'not a robot', 'verify you are human'],
    challengeSelectors: ['form#captcha-form', 'iframe[src*="recaptcha"]', '#recaptcha'],
    noResultNeedles: ['did not match any documents', 'no results found', 'try different keywords'],
  },
]);

function requireLicenseService() {
  if (!licenseService) throw new Error('License service is still starting. Please try again.');
  return licenseService;
}

function configureWritableOutputDirectory() {
  if (!app.isPackaged) return;
  OUTPUT_DIRECTORY = path.join(app.getPath('documents'), 'LinkedIn Finder');
  DEBUG_LOG_FILE = path.join(OUTPUT_DIRECTORY, 'clinic_search_debug.log');
  DEBUG_HTML_DIRECTORY = path.join(OUTPUT_DIRECTORY, 'debug_html');
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 820,
    minHeight: 640,
    backgroundColor: '#f2efe8',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  window.loadFile(path.join(__dirname, 'index.html'));
  window.once('ready-to-show', () => window.show());

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow = window;
  window.on('closed', () => {
    mainWindow = null;
    for (const searchWindow of searchWindows.values()) {
      if (!searchWindow.isDestroyed()) searchWindow.destroy();
    }
    searchWindows.clear();
  });
}

ipcMain.handle('clinics:pick-text-file', async () => {
  const selection = await dialog.showOpenDialog({
    title: 'Choose a clinic list',
    properties: ['openFile'],
    filters: [{ name: 'Text files', extensions: ['txt'] }],
  });

  if (selection.canceled || selection.filePaths.length === 0) return null;
  return fs.readFile(selection.filePaths[0], 'utf8');
});

ipcMain.handle('clinics:get-poc-options', () => ({ groups: POC_GROUPS, defaults: DEFAULT_POCS }));

ipcMain.handle('clinics:start-search', async (event, request) => {
  await requireLicenseService().requireAuthorization();
  if (searchInProgress) throw new Error('A search is already running.');
  const rawInput = request?.input;
  const selectedPocs = normalizeSelectedPocs(request?.selectedPocs);
  if (typeof rawInput !== 'string' || rawInput.length > 250_000) {
    throw new Error('The clinic input is invalid or too large.');
  }
  if (selectedPocs.length === 0) throw new Error('Select at least one point of contact before starting.');

  searchInProgress = true;
  const sendProgress = (payload) => {
    if (!event.sender.isDestroyed()) event.sender.send('clinics:progress', payload);
  };

  try {
    sendProgress({ phase: 'preparing', message: 'Reading clinic names…', completed: 0, total: 0, resultCount: 0 });
    const clinics = isGoogleSheetUrl(rawInput.trim())
      ? await fetchClinicsFromGoogleSheet(rawInput.trim())
      : parseClinicInput(rawInput);

    if (clinics.length === 0) throw new Error('No clinic names were found. Add one clinic per line and try again.');
    if (clinics.length > 500) throw new Error('Please search no more than 500 clinics at a time.');
    await startDiagnosticLog(clinics.length);

    const rows = [];
    let resultCount = 0;
    sendProgress({ phase: 'searching', message: `Starting 1 of ${clinics.length}…`, completed: 0, total: clinics.length, resultCount });

    for (let index = 0; index < clinics.length; index += 1) {
      const clinic = clinics[index];
      sendProgress({
        phase: 'searching',
        message: `Searching ${clinic} (${index + 1} of ${clinics.length})`,
        completed: index,
        total: clinics.length,
        resultCount,
      });

      try {
        const result = await searchClinicForPocs(clinic, selectedPocs, () => {
          sendProgress({
            phase: 'verification',
            message: 'Human verification needed — complete the challenge in the opened window. Search will resume automatically.',
            completed: index,
            total: clinics.length,
            resultCount,
          });
        });
        if (result.matches.length === 0) {
          rows.push({ clinicName: clinic, searchQuery: result.attemptedQueries.join(' | '), linkedInUrl: '', status: 'No LinkedIn profiles found' });
        } else {
          for (const match of result.matches) {
            rows.push({
              clinicName: clinic,
              searchQuery: match.query,
              linkedInUrl: match.url,
              status: 'Found',
            });
            resultCount += 1;
          }
        }
      } catch (error) {
        rows.push({
          clinicName: clinic,
          searchQuery: buildFallbackQuery(clinic, selectedPocs),
          linkedInUrl: '',
          status: `Error: ${friendlyError(error)}`,
        });
      }

      sendProgress({
        phase: 'searching',
        message: `Completed ${index + 1} of ${clinics.length}`,
        completed: index + 1,
        total: clinics.length,
        resultCount,
      });

      if (index < clinics.length - 1) await delay(5000 + Math.floor(Math.random() * 3000));
    }

    sendProgress({ phase: 'exporting', message: 'Creating the Excel file…', completed: clinics.length, total: clinics.length, resultCount });
    const outputFile = path.join(OUTPUT_DIRECTORY, createTimestampedOutputFileName());
    await writeResultsWorkbook(rows, outputFile);
    lastOutputFile = outputFile;

    return { outputPath: outputFile, clinicCount: clinics.length, resultCount, rowCount: rows.length };
  } finally {
    searchInProgress = false;
  }
});

ipcMain.handle('clinics:open-output', async () => {
  await requireLicenseService().requireAuthorization();
  const outputFile = await findLatestOutputFile();
  if (!outputFile) {
    throw new Error('No Excel file exists yet. Run a search first.');
  }

  const errorMessage = await shell.openPath(outputFile);
  if (errorMessage) throw new Error(errorMessage);
  return true;
});

async function findLatestOutputFile() {
  if (lastOutputFile) {
    try {
      await fs.access(lastOutputFile);
      return lastOutputFile;
    } catch {
      lastOutputFile = null;
    }
  }

  try {
    const entries = await fs.readdir(OUTPUT_DIRECTORY, { withFileTypes: true });
    const candidates = await Promise.all(entries
      .filter((entry) => entry.isFile() && /^clinic_linkedin_results_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.xlsx$/.test(entry.name))
      .map(async (entry) => {
        const filePath = path.join(OUTPUT_DIRECTORY, entry.name);
        const stats = await fs.stat(filePath);
        return { filePath, modifiedAt: stats.mtimeMs };
      }));
    candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
    return candidates[0]?.filePath || null;
  } catch {
    return null;
  }
}

ipcMain.handle('debug:list-html', async () => {
  await requireLicenseService().requireAuthorization();
  await fs.mkdir(DEBUG_HTML_DIRECTORY, { recursive: true });
  const entries = await fs.readdir(DEBUG_HTML_DIRECTORY, { withFileTypes: true });
  const files = await Promise.all(entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.html'))
    .map(async (entry) => {
      const stats = await fs.stat(path.join(DEBUG_HTML_DIRECTORY, entry.name));
      return { name: entry.name, size: stats.size, modifiedAt: stats.mtime.toISOString() };
    }));
  return files.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, 100);
});

ipcMain.handle('debug:read-html', async (_event, fileName) => {
  await requireLicenseService().requireAuthorization();
  const filePath = resolveDebugHtmlFile(fileName);
  const stats = await fs.stat(filePath);
  if (stats.size > 5_000_000) throw new Error('This HTML capture is too large to preview safely. Reveal it in Finder instead.');
  return { name: fileName, html: await fs.readFile(filePath, 'utf8'), size: stats.size };
});

ipcMain.handle('debug:open-folder', async () => {
  await requireLicenseService().requireAuthorization();
  await fs.mkdir(DEBUG_HTML_DIRECTORY, { recursive: true });
  const errorMessage = await shell.openPath(DEBUG_HTML_DIRECTORY);
  if (errorMessage) throw new Error(errorMessage);
  return true;
});

ipcMain.handle('debug:download-html', async (_event, fileName) => {
  await requireLicenseService().requireAuthorization();
  const sourceFile = resolveDebugHtmlFile(fileName);
  await fs.access(sourceFile);
  const selection = await dialog.showSaveDialog(mainWindow || undefined, {
    title: 'Save HTML capture',
    defaultPath: fileName,
    filters: [{ name: 'HTML files', extensions: ['html'] }],
  });
  if (selection.canceled || !selection.filePath) return { canceled: true };
  await fs.copyFile(sourceFile, selection.filePath);
  return { canceled: false, filePath: selection.filePath };
});

ipcMain.handle('debug:delete-html', async () => {
  await requireLicenseService().requireAuthorization();
  let deletedCount = 0;
  try {
    const entries = await fs.readdir(DEBUG_HTML_DIRECTORY, { withFileTypes: true });
    deletedCount = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.html')).length;
  } catch {
    deletedCount = 0;
  }
  await fs.rm(DEBUG_HTML_DIRECTORY, { recursive: true, force: true });
  await fs.mkdir(DEBUG_HTML_DIRECTORY, { recursive: true });
  return { deletedCount };
});

ipcMain.handle('license:get-state', () => requireLicenseService().getPublicState());
ipcMain.handle('license:activate', (_event, key) => requireLicenseService().activate(key));
ipcMain.handle('license:deactivate', () => requireLicenseService().deactivate());

function resolveDebugHtmlFile(fileName) {
  if (typeof fileName !== 'string' || path.basename(fileName) !== fileName || !/^[a-zA-Z0-9._-]+\.html$/.test(fileName)) {
    throw new Error('Invalid debug HTML filename.');
  }
  return path.join(DEBUG_HTML_DIRECTORY, fileName);
}

function isGoogleSheetUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'docs.google.com' && url.pathname.includes('/spreadsheets/d/');
  } catch {
    return false;
  }
}

function buildFallbackQuery(clinic, selectedPocs) {
  return buildSearchQueries(clinic, selectedPocs).join(' | ');
}

function getSearchWindow(provider) {
  const existingWindow = searchWindows.get(provider.id);
  if (existingWindow && !existingWindow.isDestroyed()) return existingWindow;

  const searchWindow = new BrowserWindow({
    width: 980,
    height: 760,
    minWidth: 760,
    minHeight: 580,
    title: 'Search verification',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      partition: provider.partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  searchWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  searchWindow.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  searchWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      const hostname = new URL(navigationUrl).hostname;
      const allowed = provider.allowedHosts.some(
        (allowedHost) => hostname === allowedHost || hostname.endsWith(`.${allowedHost}`),
      );
      if (!allowed) event.preventDefault();
    } catch {
      event.preventDefault();
    }
  });
  searchWindow.on('closed', () => { searchWindows.delete(provider.id); });
  searchWindows.set(provider.id, searchWindow);
  return searchWindow;
}

async function searchClinicForPocs(clinicName, selectedPocs, onVerification) {
  const roleQueries = buildSearchQueries(clinicName, selectedPocs);
  const attemptedQueries = [];
  const matchesByUrl = new Map();
  const errors = [];

  for (let index = 0; index < roleQueries.length; index += 1) {
    const query = roleQueries[index];
    attemptedQueries.push(query);
    try {
      const urls = await searchQueryWithFallback(clinicName, query, onVerification);
      for (const url of urls) {
        const key = url.toLowerCase();
        if (!matchesByUrl.has(key)) matchesByUrl.set(key, { url, query });
      }
    } catch (error) {
      errors.push(`${query}: ${error.message}`);
      await appendDiagnosticLog({ clinicName, state: 'query-error', query, message: error.message });
    }
    if (index < roleQueries.length - 1) await delay(2500 + Math.floor(Math.random() * 1500));
  }

  if (matchesByUrl.size === 0 && errors.length === attemptedQueries.length) {
    throw new Error(`All search queries failed. ${errors[0]}`);
  }

  return { attemptedQueries, matches: [...matchesByUrl.values()] };
}

async function searchQueryWithFallback(clinicName, query, onVerification) {
  const errors = [];
  for (let index = 0; index < SEARCH_PROVIDERS.length; index += 1) {
    const provider = SEARCH_PROVIDERS[index];
    try {
      const urls = await searchQueryInBrowser(provider, clinicName, query, onVerification);
      if (urls.length > 0) return urls;
      await appendDiagnosticLog({ clinicName, query, provider: provider.id, state: 'no-profile-links' });
    } catch (error) {
      errors.push({ provider: provider.id, error });
      await appendDiagnosticLog({ clinicName, query, provider: provider.id, state: 'provider-error', message: error.message });
    }

    if (index < SEARCH_PROVIDERS.length - 1) {
      await appendDiagnosticLog({ clinicName, query, state: 'starting-fallback-search' });
      await delay(1800 + Math.floor(Math.random() * 1200));
    }
  }

  if (errors.length === SEARCH_PROVIDERS.length) {
    throw new Error(`Both search attempts failed. ${errors.at(-1).error.message}`);
  }
  const fallbackError = errors.find(({ provider }) => provider === 'fallback');
  if (fallbackError) {
    throw new Error(`The fallback search failed after the first search returned no matches. ${fallbackError.error.message}`);
  }
  return [];
}

async function searchQueryInBrowser(provider, clinicName, query, onVerification) {
  const searchWindow = getSearchWindow(provider);
  const searchUrl = provider.buildUrl(query);
  const overallDeadline = Date.now() + (12 * 60 * 1000);
  let challengeStartedAt = null;
  let challengeSeen = false;
  let verificationNotified = false;
  let queryResubmissionsAfterVerification = 0;
  let unsettledStartedAt = null;
  let lastLoggedState = '';

  await loadSearchUrl(searchWindow, searchUrl);

  try {
    while (Date.now() < overallDeadline) {
      let pageState;
      try {
        pageState = await readSearchPage(searchWindow, provider);
      } catch (error) {
        if (isTransientNavigationError(error)) {
          await delay(750);
          continue;
        }
        throw error;
      }

      const state = classifyDuckDuckGoPage(pageState);
      if (state !== lastLoggedState) {
        await appendDiagnosticLog({ clinicName, provider: provider.id, state, ...safePageDiagnostics(pageState) });
        await saveDebugHtml(clinicName, `${provider.id}-${state}`, pageState.html);
        lastLoggedState = state;
      }

      if (state === 'challenge') {
        challengeSeen = true;
        unsettledStartedAt = null;
        challengeStartedAt ||= Date.now();
        if (!verificationNotified) {
          onVerification();
          verificationNotified = true;
        }
        if (Date.now() - challengeStartedAt > 5 * 60 * 1000) {
          throw new Error('Search verification was not completed within 5 minutes.');
        }
        searchWindow.setTitle('Action required: complete search verification');
        searchWindow.show();
        searchWindow.focus();
        await delay(1000);
        continue;
      }

      challengeStartedAt = null;

      if (state === 'results' || state === 'no-results') {
        const urls = extractLinkedInUrls(pageState.html);
        await appendDiagnosticLog({ clinicName, state: 'extracted', query, resultElements: pageState.resultCount, linkedInUrls: urls.length });
        return urls;
      }

      if (state === 'upstream-error') {
        throw new Error('The search provider returned an error or rate-limit page. Wait and retry later.');
      }

      if (state === 'unsettled') {
        unsettledStartedAt ||= Date.now();
        const unsettledFor = Date.now() - unsettledStartedAt;

        // CAPTCHA completion can briefly expose a blank page or return to the
        // DuckDuckGo home page. Never scrape that intermediate state.
        if (challengeSeen && queryResubmissionsAfterVerification < 2 && unsettledFor >= 2500) {
          queryResubmissionsAfterVerification += 1;
          unsettledStartedAt = null;
          lastLoggedState = '';
          await appendDiagnosticLog({ clinicName, state: 'resubmitting-query-after-verification', attempt: queryResubmissionsAfterVerification });
          await loadSearchUrl(searchWindow, searchUrl);
          continue;
        }

        if (unsettledFor >= 20_000) {
          throw new Error('The search provider loaded a page with neither results nor a no-results message. See output/clinic_search_debug.log.');
        }
      } else {
        unsettledStartedAt = null;
      }

      await delay(750);
    }

    throw new Error('The search timed out before a final results page loaded.');
  } finally {
    if (!searchWindow.isDestroyed()) {
      searchWindow.hide();
      searchWindow.setTitle('Search verification');
    }
  }
}

async function readSearchPage(searchWindow, provider) {
  if (!searchWindow || searchWindow.isDestroyed()) throw new Error('The search verification window was closed.');
  const pageConfig = JSON.stringify({
    resultSelectors: provider.resultSelectors,
    challengeNeedles: provider.challengeNeedles,
    challengeSelectors: provider.challengeSelectors,
    noResultNeedles: provider.noResultNeedles,
  });
  const state = await searchWindow.webContents.executeJavaScript(`(() => {
    const config = ${pageConfig};
    const html = document.documentElement.outerHTML;
    const rawText = document.body?.innerText || '';
    const text = rawText.toLowerCase();
    const resultCount = config.resultSelectors.reduce(
      (count, selector) => count + document.querySelectorAll(selector).length,
      0
    );
    return {
      html,
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      resultCount,
      anchorCount: document.querySelectorAll('a[href]').length,
      challenge: config.challengeNeedles.some((needle) => text.includes(needle)) || config.challengeSelectors.some((selector) => Boolean(document.querySelector(selector))),
      noResults: config.noResultNeedles.some((needle) => text.includes(needle)),
      upstreamError: text.includes('too many requests') || text.includes('an error occurred') || text.includes('temporarily unavailable'),
      textPreview: rawText.replace(/\\s+/g, ' ').trim().slice(0, 500)
    };
  })()`);
  return state;
}

async function loadSearchUrl(searchWindow, searchUrl) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (!searchWindow || searchWindow.isDestroyed()) throw new Error('The search verification window was closed.');
    try {
      await searchWindow.loadURL(searchUrl);
      return;
    } catch (error) {
      lastError = error;
      if (error.code === 'ERR_ABORTED' && !searchWindow.isDestroyed()) return;
      if (attempt < 2) await delay(1500);
    }
  }
  throw new Error(`The search provider could not be loaded: ${lastError?.message || 'unknown navigation error'}`);
}

function isTransientNavigationError(error) {
  const message = String(error?.message || '');
  return message.includes('Execution context was destroyed')
    || message.includes('Cannot find context with specified id')
    || message.includes('Object has been destroyed')
    || error?.code === 'ERR_ABORTED';
}

function safePageDiagnostics(pageState) {
  return {
    url: pageState.url,
    title: pageState.title,
    readyState: pageState.readyState,
    resultCount: pageState.resultCount,
    anchorCount: pageState.anchorCount,
    textPreview: pageState.textPreview,
  };
}

async function startDiagnosticLog(clinicCount) {
  await fs.mkdir(OUTPUT_DIRECTORY, { recursive: true });
  await fs.rm(DEBUG_HTML_DIRECTORY, { recursive: true, force: true });
  await fs.mkdir(DEBUG_HTML_DIRECTORY, { recursive: true });
  debugCaptureSequence = 0;
  const header = `${JSON.stringify({ timestamp: new Date().toISOString(), event: 'search-started', clinicCount })}\n`;
  await fs.writeFile(DEBUG_LOG_FILE, header, 'utf8');
}

async function appendDiagnosticLog(details) {
  try {
    await fs.appendFile(DEBUG_LOG_FILE, `${JSON.stringify({ timestamp: new Date().toISOString(), ...details })}\n`, 'utf8');
  } catch (error) {
    console.error('Could not write search diagnostics:', error.message);
  }
}

async function saveDebugHtml(clinicName, state, html) {
  if (typeof html !== 'string' || html.length === 0) return null;
  try {
    await fs.mkdir(DEBUG_HTML_DIRECTORY, { recursive: true });
    debugCaptureSequence += 1;
    const sequence = String(debugCaptureSequence).padStart(3, '0');
    const clinicSlug = String(clinicName)
      .normalize('NFKD')
      .replace(/[^a-zA-Z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60)
      .toLowerCase() || 'clinic';
    const stateSlug = String(state).replace(/[^a-zA-Z0-9-]+/g, '-').toLowerCase();
    const fileName = `${sequence}-${clinicSlug}-${stateSlug}.html`;
    await fs.writeFile(path.join(DEBUG_HTML_DIRECTORY, fileName), html, 'utf8');
    return fileName;
  } catch (error) {
    console.error('Could not save debug HTML:', error.message);
    return null;
  }
}

function friendlyError(error) {
  if (error.response?.status === 429) return 'Search provider rate limit reached';
  if (error.response?.status) return `Search request failed (${error.response.status})`;
  if (error.code === 'ECONNABORTED') return 'Search request timed out';
  return error.message || 'Unknown search error';
}

app.whenReady().then(async () => {
  configureWritableOutputDirectory();
  licenseService = new LicenseService({
    authorizeUrl: authConfig.supabaseAuthorizeUrl,
    sessionTtlMs: authConfig.authSessionTtlMs,
    appId: authConfig.appId,
    storageFile: path.join(app.getPath('userData'), 'license-state.json'),
    httpClient: axios,
  });
  await licenseService.initialize();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

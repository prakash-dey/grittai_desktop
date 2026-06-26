const clinicInput = document.querySelector('#clinic-input');
const clinicCount = document.querySelector('#clinic-count');
const uploadButton = document.querySelector('#upload-button');
const startButton = document.querySelector('#start-button');
const openButton = document.querySelector('#open-button');
const progressTitle = document.querySelector('#progress-title');
const progressMessage = document.querySelector('#progress-message');
const progressBar = document.querySelector('#progress-bar');
const resultsCount = document.querySelector('#results-count');
const toast = document.querySelector('#toast');
const debugFileSelect = document.querySelector('#debug-file-select');
const previewHtmlButton = document.querySelector('#preview-html-button');
const refreshHtmlButton = document.querySelector('#refresh-html-button');
const debugFolderButton = document.querySelector('#debug-folder-button');
const captureMeta = document.querySelector('#capture-meta');
const htmlPreview = document.querySelector('#html-preview');
const downloadHtmlButton = document.querySelector('#download-html-button');
const deleteHtmlButton = document.querySelector('#delete-html-button');
const advancedDebug = document.querySelector('#advanced-debug');
const licenseCard = document.querySelector('#license-card');
const licensedContent = document.querySelector('#licensed-content');
const licenseBadge = document.querySelector('#license-badge');
const licenseForm = document.querySelector('#license-form');
const licenseKeyInput = document.querySelector('#license-key');
const activateLicenseButton = document.querySelector('#activate-license-button');
const deactivateLicenseButton = document.querySelector('#deactivate-license-button');
const licenseMessage = document.querySelector('#license-message');
const pocGroups = document.querySelector('#poc-groups');
const pocCount = document.querySelector('#poc-count');
const selectAllPocsButton = document.querySelector('#select-all-pocs');
const clearPocsButton = document.querySelector('#clear-pocs');

let toastTimer;
let isAuthorized = false;

function getPocCheckboxes() {
  return [...pocGroups.querySelectorAll('input[type="checkbox"][data-poc]')];
}

function getSelectedPocs() {
  return getPocCheckboxes().filter((input) => input.checked).map((input) => input.value);
}

function updatePocCount() {
  const count = getSelectedPocs().length;
  pocCount.textContent = `${count} POC${count === 1 ? '' : 's'} selected`;
}

async function renderPocOptions() {
  const { groups, defaults } = await window.clinicFinder.getPocOptions();
  const defaultSet = new Set(defaults);
  pocGroups.replaceChildren();

  for (const group of groups) {
    const section = document.createElement('section');
    section.className = 'poc-group';
    const heading = document.createElement('h3');
    heading.textContent = group.group;
    const options = document.createElement('div');
    options.className = 'poc-options';

    for (const role of group.roles) {
      const label = document.createElement('label');
      label.className = 'poc-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = role;
      checkbox.dataset.poc = 'true';
      checkbox.checked = defaultSet.has(role);
      checkbox.addEventListener('change', updatePocCount);
      const text = document.createElement('span');
      text.textContent = role;
      label.append(checkbox, text);
      options.append(label);
    }
    section.append(heading, options);
    pocGroups.append(section);
  }
  updatePocCount();
}

function setPocControlsDisabled(disabled) {
  for (const checkbox of getPocCheckboxes()) checkbox.disabled = disabled;
  selectAllPocsButton.disabled = disabled;
  clearPocsButton.disabled = disabled;
}

selectAllPocsButton.addEventListener('click', () => {
  for (const checkbox of getPocCheckboxes()) checkbox.checked = true;
  updatePocCount();
});

clearPocsButton.addEventListener('click', () => {
  for (const checkbox of getPocCheckboxes()) checkbox.checked = false;
  updatePocCount();
});

function updateInputCount() {
  const value = clinicInput.value.trim();
  if (/^https:\/\/docs\.google\.com\/spreadsheets\/d\//i.test(value)) {
    clinicCount.textContent = 'Google Sheet ready';
    return;
  }
  const count = new Set(value.split(/\r?\n/).map((item) => item.trim().toLowerCase()).filter(Boolean)).size;
  clinicCount.textContent = `${count} clinic${count === 1 ? '' : 's'} ready`;
}

function showError(message) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.classList.add('visible');
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 6000);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function setLicenseState(state) {
  isAuthorized = Boolean(state.authorized);
  licenseCard.hidden = isAuthorized;
  licensedContent.classList.toggle('is-locked', !isAuthorized);
  licenseBadge.classList.toggle('locked', !isAuthorized);
  licenseBadge.querySelector('b').textContent = isAuthorized ? (state.label || 'License active') : 'License required';
  deactivateLicenseButton.hidden = !isAuthorized;
  licenseMessage.textContent = state.error || '';
  if (isAuthorized) licenseKeyInput.value = '';
}

async function syncLicenseState() {
  try {
    const state = await window.clinicFinder.getLicenseState();
    setLicenseState(state);
    return state;
  } catch (error) {
    setLicenseState({ authorized: false, error: error.message });
    return { authorized: false };
  }
}

licenseForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  activateLicenseButton.disabled = true;
  licenseKeyInput.disabled = true;
  licenseMessage.textContent = 'Verifying license…';
  try {
    const state = await window.clinicFinder.activateLicense(licenseKeyInput.value);
    setLicenseState(state);
    await refreshDebugHtml();
  } catch (error) {
    setLicenseState({ authorized: false, error: error.message });
  } finally {
    activateLicenseButton.disabled = false;
    licenseKeyInput.disabled = false;
  }
});

deactivateLicenseButton.addEventListener('click', async () => {
  try {
    setLicenseState(await window.clinicFinder.deactivateLicense());
    licenseMessage.textContent = 'Saved license removed from this installation.';
  } catch (error) {
    showError(error.message);
  }
});

async function refreshDebugHtml() {
  try {
    const previousSelection = debugFileSelect.value;
    const files = await window.clinicFinder.listDebugHtml();
    debugFileSelect.replaceChildren();

    if (files.length === 0) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = 'No captures yet';
      debugFileSelect.append(option);
      previewHtmlButton.disabled = true;
      downloadHtmlButton.disabled = true;
      captureMeta.textContent = 'Run a search to create HTML captures.';
      htmlPreview.textContent = 'HTML source will appear here.';
      return;
    }

    for (const file of files) {
      const option = document.createElement('option');
      option.value = file.name;
      option.textContent = `${file.name} · ${formatBytes(file.size)}`;
      option.dataset.size = String(file.size);
      option.dataset.modifiedAt = file.modifiedAt;
      debugFileSelect.append(option);
    }
    debugFileSelect.value = files.some((file) => file.name === previousSelection) ? previousSelection : files[0].name;
    previewHtmlButton.disabled = false;
    downloadHtmlButton.disabled = false;
    updateCaptureMeta();
  } catch (error) {
    showError(`Could not list HTML captures: ${error.message}`);
  }
}

function updateCaptureMeta() {
  const option = debugFileSelect.selectedOptions[0];
  if (!option?.value) return;
  captureMeta.textContent = `${option.value} · ${formatBytes(Number(option.dataset.size))} · ${new Date(option.dataset.modifiedAt).toLocaleString()}`;
}

debugFileSelect.addEventListener('change', updateCaptureMeta);

refreshHtmlButton.addEventListener('click', refreshDebugHtml);

previewHtmlButton.addEventListener('click', async () => {
  if (!debugFileSelect.value) return;
  previewHtmlButton.disabled = true;
  htmlPreview.textContent = 'Loading source…';
  try {
    const capture = await window.clinicFinder.readDebugHtml(debugFileSelect.value);
    htmlPreview.textContent = capture.html;
    captureMeta.textContent = `${capture.name} · ${formatBytes(capture.size)} · displayed safely as plain text`;
  } catch (error) {
    htmlPreview.textContent = 'Unable to load this capture.';
    showError(error.message);
  } finally {
    previewHtmlButton.disabled = false;
  }
});

debugFolderButton.addEventListener('click', async () => {
  try {
    await window.clinicFinder.openDebugFolder();
  } catch (error) {
    showError(error.message);
  }
});

downloadHtmlButton.addEventListener('click', async () => {
  if (!debugFileSelect.value) return;
  downloadHtmlButton.disabled = true;
  try {
    const result = await window.clinicFinder.downloadDebugHtml(debugFileSelect.value);
    if (!result.canceled) captureMeta.textContent = `${debugFileSelect.value} · saved successfully`;
  } catch (error) {
    showError(error.message);
  } finally {
    downloadHtmlButton.disabled = false;
  }
});

deleteHtmlButton.addEventListener('click', async () => {
  const confirmed = window.confirm('Delete all saved search-response HTML captures? This cannot be undone.');
  if (!confirmed) return;
  deleteHtmlButton.disabled = true;
  try {
    const result = await window.clinicFinder.deleteDebugHtml();
    await refreshDebugHtml();
    captureMeta.textContent = `${result.deletedCount} HTML capture${result.deletedCount === 1 ? '' : 's'} deleted.`;
  } catch (error) {
    showError(error.message);
  } finally {
    deleteHtmlButton.disabled = false;
  }
});

advancedDebug.addEventListener('toggle', () => {
  if (advancedDebug.open && isAuthorized) refreshDebugHtml();
});

clinicInput.addEventListener('input', updateInputCount);

uploadButton.addEventListener('click', async () => {
  try {
    const text = await window.clinicFinder.pickTextFile();
    if (text !== null) {
      clinicInput.value = text;
      updateInputCount();
      clinicInput.focus();
    }
  } catch (error) {
    showError(error.message);
  }
});

startButton.addEventListener('click', async () => {
  if (!clinicInput.value.trim()) {
    showError('Add at least one clinic name or a public Google Sheets link.');
    clinicInput.focus();
    return;
  }

  const selectedPocs = getSelectedPocs();
  if (selectedPocs.length === 0) {
    showError('Select at least one point of contact before starting.');
    return;
  }

  startButton.disabled = true;
  uploadButton.disabled = true;
  clinicInput.disabled = true;
  setPocControlsDisabled(true);
  openButton.disabled = true;
  progressTitle.textContent = 'Search in progress';
  progressBar.style.width = '0%';
  resultsCount.textContent = '0';

  try {
    const summary = await window.clinicFinder.startSearch(clinicInput.value, selectedPocs);
    progressTitle.textContent = 'Excel file is ready';
    progressMessage.textContent = `${summary.clinicCount} clinics processed · ${summary.rowCount} spreadsheet rows created`;
    progressBar.style.width = '100%';
    resultsCount.textContent = String(summary.resultCount);
    openButton.disabled = false;
    await refreshDebugHtml();
  } catch (error) {
    progressTitle.textContent = 'Search stopped';
    progressMessage.textContent = 'Nothing was overwritten. Review the message below and try again.';
    showError(error.message);
    if (/license|authorized/i.test(error.message)) await syncLicenseState();
    if (isAuthorized) await refreshDebugHtml();
  } finally {
    startButton.disabled = false;
    uploadButton.disabled = false;
    clinicInput.disabled = false;
    setPocControlsDisabled(false);
  }
});

openButton.addEventListener('click', async () => {
  try {
    await window.clinicFinder.openOutput();
  } catch (error) {
    showError(error.message);
  }
});

window.clinicFinder.onProgress((progress) => {
  progressMessage.textContent = progress.message;
  resultsCount.textContent = String(progress.resultCount ?? 0);
  const percent = progress.total > 0 ? (progress.completed / progress.total) * 100 : 0;
  progressBar.style.width = `${Math.max(0, Math.min(100, percent))}%`;
});

async function initializeApp() {
  await renderPocOptions();
  const state = await syncLicenseState();
  if (state.authorized) await refreshDebugHtml();
}

initializeApp();

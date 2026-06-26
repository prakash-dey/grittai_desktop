const axios = require('axios');
const cheerio = require('cheerio');
const ExcelJS = require('exceljs');
const fs = require('node:fs/promises');
const path = require('node:path');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const POC_GROUPS = Object.freeze([
  { group: 'Leadership', roles: ['CEO', 'Owner', 'Founder', 'Co-founder'] },
  { group: 'Practice management', roles: ['Practice Manager', 'Clinic Administrator', 'Clinic Manager', 'Clinic Director'] },
  { group: 'Operations', roles: ['COO', 'Operations Manager', 'Operations Director', 'Head of Operations', 'VP Operations'] },
  { group: 'Growth', roles: ['Growth Director', 'VP Growth', 'Head of Growth'] },
  { group: 'Marketing', roles: ['Marketing Director', 'Marketing Manager', 'VP Marketing', 'Head of Marketing'] },
  { group: 'Regional management', roles: ['Regional Manager', 'Area Manager', 'Multi-site Operations Manager'] },
  { group: 'Front desk', roles: ['Front Desk Manager', 'Reception Manager', 'Patient Coordinator Lead'] },
  { group: 'Business development', roles: ['Business Development Director', 'Business Development Manager'] },
  { group: 'Customer and patient success', roles: ['Customer Success Director', 'Patient Success Director', 'Customer Success Manager', 'Patient Success Manager'] },
  { group: 'Customer and patient experience', roles: ['Customer Experience Director', 'Patient Experience Director', 'Customer Experience Manager', 'Patient Experience Manager'] },
  { group: 'Finance', roles: ['CFO', 'Finance Director', 'Finance Manager'] },
  { group: 'Medical leadership', roles: ['Chief Medical Officer', 'Medical Director'] },
]);
const POC_OPTIONS = Object.freeze(POC_GROUPS.flatMap(({ roles }) => roles));
const DEFAULT_POCS = Object.freeze(['CEO', 'Owner', 'Founder', 'Co-founder']);

function parseClinicInput(rawInput) {
  return uniqueClinics(String(rawInput).split(/\r?\n/));
}

function uniqueClinics(values) {
  const seen = new Set();
  const clinics = [];

  for (const value of values) {
    const clinic = String(value ?? '').replace(/^\uFEFF/, '').trim();
    const key = clinic.toLocaleLowerCase();
    if (!clinic || seen.has(key)) continue;
    seen.add(key);
    clinics.push(clinic);
  }
  return clinics;
}

async function fetchClinicsFromGoogleSheet(sheetUrl) {
  const url = new URL(sheetUrl);
  const match = url.pathname.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!match) throw new Error('That does not look like a valid Google Sheets link.');

  const gid = url.searchParams.get('gid') || extractHashGid(url.hash) || '0';
  const csvUrl = `https://docs.google.com/spreadsheets/d/${match[1]}/export?format=csv&gid=${encodeURIComponent(gid)}`;
  const response = await axios.get(csvUrl, {
    timeout: 20_000,
    responseType: 'text',
    headers: { 'User-Agent': USER_AGENT },
    maxContentLength: 5_000_000,
  });

  const firstColumn = parseCsvFirstColumn(response.data);
  if (firstColumn.length > 0 && /^(clinic|clinic name|name)$/i.test(firstColumn[0].trim())) firstColumn.shift();
  return uniqueClinics(firstColumn);
}

function extractHashGid(hash) {
  const match = String(hash).match(/(?:^|[&#])gid=(\d+)/);
  return match?.[1] || null;
}

function parseCsvFirstColumn(csv) {
  const values = [];
  let field = '';
  let inQuotes = false;
  let column = 0;

  for (let index = 0; index < csv.length; index += 1) {
    const character = csv[index];
    if (character === '"') {
      if (inQuotes && csv[index + 1] === '"') {
        if (column === 0) field += '"';
        index += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (character === ',' && !inQuotes) {
      column += 1;
    } else if ((character === '\n' || character === '\r') && !inQuotes) {
      if (character === '\r' && csv[index + 1] === '\n') index += 1;
      values.push(field);
      field = '';
      column = 0;
    } else if (column === 0) {
      field += character;
    }
  }

  if (field || column > 0) values.push(field);
  return values;
}

function buildSearchQuery(clinicName) {
  return buildSearchQueries(clinicName)[0];
}

function buildSearchQueries(clinicName, selectedPocs = DEFAULT_POCS) {
  return normalizeSelectedPocs(selectedPocs).map(
    (role) => `"${clinicName}" "${role}" site:linkedin.com/in`,
  );
}

function normalizeSelectedPocs(selectedPocs) {
  if (!Array.isArray(selectedPocs)) return [];
  const allowed = new Set(POC_OPTIONS);
  return [...new Set(selectedPocs.map((role) => String(role || '').trim()))]
    .filter((role) => allowed.has(role));
}

function createTimestampedOutputFileName(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  const timestamp = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-') + `_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
  return `clinic_linkedin_results_${timestamp}.xlsx`;
}

async function searchClinic(clinicName) {
  const query = buildSearchQuery(clinicName);
  const response = await axios.get('https://html.duckduckgo.com/html/', {
    params: { q: query },
    timeout: 20_000,
    maxContentLength: 2_000_000,
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'en-US,en;q=0.9',
    },
  });
  if (isDuckDuckGoChallenge(response.data)) {
    throw new Error('The search provider requested human verification; wait a few minutes and try again');
  }
  return { query, urls: extractLinkedInUrls(response.data) };
}

function isDuckDuckGoChallenge(html) {
  const content = String(html).toLowerCase();
  return content.includes('bots use duckduckgo too') || content.includes('anomaly-modal');
}

function classifyDuckDuckGoPage(page) {
  if (page.challenge) return 'challenge';
  if (page.readyState !== 'complete') return 'loading';
  if (page.resultCount > 0) return 'results';
  if (page.noResults) return 'no-results';
  if (page.upstreamError) return 'upstream-error';
  return 'unsettled';
}

function extractLinkedInUrls(html) {
  const $ = cheerio.load(html);
  const urls = new Map();

  $('a[href]').each((_index, element) => {
    const href = $(element).attr('href');
    const normalized = normalizeLinkedInUrl(href);
    if (normalized) urls.set(normalized.toLowerCase(), normalized);
  });
  return [...urls.values()];
}

function normalizeLinkedInUrl(rawUrl) {
  if (!rawUrl) return null;
  let candidate = rawUrl.trim();

  try {
    if (candidate.startsWith('//')) candidate = `https:${candidate}`;
    const parsed = new URL(candidate, 'https://duckduckgo.com');
    if (parsed.hostname.endsWith('duckduckgo.com') && parsed.searchParams.has('uddg')) {
      candidate = parsed.searchParams.get('uddg');
    } else if (parsed.pathname === '/url' && (parsed.searchParams.has('q') || parsed.searchParams.has('url'))) {
      candidate = parsed.searchParams.get('q') || parsed.searchParams.get('url');
    }

    const linkedIn = new URL(candidate);
    const hostname = linkedIn.hostname.toLowerCase().replace(/^www\./, '');
    if (hostname !== 'linkedin.com' || !linkedIn.pathname.toLowerCase().startsWith('/in/')) return null;

    const profileParts = linkedIn.pathname.split('/').filter(Boolean);
    if (profileParts.length < 2 || !profileParts[1]) return null;
    return `https://www.linkedin.com/in/${profileParts[1]}/`;
  } catch {
    return null;
  }
}

async function writeResultsWorkbook(rows, outputFile) {
  await fs.mkdir(path.dirname(outputFile), { recursive: true });
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'LinkedIn Finder powered by Gritta AI';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('LinkedIn Results', {
    views: [{ state: 'frozen', ySplit: 1 }],
    properties: { defaultRowHeight: 22 },
  });

  sheet.columns = [
    { header: 'Clinic Name', key: 'clinicName', width: 34 },
    { header: 'LinkedIn URL', key: 'linkedInUrl', width: 52 },
  ];
  sheet.addRows(rows);
  sheet.autoFilter = 'A1:B1';
  sheet.getRow(1).height = 30;
  sheet.getRow(1).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF153F3A' } };
    cell.alignment = { vertical: 'middle' };
  });

  for (let rowIndex = 2; rowIndex <= sheet.rowCount; rowIndex += 1) {
    const row = sheet.getRow(rowIndex);
    if (rowIndex % 2 === 0) {
      row.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0F5F1' } }; });
    }
    row.alignment = { vertical: 'top', wrapText: true };
    const urlCell = row.getCell(2);
    if (urlCell.value) {
      urlCell.value = { text: urlCell.value, hyperlink: urlCell.value };
      urlCell.font = { color: { argb: 'FF126B58' }, underline: true };
    }
  }

  await workbook.xlsx.writeFile(outputFile);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

module.exports = {
  buildSearchQuery,
  buildSearchQueries,
  createTimestampedOutputFileName,
  classifyDuckDuckGoPage,
  delay,
  extractLinkedInUrls,
  fetchClinicsFromGoogleSheet,
  isDuckDuckGoChallenge,
  normalizeLinkedInUrl,
  normalizeSelectedPocs,
  parseClinicInput,
  parseCsvFirstColumn,
  POC_GROUPS,
  POC_OPTIONS,
  DEFAULT_POCS,
  searchClinic,
  writeResultsWorkbook,
};

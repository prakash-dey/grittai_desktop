const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const {
  buildSearchQuery,
  buildSearchQueries,
  createTimestampedOutputFileName,
  classifyDuckDuckGoPage,
  extractLinkedInUrls,
  isDuckDuckGoChallenge,
  normalizeLinkedInUrl,
  normalizeSelectedPocs,
  parseClinicInput,
  parseCsvFirstColumn,
  writeResultsWorkbook,
} = require('../src/services/clinic-search');

test('clinic input trims, removes blanks, and deduplicates case-insensitively', () => {
  assert.deepEqual(parseClinicInput(' Alpha Clinic \n\nBeta Health\nalpha clinic\n'), ['Alpha Clinic', 'Beta Health']);
});

test('search queries use DuckDuckGo-supported simple syntax', () => {
  assert.equal(buildSearchQuery('Alpha Clinic'), '"Alpha Clinic" "CEO" site:linkedin.com/in');
  assert.deepEqual(buildSearchQueries('Alpha Clinic'), [
    '"Alpha Clinic" "CEO" site:linkedin.com/in',
    '"Alpha Clinic" "Owner" site:linkedin.com/in',
    '"Alpha Clinic" "Founder" site:linkedin.com/in',
    '"Alpha Clinic" "Co-founder" site:linkedin.com/in',
  ]);
  assert.deepEqual(buildSearchQueries('Alpha Clinic', ['Medical Director', 'CFO']), [
    '"Alpha Clinic" "Medical Director" site:linkedin.com/in',
    '"Alpha Clinic" "CFO" site:linkedin.com/in',
  ]);
});

test('POC selections are validated and deduplicated against supported roles', () => {
  assert.deepEqual(normalizeSelectedPocs(['Clinic Manager', 'Unknown', 'Clinic Manager', ' CFO ']), [
    'Clinic Manager',
    'CFO',
  ]);
  assert.deepEqual(normalizeSelectedPocs('CEO'), []);
});

test('Excel output filename contains a filesystem-safe local timestamp', () => {
  const date = new Date(2026, 5, 22, 14, 7, 9);
  assert.equal(createTimestampedOutputFileName(date), 'clinic_linkedin_results_2026-06-22_14-07-09.xlsx');
});

test('workbook contains only Clinic Name and LinkedIn URL columns', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clinic-export-'));
  const outputFile = path.join(directory, 'result.xlsx');
  try {
    await writeResultsWorkbook([{
      clinicName: 'Alpha Clinic',
      linkedInUrl: 'https://www.linkedin.com/in/example/',
      searchQuery: 'must not be exported',
      status: 'must not be exported',
    }], outputFile);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(outputFile);
    const sheet = workbook.worksheets[0];
    assert.deepEqual(sheet.getRow(1).values.slice(1), ['Clinic Name', 'LinkedIn URL']);
    assert.equal(sheet.columnCount, 2);
    assert.equal(sheet.getRow(2).getCell(1).text, 'Alpha Clinic');
    assert.equal(sheet.getRow(2).getCell(2).text, 'https://www.linkedin.com/in/example/');
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test('CSV parser reads quoted first-column values and escaped quotes', () => {
  const csv = 'Clinic Name,City\r\n"Alpha, Dental",London\r\n"Dr. ""B"" Clinic",Paris\r\n';
  assert.deepEqual(parseCsvFirstColumn(csv), ['Clinic Name', 'Alpha, Dental', 'Dr. "B" Clinic']);
});

test('LinkedIn URLs are normalized and tracking parameters are removed', () => {
  assert.equal(normalizeLinkedInUrl('https://www.linkedin.com/in/jane-doe/?trk=abc'), 'https://www.linkedin.com/in/jane-doe/');
  assert.equal(
    normalizeLinkedInUrl('https://www.google.com/url?q=https%3A%2F%2Fwww.linkedin.com%2Fin%2Fjane-doe%2F&sa=U'),
    'https://www.linkedin.com/in/jane-doe/',
  );
  assert.equal(normalizeLinkedInUrl('https://linkedin.com/company/example'), null);
});

test('DuckDuckGo redirect links are decoded and results are unique', () => {
  const target = encodeURIComponent('https://www.linkedin.com/in/jane-doe/?trk=result');
  const html = `<a href="//duckduckgo.com/l/?uddg=${target}">Jane</a><a href="https://linkedin.com/in/jane-doe/">Duplicate</a><a href="https://linkedin.com/in/john-smith">John</a>`;
  assert.deepEqual(extractLinkedInUrls(html), [
    'https://www.linkedin.com/in/jane-doe/',
    'https://www.linkedin.com/in/john-smith/',
  ]);
});

test('DuckDuckGo human-verification pages are detected', () => {
  assert.equal(isDuckDuckGoChallenge('<p>Unfortunately, bots use DuckDuckGo too.</p>'), true);
  assert.equal(isDuckDuckGoChallenge('<div class="results">Normal results</div>'), false);
});

test('DuckDuckGo page classification never treats a blank post-verification page as results', () => {
  assert.equal(classifyDuckDuckGoPage({ challenge: true, readyState: 'complete', resultCount: 0 }), 'challenge');
  assert.equal(classifyDuckDuckGoPage({ challenge: false, readyState: 'loading', resultCount: 0 }), 'loading');
  assert.equal(classifyDuckDuckGoPage({ challenge: false, readyState: 'complete', resultCount: 0 }), 'unsettled');
  assert.equal(classifyDuckDuckGoPage({ challenge: false, readyState: 'complete', resultCount: 3 }), 'results');
  assert.equal(classifyDuckDuckGoPage({ challenge: false, readyState: 'complete', resultCount: 0, noResults: true }), 'no-results');
  assert.equal(classifyDuckDuckGoPage({ challenge: false, readyState: 'complete', resultCount: 0, upstreamError: true }), 'upstream-error');
});

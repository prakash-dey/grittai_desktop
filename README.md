# LinkedIn Finder powered by Gritta AI

A desktop application that searches public web results for LinkedIn profile URLs related to a list of clinics and exports the results to Excel.

## Run locally

```bash
npm install
npm start
```

The app is locked until an active 64-character hashed license key is verified. It uses the same Supabase verification endpoint and one-device activation model as the Gritta AI Google Maps scraper. See `LICENSE_SETUP.md` for configuration and device-reset details.

Paste one clinic per line, paste a public Google Sheets link whose first column contains clinic names, or import a `.txt` file. Results are written to timestamped files such as `output/clinic_linkedin_results_2026-06-22_14-07-09.xlsx` with only **Clinic Name** and **LinkedIn URL** columns.

Google Sheets must be accessible to anyone with the link so the app can read its CSV export. Search providers may rate-limit automated requests; the app waits between clinics and records errors without discarding completed results.

## Human verification

Searches run inside a sandboxed Electron browser with a persistent local session. If the search provider requests human verification, its window opens automatically. Complete the challenge normally; the app detects completion, hides the window, and resumes the clinic list using the same verified session.

The app waits for an actual results page or an explicit no-results message before scraping. It never treats the temporary blank page after verification as a completed search. Safe diagnostics for the latest run are written to `output/clinic_search_debug.log`.

Exact HTML pages received from the search provider are stored in `output/debug_html/`. Open **Advanced debugging** to preview them as escaped text, download a selected capture, reveal the folder, or delete all saved captures.

Users choose one or more points of contact from grouped leadership, practice-management, operations, growth, marketing, regional, front-desk, business-development, success, experience, finance, and medical-leadership roles. The app runs one focused search per selected role and deduplicates matching LinkedIn profiles.

Each focused query uses a private two-stage provider pipeline. When the primary source returns no profile links or fails, the app retries through a fallback source using a separate persistent browser session. Provider details remain internal; verification, diagnostics, and deduplication behave consistently across both paths.

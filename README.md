# Salesforce Schedule Export

Automated backup of Salesforce weekly/monthly data exports to a Google Shared Drive. Runs as a scheduled Google Cloud Function.

## Why Cloud Functions

This project was originally a Google Apps Script. Apps Script caps HTTP response sizes at 50 MB via `UrlFetchApp`, which is smaller than most Salesforce export ZIPs. Cloud Functions can stream the download response directly into a Drive resumable upload without ever holding the full file in memory, bypassing that limit entirely.

## Architecture

```
Cloud Scheduler (monthly cron)
     │
     ▼
Cloud Function (Node.js 20, 2nd gen, HTTP trigger)
     │
     ├─► Secret Manager     SF credentials + Drive folder ID
     ├─► Salesforce SOAP    Session login for cookie-based auth
     ├─► Salesforce HTTP    Scrapes export page, streams ZIP download
     ├─► Google Drive API   Streams upload into Shared Drive
     └─► (optional) Gmail   Success/failure notifications
```

The function exposes two endpoints:

| Endpoint | Purpose |
|----------|---------|
| `GET /?action=health` | Tests SF login, Drive access, and export path discovery. Does not download anything. |
| `POST /?action=run` | Runs the full backup. |

## Repository Layout

```
SalesforceScheduleExport/
├── src/
│   ├── index.js         Main entry point, HTTP routing, health check
│   ├── salesforce.js    SOAP login, page scraping, streaming download
│   ├── drive.js         Shared Drive upload (streaming) + pruning
│   ├── secrets.js       Secret Manager wrapper (local env fallback)
│   └── notify.js        Email notifications (stub by default)
├── scripts/
│   ├── deploy.sh        gcloud deploy command
│   └── set-secrets.sh   One-time secret creation
├── original-apps-script.gs   Reference: the original Apps Script version
├── .env.local.example   Template for local testing
├── .gcloudignore        Excluded from deployment bundle
├── .gitignore
├── package.json
├── CLAUDE.md            Project context for AI assistants
└── README.md
```

## Prerequisites

- **Google Cloud Platform**
  - A GCP project with billing enabled (free tier covers this use case)
  - `gcloud` CLI installed and authenticated
- **Node.js 20+** (for local testing only; deploy happens via gcloud)
- **Salesforce**
  - A user account with permission to view Data Export
  - The user's password concatenated with their security token
  - The Salesforce weekly export must be scheduled and enabled in Setup → Data Export
- **Google Drive**
  - A Shared Drive (not a personal folder — service accounts can't own files in personal Drives)

## First-Time Setup

### 1. Clone and install

```bash
git clone <repo-url>
cd SalesforceScheduleExport
npm install
```

### 2. Select or create a GCP project

```bash
# Create a new project (optional)
gcloud projects create YOUR_PROJECT_ID --name="Salesforce Backup"

# Set it as your active project
gcloud config set project YOUR_PROJECT_ID
```

### 3. Enable required APIs

```bash
gcloud services enable \
  cloudfunctions.googleapis.com \
  run.googleapis.com \
  cloudbuild.googleapis.com \
  drive.googleapis.com \
  cloudscheduler.googleapis.com \
  artifactregistry.googleapis.com \
  secretmanager.googleapis.com
```

### 4. Create a Shared Drive in Google Drive

1. Go to https://drive.google.com
2. In the left sidebar, click **Shared drives** → **+ New**
3. Name it (e.g., `Salesforce Backups`)
4. Copy the drive ID from the URL: `https://drive.google.com/drive/folders/<THIS_ID>`

You can either use the drive root directly as the upload target, or create a subfolder inside it and use that folder's ID.

### 5. Store secrets in Secret Manager

Run the interactive setup script:

```bash
bash scripts/set-secrets.sh
```

It will prompt for each value (input is hidden for sensitive fields):

- `SF_USERNAME` — Salesforce username (e.g., `user@example.com`)
- `SF_PASSWORD_WITH_TOKEN` — password immediately followed by security token, no space
- `SF_INSTANCE_URL` — e.g., `https://yourorg.my.salesforce.com`
- `DRIVE_FOLDER_ID` — the Shared Drive or folder ID from Step 4
- `NOTIFY_EMAIL` — recipient for success/failure notifications

### 6. Deploy the function

```bash
bash scripts/deploy.sh
```

This takes 2-4 minutes. On completion it prints:
- The **function URL** (e.g., `https://salesforce-backup-<hash>-uc.a.run.app`)
- The **service account email** (e.g., `<project-number>-compute@developer.gserviceaccount.com`)

**Copy the service account email** — you need it in the next step.

### 7. Share the Shared Drive with the service account

Service accounts in a Shared Drive require explicit membership.

1. Open your Shared Drive in https://drive.google.com
2. Click the drive name at the top → **Manage members**
3. Paste the service account email
4. Set the role to **Content manager**
5. **Uncheck "Notify people"** (service accounts can't receive email)
6. Click **Share**

### 8. Verify with the health check

```bash
curl "<FUNCTION_URL>?action=health"
```

Expected response:

```json
{
  "status": "ok",
  "checks": {
    "secrets":  { "ok": true, "loaded": 5 },
    "salesforce": { "ok": true, "orgId": "..." },
    "drive":    { "ok": true, "isSharedDrive": true, "folderName": "..." },
    "exportPaths": { "ok": true, "count": 2 }
  }
}
```

If any check fails, the JSON includes the error message for that specific check.

### 9. Run the backup once manually

```bash
curl -X POST "<FUNCTION_URL>?action=run"
```

Watch logs in real time:
https://console.cloud.google.com/functions/list → your function → **Logs**

### 10. Schedule it

Replace the URL and adjust the schedule for when your Salesforce export is ready:

```bash
gcloud scheduler jobs create http sf-backup-monthly \
  --location=us-central1 \
  --schedule='0 14 1 * *' \
  --time-zone='Asia/Kolkata' \
  --uri='<FUNCTION_URL>?action=run' \
  --http-method=POST \
  --attempt-deadline=1800s \
  --max-retry-attempts=1 \
  --min-backoff-duration=1800s
```

The example runs at **2:00 PM IST on the 1st of every month** — adjust to suit. Give it a buffer of 2-3 hours after Salesforce's export is scheduled to generate, since the export takes time to complete.

## Local Development

To run the function locally without touching Secret Manager:

```bash
# Copy the template
cp .env.local.example .env.local

# Edit .env.local with your real values

# Load env vars and start the function server
export $(grep -v '^#' .env.local | xargs)
npm start

# In another terminal, hit the endpoints
curl http://localhost:8080/?action=health
curl -X POST http://localhost:8080/?action=run
```

Local runs still need Google Drive credentials. Options:
- Use a service account key file (set `GOOGLE_APPLICATION_CREDENTIALS=/path/to/key.json`)
- Use `gcloud auth application-default login` if your Workspace admin permits it

> `.env.local` is gitignored. Never commit real credentials.

## Deployment Workflow

### Deploying changes

From a clean checkout with the right project selected:

```bash
gcloud config set project YOUR_PROJECT_ID
bash scripts/deploy.sh
```

The script redeploys the function, automatically granting the default compute service account Secret Manager access if needed.

### Rotating a secret

No redeploy required. The function reads the latest version on each cold start:

```bash
echo -n "new-value" | gcloud secrets versions add SF_PASSWORD_WITH_TOKEN --data-file=-
```

To pick up the change immediately (bypassing the in-memory cache on a running instance), force a new revision:

```bash
gcloud functions deploy salesforce-backup \
  --region=us-central1 \
  --update-env-vars="CACHE_BUST=$(date +%s)"
```

### Viewing a secret's current value

```bash
gcloud secrets versions access latest --secret=SF_PASSWORD_WITH_TOKEN
```

### Managing the scheduler job

```bash
# List all scheduled jobs
gcloud scheduler jobs list --location=us-central1

# Force a manual run
gcloud scheduler jobs run sf-backup-monthly --location=us-central1

# Pause / resume
gcloud scheduler jobs pause  sf-backup-monthly --location=us-central1
gcloud scheduler jobs resume sf-backup-monthly --location=us-central1

# Update the schedule
gcloud scheduler jobs update http sf-backup-monthly \
  --location=us-central1 \
  --schedule='0 15 1 * *'
```

## Cost

Cloud Functions 2nd gen free tier easily covers this workload:

| Resource | Free tier / month | Expected monthly usage |
|----------|-------------------|------------------------|
| Invocations | 2,000,000 | 1-5 |
| GB-seconds | 400,000 | ~300-3,000 |
| vCPU-seconds | 200,000 | ~600-6,000 |

Expected monthly cost: **$0**.

To add a safety net, set a budget alert at https://console.cloud.google.com/billing/budgets.

## Contributing

1. Create a branch from `main`
2. Make changes, test locally (`npm start`)
3. Open a PR — describe what changed and why
4. After merge, whoever deploys runs `bash scripts/deploy.sh` from a clean checkout of `main`
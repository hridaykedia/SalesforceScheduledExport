#!/bin/bash
# One-time setup: create secrets in Secret Manager.
# Run this once before the first deploy. Prompts for each value.
#
# Prerequisites:
#   gcloud auth login
#   gcloud config set project YOUR_PROJECT_ID
#   gcloud services enable secretmanager.googleapis.com

set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:-$(gcloud config get-value project)}"
if [ -z "$PROJECT_ID" ]; then
  echo "No GCP project set. Run: gcloud config set project YOUR_PROJECT_ID"
  exit 1
fi

echo "Creating secrets in project: $PROJECT_ID"

create_secret() {
  local name="$1"
  local prompt="$2"

  if gcloud secrets describe "$name" --project="$PROJECT_ID" >/dev/null 2>&1; then
    echo "Secret '$name' already exists. Skipping creation."
    echo "To add a new version: gcloud secrets versions add $name --data-file=-"
    return
  fi

  read -rsp "$prompt: " value
  echo
  printf '%s' "$value" | gcloud secrets create "$name" \
    --project="$PROJECT_ID" \
    --replication-policy="automatic" \
    --data-file=-
  echo "Created secret: $name"
}

create_secret "SF_USERNAME" "Salesforce username (e.g., user@example.com)"
create_secret "SF_PASSWORD_WITH_TOKEN" "Salesforce password + security token (concatenated)"
create_secret "SF_INSTANCE_URL" "Salesforce instance URL (e.g., https://yourorg.my.salesforce.com)"
create_secret "DRIVE_FOLDER_ID" "Google Drive folder ID (from the folder URL)"
create_secret "NOTIFY_EMAIL" "Email address for success/failure notifications"

echo
echo "Done. Don't forget to grant the function's service account access:"
echo "  gcloud projects add-iam-policy-binding $PROJECT_ID \\"
echo "    --member=\"serviceAccount:SF-BACKUP-SA@$PROJECT_ID.iam.gserviceaccount.com\" \\"
echo "    --role=\"roles/secretmanager.secretAccessor\""

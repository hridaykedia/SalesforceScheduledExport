#!/bin/bash
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:-$(gcloud config get-value project 2>/dev/null)}"
REGION="${REGION:-us-central1}"
FUNCTION_NAME="${FUNCTION_NAME:-salesforce-backup}"

if [ -z "$PROJECT_ID" ]; then
  echo "ERROR: No GCP project set."
  echo "Run: gcloud config set project YOUR_PROJECT_ID"
  exit 1
fi

echo "Project : $PROJECT_ID"
echo "Region  : $REGION"
echo "Function: $FUNCTION_NAME"
echo

# Get the default compute service account email
SA_EMAIL=$(gcloud iam service-accounts list \
  --project="$PROJECT_ID" \
  --filter="email:compute@developer.gserviceaccount.com" \
  --format='value(email)' 2>/dev/null || true)

if [ -n "$SA_EMAIL" ]; then
  echo "Service account: $SA_EMAIL"
  echo "Granting Secret Manager access..."
  gcloud projects add-iam-policy-binding "$PROJECT_ID" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="roles/secretmanager.secretAccessor" \
    --quiet 2>/dev/null || true
  echo
fi

gcloud functions deploy "$FUNCTION_NAME" \
  --gen2 \
  --runtime=nodejs20 \
  --region="$REGION" \
  --source=. \
  --entry-point=salesforceBackup \
  --trigger-http \
  --allow-unauthenticated \
  --memory=512Mi \
  --cpu=1 \
  --min-instances=0 \
  --max-instances=1 \
  --timeout=3600s \
  --set-env-vars="GCP_PROJECT_ID=${PROJECT_ID},RETENTION_DAYS=90,SF_API_VERSION=63.0" \
  --project="$PROJECT_ID"

echo
echo "==================================="
echo "Deploy complete."
echo

URL=$(gcloud functions describe "$FUNCTION_NAME" \
  --region="$REGION" \
  --project="$PROJECT_ID" \
  --format='value(serviceConfig.uri)')

SA=$(gcloud functions describe "$FUNCTION_NAME" \
  --region="$REGION" \
  --project="$PROJECT_ID" \
  --format='value(serviceConfig.serviceAccountEmail)')

echo "Function URL       : $URL"
echo "Service Account    : $SA"
echo
echo "IMPORTANT — Share your Shared Drive with this service account:"
echo "  1. Open Google Drive > Shared drives > your drive"
echo "  2. Click the drive name > Manage members"
echo "  3. Add: $SA"
echo "  4. Role: Content manager"
echo "  5. Uncheck 'Notify people' > Share"
echo
echo "Test:"
echo "  curl \"${URL}?action=health\""
echo
echo "Run backup:"
echo "  curl -X POST \"${URL}?action=run\""

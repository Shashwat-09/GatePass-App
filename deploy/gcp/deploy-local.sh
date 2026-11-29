#!/usr/bin/env bash
# Deploys the API to Cloud Run from this computer, the same way
# .github/workflows/deploy-gcp.yml does, but building the image with Cloud
# Build (no Docker needed). Use it when GitHub Actions can't run.
#   bash deploy/gcp/deploy-local.sh            (needs gcloud, signed in)
# Set GCLOUD to the gcloud command if it isn't on PATH.
set -euo pipefail
cd "$(dirname "$0")/../.."
GCLOUD="${GCLOUD:-gcloud}"
g() { "$GCLOUD" "$@" | tr -d '\r'; }

[ -f deploy/gcp/project.env ] || { echo "deploy/gcp/project.env missing (copy it from the GitHub variable PROJECT_ENV)"; exit 1; }
set -a; . deploy/gcp/project.env; set +a
API_ENV="$(grep -v '^GCP_\|^#\|^$' deploy/gcp/project.env | paste -sd'|' -)"
TAG="$(git rev-parse --short=12 HEAD 2>/dev/null || date +%s)"
IMAGE="${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT_ID}/gatepass/api:${TAG}"
URL="https://gatepass-api-${GCP_PROJECT_NUMBER}.${GCP_REGION}.run.app/"

echo "▸ Building ${IMAGE} with Cloud Build"
g services enable cloudbuild.googleapis.com --project "$GCP_PROJECT_ID" >/dev/null
g builds submit backend --tag "$IMAGE" --project "$GCP_PROJECT_ID" --region "$GCP_REGION" --quiet

ENV="^|^NODE_ENV=production|PUBLIC_BASE_URL=${URL}|KV_DRIVER=postgres|JOBS_MODE=http|STORAGE_DRIVER=gcs|GCS_BUCKET=${GCP_PROJECT_ID}-gatepass-uploads|DB_POOL_MAX=5|TRUST_PROXY=true|DB_MIGRATE_ON_BOOT=true|BOOST_DRIVER=gcp|GCP_PROJECT_ID=${GCP_PROJECT_ID}|GCP_REGION=${GCP_REGION}"
[ -n "$API_ENV" ] && ENV="${ENV}|${API_ENV}"
SECRETS="DATABASE_URL=DATABASE_URL:latest,JWT_SECRET=JWT_SECRET:latest,URL_SIGNING_SECRET=URL_SIGNING_SECRET:latest,OTP_PEPPER=OTP_PEPPER:latest,JOBS_SECRET=JOBS_SECRET:latest,TICKET_SIGNING_KEY=TICKET_SIGNING_KEY:latest"
if grep -q '^TEST_MODE=true' deploy/gcp/project.env; then SECRETS="${SECRETS},DEV_OTP=TEST_OTP:latest"; fi
for s in RAZORPAY_KEY_SECRET RAZORPAY_WEBHOOK_SECRET RAZORPAY_B2B_KEY_SECRET RAZORPAY_B2B_WEBHOOK_SECRET CASHFREE_SECRET_KEY CASHFREE_B2B_SECRET_KEY MSG91_AUTH_KEY WHATSAPP_TOKEN FCM_SERVICE_ACCOUNT; do
  if g secrets describe "$s" --project "$GCP_PROJECT_ID" >/dev/null 2>&1; then SECRETS="${SECRETS},${s}=${s}:latest"; fi
done

echo "▸ Deploying to Cloud Run"
g run deploy gatepass-api --project "$GCP_PROJECT_ID" --region "$GCP_REGION" --image "$IMAGE" \
  --service-account "gatepass-api@${GCP_PROJECT_ID}.iam.gserviceaccount.com" \
  --add-cloudsql-instances "${GCP_PROJECT_ID}:${GCP_REGION}:gatepass-db" \
  --allow-unauthenticated --cpu 1 --memory 512Mi --concurrency 80 --min-instances 0 --max-instances 20 \
  --timeout 60 --set-env-vars "$ENV" --set-secrets "$SECRETS" --quiet

for i in $(seq 1 20); do curl -fsS "${URL}health" && { echo; echo "Deployed: ${URL}"; exit 0; }; sleep 6; done
echo "Health check failed"; exit 1

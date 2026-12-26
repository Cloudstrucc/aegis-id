#!/usr/bin/env bash
set -Eeuo pipefail

# Vanguard Cloud Services - Aegis ID Azure App Service deploy.
#
# Usage:
#   bash scripts/deploy-azure-webapp.sh --env prod
#
# Optional overrides:
#   --env prod|dev|qa|local
#   --env-file /absolute/path/to/.env
#   --tenant alias-or-tenant-id
#   AZURE_TENANT_ID=... AZURE_SUBSCRIPTION_ID=... AZURE_RESOURCE_GROUP=...
#   AZURE_WEBAPP_NAME=... APP_PUBLIC_BASE_URL=... BUSINESS_EXPENSES_APP_URL=...
#   SKIP_NPM_INSTALL=1 SKIP_TESTS=1 VERIFY_ONLY=1 AZURE_LOGIN=always
#   --allow-dirty (ALLOW_DIRTY=1) to package a tree that does not match its commit

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPLOY_ENV="${DEPLOY_ENV:-prod}"
ENV_FILE="${ENV_FILE:-}"
TENANT_PROFILE="${TENANT_PROFILE:-}"

die() {
  printf '\nERROR: %s\n' "$*" >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env|-e)
      [[ $# -ge 2 ]] || die "--env requires a value"
      DEPLOY_ENV="$2"
      shift 2
      ;;
    --env=*)
      DEPLOY_ENV="${1#*=}"
      shift
      ;;
    --env-file)
      [[ $# -ge 2 ]] || die "--env-file requires a path"
      ENV_FILE="$2"
      shift 2
      ;;
    --env-file=*)
      ENV_FILE="${1#*=}"
      shift
      ;;
    --tenant|--tenant-profile)
      [[ $# -ge 2 ]] || die "$1 requires a value"
      TENANT_PROFILE="$2"
      shift 2
      ;;
    --tenant=*|--tenant-profile=*)
      TENANT_PROFILE="${1#*=}"
      shift
      ;;
    --allow-dirty)
      ALLOW_DIRTY=1
      shift
      ;;
    --verify-only)
      VERIFY_ONLY=1
      shift
      ;;
    --skip-tests)
      SKIP_TESTS=1
      shift
      ;;
    --skip-npm-install)
      SKIP_NPM_INSTALL=1
      shift
      ;;
    *)
      die "Unknown argument: $1"
      ;;
  esac
done

# shellcheck source=./env-loader.sh
source "$ROOT_DIR/scripts/env-loader.sh"
# shellcheck source=./git-guard.sh
source "$ROOT_DIR/scripts/git-guard.sh"
ENV_FILE_PATH="$(resolve_env_file "$ROOT_DIR" "$DEPLOY_ENV" "$ENV_FILE")"
load_env_file "$ENV_FILE_PATH" || die "Environment file not found: $ENV_FILE_PATH"
TENANT_KEYS=(
  AZURE_TENANT_ID AZURE_SUBSCRIPTION_ID AZURE_RESOURCE_GROUP AZURE_WEBAPP_NAME AZURE_LOCATION
  APP_PUBLIC_BASE_URL PUBLIC_BASE_URL BUSINESS_EXPENSES_APP_URL WEBSITE_NODE_DEFAULT_VERSION
  IOS_TESTFLIGHT_PUBLIC_URL ANDROID_TESTING_URL
  # Production only — see PROD_ONLY_KEYS below.
  SUPPORT_EMAIL APP_STORE_URL PLAY_STORE_URL PRIVACY_POLICY_URL
  USER_STORE_PATH SUBSCRIPTION_STORE_PATH SUBSCRIBER_WORKSPACE_STORE_PATH TRANSACTION_STORE_PATH
  ISSUER_ORG_STORE_PATH ORG_ADMIN_STORE_PATH ORG_ADMIN_EVENT_STORE_PATH CREDENTIAL_IMPORT_STORE_PATH OIDC_WALLET_SESSION_STORE_PATH
  WALLET_STORE_PATH WALLET_CONTACT_CHALLENGE_STORE_PATH WALLET_RECOVERY_CODE_STORE_PATH
  WALLET_RECOVERY_REQUEST_STORE_PATH NOTIFICATION_SETTINGS_STORE_PATH
  NOTIFICATION_LOG_STORE_PATH PASSWORD_RESET_STORE_PATH SIGN_IN_METHOD_STORE_PATH
  ACCOUNT_RECOVERY_CODE_STORE_PATH EMAIL_VERIFICATION_STORE_PATH ACCOUNT_REENROLMENT_STORE_PATH
  REGISTRATION_CODE_STORE_PATH CHECKOUT_SESSION_STORE_PATH ORGANIZATION_IDENTITY_STORE_PATH ROOT_WALLET_STORE_PATH ROOT_WALLET_POLICY_ENFORCED TEST_FIXTURES_ENABLED CUSTOM_HOSTING_PROVIDER HOSTING_AZURE_SUBSCRIPTION_ID WALLET_SIGNIN_FORCE_ENABLED BREAK_GLASS_STORE_PATH PLATFORM_OPERATOR_EMAILS
  STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET STRIPE_PUBLISHABLE_KEY
  SMTP_HOST SMTP_PORT SMTP_SECURE SMTP_REQUIRE_TLS SMTP_USERNAME SMTP_PASSWORD SMTP_FROM_ADDRESS SMTP_FROM_NAME
  GRAPH_MAIL_TENANT_ID GRAPH_MAIL_CLIENT_ID GRAPH_MAIL_CLIENT_SECRET GRAPH_MAIL_FROM_ADDRESS GRAPH_MAIL_FROM_NAME
  RELEASES_REPO GITHUB_TOKEN RELEASES_CACHE_SECONDS
  ARIES_ORG_INVITATION_MODE CREDENTIAL_ASSURANCE_MODE CREDENTIAL_ASSURANCE_HIGH_SIGNALS
  CREDENTIAL_ASSURANCE_HIGH_ROLE_PATTERN CREDENTIAL_ASSURANCE_DEFAULT
  AUDIT_CHAIN_ENABLED AUDIT_SIGNING_ENABLED AUDIT_SIGNING_MODE AUDIT_SIGNING_KEYVAULT_KEY_ID
  AUDIT_ANCHOR_MODE AUDIT_ANCHOR_CONTAINER AUDIT_ANCHOR_INTERVAL_SECONDS
  # Both default into wwwroot, which is replaced on every deploy — the signing
  # key and the anchor heads have to be on the /home mount to survive one.
  AUDIT_SIGNING_LOCAL_KEY_PATH AUDIT_ANCHOR_DIR
  # The operator's own in-product guide text. Defaults into wwwroot's shipped
  # copy, so an operator who edits the guide needs a directory on /home or the
  # next deploy takes their wording with it.
  GUIDE_CONFIG_DIR
  IOS_APP_BUNDLE_IDS DIGITAL_SIGNATURE_APP_URL WALLET_URL_SCHEME
  APPROVER_RECOVERY_STORE_PATH
  OIDC_CODE_STORE_PATH OIDC_WALLET_SIGNIN_STORE_PATH WALLET_CHALLENGE_STORE_PATH WALLET_PASSKEY_STORE_PATH AUDIT_STORE_PATH
  CONNECTED_APP_STORE_PATH CONNECTED_APP_LOG_STORE_PATH CONNECTED_APP_OAUTH_CODE_STORE_PATH
  CONNECTED_APP_SIGNING_KEY_STORE_PATH CONNECTED_APP_UPSTREAM_STATE_STORE_PATH CONNECTED_APP_SECRET_ENCRYPTION_KEY
  AUTH_ADAPTER_STORE_PATH AUTH_ADAPTER_STATE_STORE_PATH ADAPTER_FRAMEWORK_ENABLED
  CONNECTED_APP_UPSTREAM_IDP_MODE CONNECTED_APP_UPSTREAM_ENTRA_TENANT_ID CONNECTED_APP_UPSTREAM_ENTRA_CLIENT_ID
  CONNECTED_APP_UPSTREAM_ENTRA_CLIENT_SECRET CONNECTED_APP_UPSTREAM_ENTRA_REDIRECT_URI CONNECTED_APP_UPSTREAM_ENTRA_SCOPES
  CONNECTED_APP_UPSTREAM_ENTRA_ISSUER CONNECTED_APP_UPSTREAM_ENTRA_AUTHORIZATION_ENDPOINT
  CONNECTED_APP_UPSTREAM_ENTRA_TOKEN_ENDPOINT CONNECTED_APP_UPSTREAM_ENTRA_JWKS_URI
  SESSION_SECRET DEFAULT_MFA_METHOD PASSKEY_RP_NAME PASSKEY_RP_ID PASSKEY_ORIGIN
  IOS_APP_TEAM_ID IOS_APP_BUNDLE_ID ANDROID_APP_PACKAGE_NAME ANDROID_SHA256_CERT_FINGERPRINTS
  VID_MODE VID_CLIENT_NAME AZURE_CLIENT_ID AZURE_CLIENT_SECRET VID_AUTHORITY_DID
  VID_MANIFEST_URL VID_CREDENTIAL_TYPE VID_CALLBACK_API_KEY
  AEGIS_DID_WEB_ENABLED AEGIS_DID_WEB_DOMAIN AEGIS_DID_WEB_ORIGIN AEGIS_DID_WEB_ID
  AEGIS_DID_WEB_DID_DOCUMENT_URL AEGIS_DID_WEB_CONFIGURATION_URL AEGIS_DID_WEB_KEY_NAME
  AEGIS_DID_WEB_KEY_ALG AEGIS_DID_WEB_KEY_CURVE AEGIS_DID_WEB_KEYVAULT_URL AEGIS_DID_WEB_KEYVAULT_KEY_ID
  AEGIS_DID_WEB_CACHE_TTL_SECONDS AEGIS_DID_WEB_CREDENTIAL_TTL_DAYS
  ARIES_HOLDER_ADMIN_URL ARIES_ISSUER_ADMIN_URL ARIES_VERIFIER_ADMIN_URL ARIES_MEDIATOR_ADMIN_URL
  ARIES_ADMIN_API_KEY ARIES_HOLDER_ADMIN_API_KEY ARIES_ISSUER_ADMIN_API_KEY ARIES_VERIFIER_ADMIN_API_KEY
  ARIES_MEDIATOR_ADMIN_API_KEY OIDC_WALLET_DEMO_MODE OIDC_WALLET_ISSUER OIDC_WALLET_PUBLIC_BASE_URL
  OIDC_WALLET_AUTHORIZATION_ENDPOINT OIDC_WALLET_CLIENT_ID OIDC_WALLET_SCOPE OIDC_WALLET_SESSION_TTL_SECONDS
)
apply_tenant_profile "$TENANT_PROFILE" "${TENANT_KEYS[@]}" || die "Unable to apply tenant profile: $TENANT_PROFILE"
export APP_ENV="$DEPLOY_ENV"

AZURE_TENANT_ID="${AZURE_TENANT_ID:-24a46daa-7b87-4566-9eea-281326a1b75c}"
AZURE_SUBSCRIPTION_ID="${AZURE_SUBSCRIPTION_ID:-7719c366-5f64-439a-a6c6-65067d5a97e4}"
AZURE_RESOURCE_GROUP="${AZURE_RESOURCE_GROUP:-rg-vanguard-aegis-id}"
AZURE_WEBAPP_NAME="${AZURE_WEBAPP_NAME:-vanguard-aegis-id-65067d}"
APP_PUBLIC_BASE_URL="${APP_PUBLIC_BASE_URL:-${PUBLIC_BASE_URL:-https://${AZURE_WEBAPP_NAME}.azurewebsites.net}}"
PUBLIC_BASE_URL="${PUBLIC_BASE_URL:-$APP_PUBLIC_BASE_URL}"
BUSINESS_EXPENSES_APP_URL="${BUSINESS_EXPENSES_APP_URL:-https://vanguard-business-expenses-65067d.azurewebsites.net}"
WEBSITE_NODE_DEFAULT_VERSION="${WEBSITE_NODE_DEFAULT_VERSION:-~20}"
# One run must not overwrite another's package. Two deployments of different
# environments overlap routinely — dev while qa is still building — and a fixed
# path means the second `zip` truncates the file the first is still uploading.
# An explicit ZIP_PATH is the caller's file and is left where they put it.
if [ -n "${ZIP_PATH:-}" ]; then
  ZIP_PATH_IS_TEMPORARY=0
else
  zip_tmp_dir="${TMPDIR:-/tmp}"
  zip_tmp_dir="${zip_tmp_dir%/}"
  zip_tenant_slug="${TENANT_PROFILE:-default}"
  zip_tenant_slug="${zip_tenant_slug//[^A-Za-z0-9]/-}"
  ZIP_PATH="${zip_tmp_dir}/aegis-id-web-${DEPLOY_ENV}-${zip_tenant_slug}-$$.zip"
  ZIP_PATH_IS_TEMPORARY=1
fi

cleanup_zip() {
  if [ "${ZIP_PATH_IS_TEMPORARY:-0}" = "1" ] && [ -n "${ZIP_PATH:-}" ]; then
    rm -f "$ZIP_PATH"
  fi
}
trap cleanup_zip EXIT
DEPLOY_TIMEOUT_SECONDS="${DEPLOY_TIMEOUT_SECONDS:-900}"
POLL_INTERVAL_SECONDS="${POLL_INTERVAL_SECONDS:-10}"
AZURE_LOGIN="${AZURE_LOGIN:-auto}"
VERIFY_ONLY="${VERIFY_ONLY:-0}"
ALLOW_DIRTY="${ALLOW_DIRTY:-0}"

log() {
  printf '\n[%s] %s\n' "$(date '+%H:%M:%S')" "$*"
}

fail() {
  printf '\nERROR: %s\n' "$*" >&2
  exit 1
}

warn() {
  printf 'WARNING: %s\n' "$*" >&2
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || fail "Required command not found: $1"
}

wait_for_http_status() {
  local url="$1"
  local expected_status="${2:-200}"
  local timeout_seconds="${3:-$DEPLOY_TIMEOUT_SECONDS}"
  local started_at
  started_at="$(date +%s)"

  while true; do
    local status
    status="$(curl -k -L -sS -o /dev/null -w '%{http_code}' "$url" || true)"
    if [[ "$status" == "$expected_status" ]]; then
      log "Ready: $url returned $status"
      return 0
    fi

    local now
    now="$(date +%s)"
    if (( now - started_at >= timeout_seconds )); then
      fail "Timed out waiting for $url to return $expected_status. Last status: $status"
    fi

    printf '.'
    sleep "$POLL_INTERVAL_SECONDS"
  done
}

# Waits for the site to serve a SPECIFIC commit, by polling the build marker
# the packaging step writes to public/build.txt.
#
# `wait_for_webapp_running` cannot answer this and never could: App Service
# `state` is the state somebody configured, so it reads Running while the
# container behind it is crash-looping, and `/api/health` answers 200 from
# whichever container is up — including the previous one. Only the marker
# distinguishes "the site is up" from "the site is up on the build I just
# shipped".
wait_for_build_marker() {
  local url="$1"
  local expected_sha="$2"
  local timeout_seconds="${3:-$DEPLOY_TIMEOUT_SECONDS}"
  local started_at
  started_at="$(date +%s)"

  while true; do
    local served
    # `tr -d` because the file ends in a newline, and a 404 page could answer
    # with anything at all — only an exact match counts.
    served="$(curl -k -L -sS --max-time 30 "${url%/}/build.txt" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$served" == "$expected_sha" ]]; then
      printf '\n'
      log "Serving the deployed build: ${served:0:12}"
      return 0
    fi

    local now
    now="$(date +%s)"
    if (( now - started_at >= timeout_seconds )); then
      printf '\n'
      fail "Timed out waiting for ${url%/} to serve ${expected_sha:0:12}. Last marker: ${served:-none}"
    fi

    printf '.'
    sleep "$POLL_INTERVAL_SECONDS"
  done
}

wait_for_webapp_running() {
  local timeout_seconds="${1:-$DEPLOY_TIMEOUT_SECONDS}"
  local started_at
  started_at="$(date +%s)"

  while true; do
    local state
    state="$(
      az webapp show \
        --resource-group "$AZURE_RESOURCE_GROUP" \
        --name "$AZURE_WEBAPP_NAME" \
        --query state \
        --output tsv 2>/dev/null || true
    )"

    if [[ "$state" == "Running" ]]; then
      log "App Service state is Running"
      return 0
    fi

    local now
    now="$(date +%s)"
    if (( now - started_at >= timeout_seconds )); then
      fail "Timed out waiting for App Service state to be Running. Last state: ${state:-unknown}"
    fi

    printf '.'
    sleep "$POLL_INTERVAL_SECONDS"
  done
}

# Kudu's zip deploy runs an Oryx build (npm install on the App Service host),
# and on the F1 tier that can take four or five minutes — longer than the
# gateway in front of the synchronous deploy call is willing to wait. The call
# then reports a 504 while the build carries on and succeeds, so a synchronous
# deploy is a coin toss between "worked" and "worked, but the script said it
# failed". Deploy asynchronously and watch the deployment itself instead.
kudu_latest_deployment_field() {
  local field="$1"
  az rest --method get \
    --url "https://${AZURE_WEBAPP_NAME}.scm.azurewebsites.net/api/deployments/latest" \
    --resource https://management.azure.com/ \
    --query "$field" --output tsv 2>/dev/null || true
}

wait_for_kudu_deployment() {
  local previous_id="${1:-}"
  local timeout_seconds="${2:-$DEPLOY_TIMEOUT_SECONDS}"
  local started_at
  started_at="$(date +%s)"
  local kudu_url="https://${AZURE_WEBAPP_NAME}.scm.azurewebsites.net/api/deployments/latest"

  while true; do
    local id status complete message
    id="$(kudu_latest_deployment_field id)"
    # Until Kudu has registered the new deployment, "latest" is still the old
    # one — which finished successfully, and must not be mistaken for this one.
    if [[ -n "$id" && "$id" != "$previous_id" ]]; then
      status="$(kudu_latest_deployment_field status)"
      complete="$(kudu_latest_deployment_field complete)"
      message="$(kudu_latest_deployment_field progress)"

      # Kudu status codes: 0 Pending, 1 Building, 2 Deploying, 3 Failed, 4 Success.
      if [[ "$complete" == "true" && "$status" == "4" ]]; then
        printf '\n'
        log "Kudu deployment succeeded"
        return 0
      fi
      if [[ "$status" == "3" ]]; then
        printf '\n'
        fail "Kudu deployment failed. Read the log at ${kudu_url%/latest}"
      fi
    fi

    local now
    now="$(date +%s)"
    if (( now - started_at >= timeout_seconds )); then
      printf '\n'
      fail "Timed out waiting for the Kudu deployment to finish. Check ${kudu_url}. Last status: ${status:-unknown} ${message:-}"
    fi

    printf '.'
    sleep "$POLL_INTERVAL_SECONDS"
  done
}

assert_content_type_contains() {
  local url="$1"
  local expected="$2"
  local headers
  headers="$(curl -k -L -sS -I "$url" | tr -d '\r')"

  if ! printf '%s\n' "$headers" | awk 'tolower($0) ~ /^content-type:/ { print tolower($0) }' | grep -q "$expected"; then
    printf '%s\n' "$headers" >&2
    fail "$url did not return expected Content-Type containing '$expected'."
  fi

  log "Verified Content-Type for $url contains '$expected'"
}

require_cmd az
require_cmd curl
require_cmd npm
require_cmd node
require_cmd zip

# Before anything is installed, built or uploaded. The zip further down is
# made from the working tree rather than from a commit, so this is the last
# point at which a tree nobody could reconstruct can still be refused.
# VERIFY_ONLY packages and uploads nothing, so it has nothing to be wrong
# about — it is the one mode that may run against whatever is on disk.
if [[ "$VERIFY_ONLY" != "1" ]]; then
  assert_clean_checkout "$ROOT_DIR" "$DEPLOY_ENV" "$ALLOW_DIRTY" \
    || fail "Refusing to deploy a checkout that cannot be named by a commit."
fi

clean_test_env=(
  env -i
  "PATH=$PATH"
  "HOME=$HOME"
  "TMPDIR=${TMPDIR:-/tmp}"
  "USER=${USER:-}"
  "NODE_ENV=test"
  "APP_ENV=local"
)

cd "$ROOT_DIR"

log "Deploying Vanguard Aegis ID to Azure App Service"
log "Tenant:        $AZURE_TENANT_ID"
log "Subscription:  $AZURE_SUBSCRIPTION_ID"
log "Resource group:$AZURE_RESOURCE_GROUP"
log "Web app:       $AZURE_WEBAPP_NAME"
log "Base URL:      $APP_PUBLIC_BASE_URL"
log "Example app:   $BUSINESS_EXPENSES_APP_URL"
log "Env file:      $ENV_FILE_PATH"
if [[ -n "${TENANT_PROFILE:-}" ]]; then
  log "Tenant profile:$TENANT_PROFILE"
fi

if [[ "$VERIFY_ONLY" == "1" ]]; then
  log "VERIFY_ONLY=1 set; skipping local install, tests, app settings, packaging, and zip deploy"
elif [[ "${SKIP_NPM_INSTALL:-0}" != "1" ]]; then
  log "Installing Node dependencies"
  npm install
else
  log "Skipping npm install"
fi

if [[ "$VERIFY_ONLY" == "1" ]]; then
  :
elif [[ "${SKIP_TESTS:-0}" != "1" ]]; then
  log "Running local verification"
  "${clean_test_env[@]}" node --check public/scripts/main.js
  "${clean_test_env[@]}" npm run smoke
  "${clean_test_env[@]}" npm test
else
  log "Skipping local tests"
fi

if [[ "$AZURE_LOGIN" == "always" ]] || ! az account show >/dev/null 2>&1; then
  log "Starting Azure login. Complete the browser/device prompt if requested."
  az login --tenant "$AZURE_TENANT_ID" --output none
else
  log "Azure CLI is already authenticated"
fi

log "Selecting Azure subscription: $AZURE_SUBSCRIPTION_ID"
az account set --subscription "$AZURE_SUBSCRIPTION_ID"

if [[ "$VERIFY_ONLY" != "1" ]]; then
  if [[ -z "${SESSION_SECRET:-}" ]]; then
    log "Looking for an existing SESSION_SECRET app setting"
    SESSION_SECRET="$(
      az webapp config appsettings list \
        --resource-group "$AZURE_RESOURCE_GROUP" \
        --name "$AZURE_WEBAPP_NAME" \
        --query "[?name=='SESSION_SECRET'].value | [0]" \
        --output tsv 2>/dev/null || true
    )"
  fi

  if [[ -z "${SESSION_SECRET:-}" ]]; then
    log "Generating a new SESSION_SECRET for Aegis ID"
    SESSION_SECRET="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))")"
  fi

  log "Applying App Service settings"
  app_settings=(
    "APP_ENV=$DEPLOY_ENV"
    "NODE_ENV=${NODE_ENV:-production}"
    "SESSION_SECRET=$SESSION_SECRET"
    "SCM_DO_BUILD_DURING_DEPLOYMENT=true"
    "WEBSITE_NODE_DEFAULT_VERSION=$WEBSITE_NODE_DEFAULT_VERSION"
    "APP_PUBLIC_BASE_URL=$APP_PUBLIC_BASE_URL"
    "PUBLIC_BASE_URL=$PUBLIC_BASE_URL"
    "BUSINESS_EXPENSES_APP_URL=$BUSINESS_EXPENSES_APP_URL"
  )

  append_if_set() {
    local key="$1"
    if [[ -n "${!key:-}" ]]; then
      app_settings+=("$key=${!key}")
    fi
  }

  # Settings that describe the published apps and the people behind them. They
  # belong to production alone: a dev or qa site that shows the public App Store
  # listing or the production support mailbox sends a tester somewhere nobody
  # expected them, and support then fields questions about builds that were
  # never released.
  #
  # Blanked rather than skipped. append_if_set omits an empty value, and
  # omitting a setting does not remove it — App Service keeps whatever the last
  # deployment left. So a value that reached dev once, by a mistake or an
  # earlier version of this script, would stay there for good. Sending an
  # explicit empty string is what actually guarantees the rule.
  PROD_ONLY_KEYS=(SUPPORT_EMAIL APP_STORE_URL PLAY_STORE_URL PRIVACY_POLICY_URL)

  if [[ "$DEPLOY_ENV" != "prod" ]]; then
    for key in "${PROD_ONLY_KEYS[@]}"; do
      if [[ -n "${!key:-}" ]]; then
        log "Withheld from $DEPLOY_ENV (production only): $key"
      fi
      unset "$key"
      app_settings+=("$key=")
    done
  fi

  for key in \
    IOS_TESTFLIGHT_PUBLIC_URL ANDROID_TESTING_URL \
    SUPPORT_EMAIL APP_STORE_URL PLAY_STORE_URL PRIVACY_POLICY_URL \
    USER_STORE_PATH SUBSCRIPTION_STORE_PATH SUBSCRIBER_WORKSPACE_STORE_PATH TRANSACTION_STORE_PATH \
    ISSUER_ORG_STORE_PATH ORG_ADMIN_STORE_PATH ORG_ADMIN_EVENT_STORE_PATH CREDENTIAL_IMPORT_STORE_PATH OIDC_WALLET_SESSION_STORE_PATH \
    OIDC_CODE_STORE_PATH OIDC_WALLET_SIGNIN_STORE_PATH WALLET_CHALLENGE_STORE_PATH WALLET_PASSKEY_STORE_PATH AUDIT_STORE_PATH \
    WALLET_STORE_PATH WALLET_CONTACT_CHALLENGE_STORE_PATH WALLET_RECOVERY_CODE_STORE_PATH \
    WALLET_RECOVERY_REQUEST_STORE_PATH NOTIFICATION_SETTINGS_STORE_PATH \
    NOTIFICATION_LOG_STORE_PATH PASSWORD_RESET_STORE_PATH SIGN_IN_METHOD_STORE_PATH \
    ACCOUNT_RECOVERY_CODE_STORE_PATH EMAIL_VERIFICATION_STORE_PATH ACCOUNT_REENROLMENT_STORE_PATH \
    REGISTRATION_CODE_STORE_PATH CHECKOUT_SESSION_STORE_PATH ORGANIZATION_IDENTITY_STORE_PATH ROOT_WALLET_STORE_PATH ROOT_WALLET_POLICY_ENFORCED TEST_FIXTURES_ENABLED CUSTOM_HOSTING_PROVIDER HOSTING_AZURE_SUBSCRIPTION_ID WALLET_SIGNIN_FORCE_ENABLED BREAK_GLASS_STORE_PATH \
    PLATFORM_OPERATOR_EMAILS \
    STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET STRIPE_PUBLISHABLE_KEY \
    SMTP_HOST SMTP_PORT SMTP_SECURE SMTP_REQUIRE_TLS SMTP_USERNAME SMTP_PASSWORD SMTP_FROM_ADDRESS SMTP_FROM_NAME GRAPH_MAIL_TENANT_ID GRAPH_MAIL_CLIENT_ID GRAPH_MAIL_CLIENT_SECRET GRAPH_MAIL_FROM_ADDRESS GRAPH_MAIL_FROM_NAME \
    RELEASES_REPO GITHUB_TOKEN RELEASES_CACHE_SECONDS \
    ARIES_ORG_INVITATION_MODE CREDENTIAL_ASSURANCE_MODE CREDENTIAL_ASSURANCE_HIGH_SIGNALS \
    CREDENTIAL_ASSURANCE_HIGH_ROLE_PATTERN CREDENTIAL_ASSURANCE_DEFAULT \
    AUDIT_CHAIN_ENABLED AUDIT_SIGNING_ENABLED AUDIT_SIGNING_MODE AUDIT_SIGNING_KEYVAULT_KEY_ID \
    AUDIT_ANCHOR_MODE AUDIT_ANCHOR_CONTAINER AUDIT_ANCHOR_INTERVAL_SECONDS \
    AUDIT_SIGNING_LOCAL_KEY_PATH AUDIT_ANCHOR_DIR \
    IOS_APP_BUNDLE_IDS DIGITAL_SIGNATURE_APP_URL WALLET_URL_SCHEME \
    APPROVER_RECOVERY_STORE_PATH \
    CONNECTED_APP_STORE_PATH CONNECTED_APP_LOG_STORE_PATH CONNECTED_APP_OAUTH_CODE_STORE_PATH \
    CONNECTED_APP_SIGNING_KEY_STORE_PATH CONNECTED_APP_UPSTREAM_STATE_STORE_PATH CONNECTED_APP_SECRET_ENCRYPTION_KEY \
    AUTH_ADAPTER_STORE_PATH AUTH_ADAPTER_STATE_STORE_PATH ADAPTER_FRAMEWORK_ENABLED \
    CONNECTED_APP_UPSTREAM_IDP_MODE CONNECTED_APP_UPSTREAM_ENTRA_TENANT_ID CONNECTED_APP_UPSTREAM_ENTRA_CLIENT_ID \
    CONNECTED_APP_UPSTREAM_ENTRA_CLIENT_SECRET CONNECTED_APP_UPSTREAM_ENTRA_REDIRECT_URI CONNECTED_APP_UPSTREAM_ENTRA_SCOPES \
    CONNECTED_APP_UPSTREAM_ENTRA_ISSUER CONNECTED_APP_UPSTREAM_ENTRA_AUTHORIZATION_ENDPOINT \
    CONNECTED_APP_UPSTREAM_ENTRA_TOKEN_ENDPOINT CONNECTED_APP_UPSTREAM_ENTRA_JWKS_URI \
    DEFAULT_MFA_METHOD PASSKEY_RP_NAME PASSKEY_RP_ID PASSKEY_ORIGIN \
    IOS_APP_TEAM_ID IOS_APP_BUNDLE_ID ANDROID_APP_PACKAGE_NAME ANDROID_SHA256_CERT_FINGERPRINTS \
    VID_MODE AZURE_TENANT_ID AZURE_CLIENT_ID AZURE_CLIENT_SECRET VID_CLIENT_NAME VID_AUTHORITY_DID \
    VID_MANIFEST_URL VID_CREDENTIAL_TYPE VID_CALLBACK_API_KEY \
    AEGIS_DID_WEB_ENABLED AEGIS_DID_WEB_DOMAIN AEGIS_DID_WEB_ORIGIN AEGIS_DID_WEB_ID \
    AEGIS_DID_WEB_DID_DOCUMENT_URL AEGIS_DID_WEB_CONFIGURATION_URL AEGIS_DID_WEB_KEY_NAME \
    AEGIS_DID_WEB_KEY_ALG AEGIS_DID_WEB_KEY_CURVE AEGIS_DID_WEB_KEYVAULT_URL AEGIS_DID_WEB_KEYVAULT_KEY_ID \
    AEGIS_DID_WEB_CACHE_TTL_SECONDS AEGIS_DID_WEB_CREDENTIAL_TTL_DAYS \
    ARIES_HOLDER_ADMIN_URL ARIES_ISSUER_ADMIN_URL ARIES_VERIFIER_ADMIN_URL ARIES_MEDIATOR_ADMIN_URL \
    ARIES_ADMIN_API_KEY ARIES_HOLDER_ADMIN_API_KEY ARIES_ISSUER_ADMIN_API_KEY ARIES_VERIFIER_ADMIN_API_KEY \
    ARIES_MEDIATOR_ADMIN_API_KEY OIDC_WALLET_DEMO_MODE OIDC_WALLET_ISSUER OIDC_WALLET_PUBLIC_BASE_URL \
    OIDC_WALLET_AUTHORIZATION_ENDPOINT OIDC_WALLET_CLIENT_ID OIDC_WALLET_SCOPE OIDC_WALLET_SESSION_TTL_SECONDS
  do
    append_if_set "$key"
  done

  az webapp config appsettings set \
    --resource-group "$AZURE_RESOURCE_GROUP" \
    --name "$AZURE_WEBAPP_NAME" \
    --settings "${app_settings[@]}" \
    --output none

  # A marker naming the commit in this package, served as a static file.
  #
  # Without it, "is the site up?" is the only question a deploy can answer, and
  # the answer is yes while the PREVIOUS container is still serving — which is
  # how a QA deploy looked finished eleven minutes before the commit it was
  # supposed to carry even existed. With it, the caller can poll until the site
  # serves the build it just shipped, which is the question that was actually
  # being asked.
  #
  # Static and unauthenticated on purpose: /health needs a session, and a 401
  # proves nothing about which build answered it. The repository is public, so
  # the SHA discloses nothing.
  build_sha="$(git -C "$ROOT_DIR" rev-parse HEAD 2>/dev/null || echo unknown)"
  printf '%s\n' "$build_sha" > "$ROOT_DIR/public/build.txt"
  log "Build marker: $build_sha"

  log "Creating zip package: $ZIP_PATH"
  rm -f "$ZIP_PATH"
  zip -r "$ZIP_PATH" . \
    -x "node_modules/*" \
    -x ".git/*" \
    -x ".env" \
    -x ".env.*" \
    -x "data/*" \
    -x "artifacts/*" \
    -x "ios/*" \
    -x "android/*" \
    -x "business-expenses/*" \
    -x "docs/tutorial/rcmp-aegis-portal-concept.html" \
    -x "*.DS_Store" \
    -x "*.zip" \
    >/dev/null

  # A stopped or quota-stopped app refuses the upload, and Kudu answers with a
  # page of HTML rather than a reason — "Status Code: 403" and a stylesheet.
  # Asking first turns that into the actual cause.
  site_state="$(
    az webapp show \
      --resource-group "$AZURE_RESOURCE_GROUP" \
      --name "$AZURE_WEBAPP_NAME" \
      --query state --output tsv 2>/dev/null || true
  )"
  case "$site_state" in
    QuotaExceeded)
      fail "$AZURE_WEBAPP_NAME has exceeded its App Service plan quota, so it is stopped and will refuse this deployment.

A Free (F1) plan allows 60 CPU-minutes a day and stops every app on the plan
once they are spent. The quota resets at 00:00 UTC, but a plan that ran out
once will run out again — and a production host backing a store listing cannot
be down for the rest of the day.

Move the plan to Basic, which has no CPU quota:

  az appservice plan update --name <plan> --resource-group $AZURE_RESOURCE_GROUP --sku B1"
      ;;
    Stopped)
      fail "$AZURE_WEBAPP_NAME is stopped and will refuse this deployment. Start it with:

  az webapp start --resource-group $AZURE_RESOURCE_GROUP --name $AZURE_WEBAPP_NAME"
      ;;
  esac

  log "Deploying zip package to Azure App Service"
  previous_deployment_id="$(kudu_latest_deployment_field id)"
  # --async: the call returns once the package is accepted; the build is
  # watched below. A failure here is usually a real failure — the package did
  # not get through — so it is not swallowed, with one documented exception
  # handled below.
  deploy_output="$(mktemp -t aegis-deploy-output)"
  deploy_status=0
  # `if !` rather than `|| true` so that `set -e` does not abort here, and
  # because a trailing `|| true` would run a command of its own and reset
  # PIPESTATUS. pipefail is on, so the pipeline carries az's own status.
  if ! az webapp deploy \
    --resource-group "$AZURE_RESOURCE_GROUP" \
    --name "$AZURE_WEBAPP_NAME" \
    --src-path "$ZIP_PATH" \
    --type zip \
    --restart true \
    --async true \
    --output none 2>&1 | tee "$deploy_output"; then
    deploy_status=1
  fi

  if (( deploy_status != 0 )); then
    # The one failure that is not one. App Service gives a new container ten
    # minutes to start, and the first container after a deployment sometimes
    # boots before the package has finished landing: it finds no
    # oryx-manifest.toml, so it never extracts node_modules, runs the PREVIOUS
    # package against no dependencies, and dies with `Cannot find module
    # 'express'`. Azure then starts another one, which finds the manifest and
    # comes up perfectly — but by then the ten minutes are spent and the CLI
    # has already called the deployment failed.
    #
    # That is what happened to qa on 26 Dec: the CLI reported failure at 913s
    # and the site had been serving the new build since 913s-ish + a few
    # minutes, with the right commit in its marker. The chain stopped, and the
    # deploy it stopped for had worked.
    #
    # So this one error is not trusted on its own — it is checked. The build
    # marker below is the arbiter, and it cannot be fooled by a stale
    # container, which is the whole reason it exists. Every other failure is
    # still fatal, and a site that genuinely did not come up still fails here,
    # just a few minutes later and with a truthful reason.
    if grep -qiE 'failed to start within|worker proc?cess failed to start' "$deploy_output" \
       && [[ -n "$build_sha" && "$build_sha" != "unknown" ]]; then
      rm -f "$deploy_output"
      warn "App Service reported that the site did not start within its limit."
      warn "Checking whether it came up afterwards before treating that as a failure."
      log "Waiting for $APP_PUBLIC_BASE_URL to serve ${build_sha:0:12}"
      wait_for_build_marker "$APP_PUBLIC_BASE_URL" "$build_sha" "$DEPLOY_TIMEOUT_SECONDS"
      log "The site started late. Continuing with the usual checks."
    else
      rm -f "$deploy_output"
      # Including a start timeout with no usable build marker: without one
      # there is nothing to check the site against, and "it answers" is the
      # claim that was wrong in the first place.
      fail "az webapp deploy failed. The output above is the whole of it."
    fi
  else
    rm -f "$deploy_output"
    log "Waiting for the Kudu build and deployment to finish"
    wait_for_kudu_deployment "$previous_deployment_id" "$DEPLOY_TIMEOUT_SECONDS"
  fi
fi

log "Waiting for App Service state to be Running"
wait_for_webapp_running "$DEPLOY_TIMEOUT_SECONDS"

log "Polling app health endpoint"
wait_for_http_status "${APP_PUBLIC_BASE_URL%/}/api/health" 200 "$DEPLOY_TIMEOUT_SECONDS"

log "Verifying mobile app association documents"
wait_for_http_status "${APP_PUBLIC_BASE_URL%/}/.well-known/apple-app-site-association" 200 180
assert_content_type_contains "${APP_PUBLIC_BASE_URL%/}/.well-known/apple-app-site-association" "application/json"
wait_for_http_status "${APP_PUBLIC_BASE_URL%/}/.well-known/assetlinks.json" 200 180
assert_content_type_contains "${APP_PUBLIC_BASE_URL%/}/.well-known/assetlinks.json" "application/json"

log "Verifying MediaPipe runtime assets"
wait_for_http_status "${APP_PUBLIC_BASE_URL%/}/vendor/mediapipe/face_detection/face_detection.js" 200 180
assert_content_type_contains "${APP_PUBLIC_BASE_URL%/}/vendor/mediapipe/face_detection/face_detection.js" "application/javascript"

wait_for_http_status "${APP_PUBLIC_BASE_URL%/}/vendor/mediapipe/face_detection/face_detection_solution_simd_wasm_bin.wasm" 200 180
assert_content_type_contains "${APP_PUBLIC_BASE_URL%/}/vendor/mediapipe/face_detection/face_detection_solution_simd_wasm_bin.wasm" "application/wasm"

log "Deployment complete"
printf '\nOpen: %s\n' "$APP_PUBLIC_BASE_URL"

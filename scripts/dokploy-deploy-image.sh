#!/usr/bin/env bash
# Points one Dokploy application at an exact multi-platform image reference and
# deploys it. Runs only inside .github/workflows/deploy.yml; see
# docs/ops/deployment.md "Multi-platform image pipeline".
#
# Usage: dokploy-deploy-image.sh <image@sha256:digest> [site-url expected-release-id]
# Env:   DOKPLOY_URL, DOKPLOY_API_KEY, DOKPLOY_APPLICATION_ID
set -euo pipefail

image_ref="$1"
site_url="${2:-}"
expected_release_id="${3:-}"
digest_hex="${image_ref##*@sha256:}"
if [[ ! "$digest_hex" =~ ^[a-f0-9]{64}$ ]]; then
  echo "::error::Dokploy deployment requires an exact image digest, got ${image_ref}" >&2
  exit 1
fi

api="${DOKPLOY_URL%/}/api"
# shellcheck source=scripts/dokploy-get.sh
source "$(dirname "${BASH_SOURCE[0]}")/dokploy-get.sh"
dokploy_post() {
  local response status curl_status=0
  dokploy_check_access || return 1
  response="$(dokploy_headers | curl -q -fs --connect-timeout 10 --max-time 30 -H @- \
    -H 'content-type: application/json' -X POST --data "$2" --write-out $'\n%{http_code}' "${api}/$1")" || curl_status=$?
  status="${response##*$'\n'}"
  [[ "${status}" =~ ^[0-9]{3}$ ]] || status=unavailable
  if [[ "${curl_status}" != 0 || "${status}" != 200 ]]; then
    printf 'Dokploy %s write failed: curl=%s HTTP=%s\n' "$1" "${curl_status}" "${status}" >&2
    return 1
  fi
  printf '%s' "${response%$'\n'*}"
}

application="$(dokploy_get_application)"
current_image="$(jq -r '.dockerImage // ""' <<<"${application}")"
current_source="$(jq -r '.sourceType' <<<"${application}")"
labels_swarm="$(jq -c '.labelsSwarm // {}' <<<"${application}")"
# Dokploy resolves ${DOKPLOY_SOURCE_REVISION} only for Git sources and refuses it on an image deploy.
target_labels="$(jq -c --arg sha "${GITHUB_SHA:?}" \
  '. + {"otel.service.version": $sha}
   | with_entries(if .value == "${DOKPLOY_SOURCE_REVISION}" then .value = $sha else . end)' <<<"${labels_swarm}")"
current_auto_deploy="$(jq -r '.autoDeploy' <<<"${application}")"
echo "Dokploy application: sourceType=${current_source} dockerImage=${current_image:-<none>}"

# For an image source Dokploy authenticates Swarm pulls with application-level
# username/password/registryUrl when set and only otherwise with registryId.
# Every node must pull through the attached registry record.
if ! jq -e '.registryId != null and .username == null and .password == null and .registryUrl == null' <<<"${application}" >/dev/null; then
  echo "::error::Dokploy application must pull through registryId with no application-level registry credentials" >&2
  exit 1
fi

# The first run converts a native Git build to an image source and turns off the
# Git push trigger, which would otherwise queue a second deployment per push;
# later runs only swap the digest. expectedDockerImage rejects a concurrent writer.
if [[ "${current_source}" != "docker" || "${current_image}" != "${image_ref}" || "${current_auto_deploy}" != "false" || "${labels_swarm}" != "${target_labels}" ]]; then
  # Dokploy requires the expected image and labels together, with replacements.
  update_body="$(jq -nc --arg id "${DOKPLOY_APPLICATION_ID}" --arg image "${image_ref}" --arg expected "${current_image}" \
    --argjson labels "${labels_swarm}" --argjson target "${target_labels}" \
    '{applicationId: $id, sourceType: "docker", dockerImage: $image, autoDeploy: false, labelsSwarm: $target}
     + (if $expected == "" then {} else {expectedDockerImage: $expected, expectedLabelsSwarm: $labels} end)')"
  update_reply="$(dokploy_post application.update "${update_body}")"
  if ! jq -es 'length == 1 and .[0] == true' <<<"${update_reply}" >/dev/null 2>&1; then
    printf '%s\n' 'Dokploy did not acknowledge the application update' >&2
    exit 1
  fi
fi

# Runtime-reference repairs must not reuse a failed deployment for the same image,
# so GitHub Actions runs/reruns (GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT) mint a
# distinct key while an unchanged retry within the same attempt stays idempotent.
# Keep configuration on stdin, not argv or logs.
deployment_key="$(jq -cS --arg image "${image_ref}" --argjson labels "${target_labels}" \
  --arg run_id "${GITHUB_RUN_ID:-}" --arg attempt "${GITHUB_RUN_ATTEMPT:-1}" \
  '{image: $image, labels: $labels, env: (.env // ""), runId: $run_id, runAttempt: $attempt}' <<<"${application}" | sha256sum | cut -d ' ' -f 1)"
deploy_body="$(jq -nc --arg id "${DOKPLOY_APPLICATION_ID}" --arg image "${image_ref}" --arg key "${deployment_key}" \
  --argjson labels "${target_labels}" \
  '{applicationId: $id, expectedDockerImage: $image, expectedLabelsSwarm: $labels, idempotencyKey: $key}')"
deployment_response="$(dokploy_post application.deploy "${deploy_body}")"
if ! deployment_id="$(jq -ers 'select(length == 1) | .[0].deploymentId | select(type == "string" and length > 0)' <<<"${deployment_response}" 2>/dev/null)"; then
  printf '%s\n' 'Dokploy deployment reply did not contain an ID' >&2
  exit 1
fi
echo "Dokploy deployment ${deployment_id} submitted"

# Dokploy reports `done` only after Swarm's start-first update converges. The
# scheduler's new task turns healthy only after its entrypoint bootstrap (the
# 15-minute HEALTHCHECK start period in scheduler/Dockerfile), followed by the
# 180-second update monitor; those deploys finish at about 16 minutes.
deadline=$((SECONDS + 1500))
while true; do
  status="$(dokploy_get "deployment.all?applicationId=${DOKPLOY_APPLICATION_ID}" |
    jq -r --arg id "${deployment_id}" '.[] | select(.deploymentId == $id) | .status')" || status="unreadable"
  case "${status}" in
    done) break ;;
    error)
      echo "::error::Dokploy deployment ${deployment_id} failed" >&2
      exit 1
      ;;
  esac
  if ((SECONDS >= deadline)); then
    echo "::error::Dokploy deployment ${deployment_id} did not finish in 25 minutes (status=${status:-missing})" >&2
    exit 1
  fi
  sleep 5
done
echo "Dokploy deployment ${deployment_id} done"
# A site behind Cloudflare Access (the development site) admits the release probe
# only with the deploy's Access identity; a public site never receives it.
probe_headers=""
if [[ "${RELEASE_PROBE_ACCESS:-}" == true && -n "${site_url}" ]]; then
  if [[ "${site_url}" != https://* || -z "${CF_ACCESS_CLIENT_ID:-}" || -z "${CF_ACCESS_CLIENT_SECRET:-}" ]]; then
    echo "::error::the release probe for ${site_url} needs HTTPS and the Access identity" >&2
    exit 1
  fi
  probe_headers="$(printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s' \
    "${CF_ACCESS_CLIENT_ID}" "${CF_ACCESS_CLIENT_SECRET}")"
fi
unset CF_ACCESS_CLIENT_ID CF_ACCESS_CLIENT_SECRET DOKPLOY_ACCESS_ORIGIN DOKPLOY_API_KEY

[[ -z "${site_url}" ]] && exit 0

# Dokploy records `done` once Docker accepts service.update, before the
# start-first rollout replaces every replica. The site advertises its release
# as `?dpl=<id>`; the rollout has converged once consecutive uncached requests,
# which the load balancer spreads across replicas, all serve the new release.
required_streak=8
streak=0
deadline=$((SECONDS + 900))
while ((streak < required_streak)); do
  # Headers go on stdin so the Access secret never appears in process arguments.
  served="$(printf '%s' "${probe_headers}" | curl -q -fsS --connect-timeout 10 --max-time 30 -H @- \
    -H 'cache-control: no-cache' "${site_url%/}/?release-probe=${expected_release_id}-${SECONDS}" |
    grep -oE 'dpl=[A-Za-z0-9_-]+' | sort -u | tr '\n' ' ' || true)"
  # The RSC flight payload can split a chunk URL at a flush boundary, leaving a
  # truncated `dpl=` token; only a token that is not a prefix of the expected
  # release marks an old replica.
  converged=false
  if [[ " ${served}" == *" dpl=${expected_release_id} "* ]]; then
    converged=true
    for token in ${served}; do
      [[ "${expected_release_id}" == "${token#dpl=}"* ]] || converged=false
    done
  fi
  if [[ "${converged}" == true ]]; then
    streak=$((streak + 1))
  else
    streak=0
  fi
  ((streak >= required_streak)) && break
  if ((SECONDS >= deadline)); then
    echo "::error::${site_url} still serves '${served}', expected dpl=${expected_release_id}" >&2
    exit 1
  fi
  sleep 5
done
echo "${site_url} serves release ${expected_release_id} on ${required_streak} consecutive requests"

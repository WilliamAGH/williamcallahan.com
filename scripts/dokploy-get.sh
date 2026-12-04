#!/usr/bin/env bash

dokploy_check_access() {
  local access_id="${CF_ACCESS_CLIENT_ID:-}" access_secret="${CF_ACCESS_CLIENT_SECRET:-}"
  if [[ -z "${access_id}" && -z "${access_secret}" ]]; then
    return 0
  fi
  if [[ -z "${access_id}" || -z "${access_secret}" ]]; then
    printf '%s\n' 'Dokploy Access credentials must be configured together' >&2
    return 1
  fi
  local origin="${DOKPLOY_URL:-}" approved="${DOKPLOY_ACCESS_ORIGIN:-}"
  if [[ ! "${origin%/}" =~ ^https://[A-Za-z0-9.-]+(:443)?$ || "${origin%/}" != "${approved%/}" ]]; then
    printf '%s\n' 'Dokploy Access requires the approved HTTPS origin' >&2
    return 1
  fi
}

dokploy_select_application() {
  case "${DEPLOY_IMAGE_KIND:-}" in
    web) DOKPLOY_APPLICATION_ID="${DOKPLOY_WEB_APPLICATION_ID:-}" ;;
    scheduler) DOKPLOY_APPLICATION_ID="${DOKPLOY_SCHEDULER_APPLICATION_ID:-}" ;;
    *) printf '%s\n' 'Unknown Dokploy deployment target' >&2; return 1 ;;
  esac
  : "${DOKPLOY_APPLICATION_ID:?Missing Dokploy application ID for the selected target}"
  export DOKPLOY_APPLICATION_ID
}

dokploy_headers() {
  printf 'x-api-key: %s\n' "${DOKPLOY_API_KEY}"
  if [[ -n "${CF_ACCESS_CLIENT_ID:-}" ]]; then
    printf 'CF-Access-Client-Id: %s\nCF-Access-Client-Secret: %s\n' \
      "${CF_ACCESS_CLIENT_ID}" "${CF_ACCESS_CLIENT_SECRET}"
  fi
}

# Dokploy reads return JSON. Report only safe response metadata when an ingress
# reply is not the API response; its body may contain application configuration.
dokploy_get() {
  local route="$1" reply metadata http_status content_type redirect_path media body download_size
  local curl_status=0 json_body=unchecked redirect=none
  dokploy_check_access || return 1
  reply="$(dokploy_headers | curl -q -s --connect-timeout 10 --max-time 30 -H @- \
      --write-out $'\n%{http_code}\t%{content_type}\t%{redirect_url}\t%{size_download}' "${DOKPLOY_URL%/}/api/${route}")" || curl_status=$?
  metadata="${reply##*$'\n'}"
  download_size="${metadata##*$'\t'}"
  metadata="${metadata%$'\t'*}"
  http_status="${metadata%%$'\t'*}"
  [[ "${http_status}" =~ ^[0-9]{3}$ ]] || http_status=unavailable
  metadata="${metadata#*$'\t'}"
  content_type="${metadata%%$'\t'*}"
  case "${content_type,,}" in
    application/json|application/json\;*) media=json ;;
    '') media=missing ;;
    *) media=non-json ;;
  esac
  body="${reply%$'\n'*}"
  if [[ "${curl_status}" == 0 && "${http_status}" == 200 && "${media}" == json ]]; then
    if jq -es 'length == 1 and (.[0] | type == "object" or type == "array")' <<<"${body}" >/dev/null 2>&1; then
      printf '%s' "${body}"
      return 0
    fi
    json_body=invalid
  elif [[ "${http_status}" == 401 ]]; then
    json_body=unclassified-refusal
    local LC_ALL=C
    if [[ "${curl_status}" == 0 && "${media}" == json && "${download_size}" == "${#body}" ]] &&
      jq -es 'length == 1 and .[0] == {"message":"Unauthorized"}' <<<"${body}" >/dev/null 2>&1; then
      json_body=standard-auth-refusal
    fi
  elif [[ "${http_status}" == 3[0-9][0-9] ]]; then
    redirect_path="${metadata#*$'\t'}"
    redirect_path="${redirect_path%%[?#]*}"
    if [[ "${redirect_path}" =~ ^https?://[^/]+/cdn-cgi/access/login(/|$) ]]; then
      redirect=access-login-path
    elif [[ "${redirect_path}" == "${DOKPLOY_URL%/}/"* ]]; then
      redirect=configured-base
    elif [[ -n "${redirect_path}" ]]; then
      redirect=other
    fi
  fi
  printf 'Dokploy %s read failed: curl=%s HTTP=%s media=%s body=%s redirect=%s\n' \
    "${route%%\?*}" "${curl_status}" "${http_status}" "${media}" "${json_body}" "${redirect}" >&2
  return 1
}

dokploy_get_application() {
  : "${DOKPLOY_APPLICATION_ID:?Missing Dokploy application ID}"
  local application
  application="$(dokploy_get "application.one?applicationId=${DOKPLOY_APPLICATION_ID}")" || return 1
  if ! jq -e --arg expected "${DOKPLOY_APPLICATION_ID}" '.applicationId == $expected' <<<"${application}" >/dev/null 2>&1; then
    printf '%s\n' 'Dokploy returned a different application' >&2
    return 1
  fi
  printf '%s' "${application}"
}

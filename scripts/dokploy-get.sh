#!/usr/bin/env bash

# Dokploy reads return JSON. Report only safe response metadata when an ingress
# reply is not the API response; its body may contain application configuration.
dokploy_get() {
  local route="$1" reply metadata http_status content_type media curl_status=0
  reply="$(printf 'x-api-key: %s\n' "${DOKPLOY_API_KEY}" |
    curl -fs --connect-timeout 10 --max-time 30 -H @- \
      --write-out $'\n%{http_code}\t%{content_type}' "${DOKPLOY_URL%/}/api/${route}")" || curl_status=$?
  metadata="${reply##*$'\n'}"
  http_status="${metadata%%$'\t'*}"
  [[ "${http_status}" =~ ^[0-9]{3}$ ]] || http_status=unavailable
  content_type="${metadata#*$'\t'}"
  case "${content_type,,}" in
    application/json|application/json\;*) media=json ;;
    '') media=missing ;;
    *) media=non-json ;;
  esac
  if [[ "${curl_status}" != 0 || "${http_status}" != 200 || "${media}" != json ]]; then
    printf 'Dokploy %s read failed: curl=%s HTTP=%s media=%s\n' \
      "${route%%\?*}" "${curl_status}" "${http_status}" "${media}" >&2
    return 1
  fi
  printf '%s' "${reply%$'\n'*}"
}

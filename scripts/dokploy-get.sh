#!/usr/bin/env bash

# Dokploy reads return JSON. Report only safe response metadata when an ingress
# reply is not the API response; its body may contain application configuration.
dokploy_get() {
  local route="$1" reply metadata http_status content_type redirect_path media body
  local curl_status=0 json_body=unchecked redirect=none
  reply="$(printf 'x-api-key: %s\n' "${DOKPLOY_API_KEY}" |
    curl -q -fs --connect-timeout 10 --max-time 30 -H @- \
      --write-out $'\n%{http_code}\t%{content_type}\t%{redirect_url}' "${DOKPLOY_URL%/}/api/${route}")" || curl_status=$?
  metadata="${reply##*$'\n'}"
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

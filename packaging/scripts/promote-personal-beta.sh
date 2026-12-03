#!/usr/bin/env bash
set -euo pipefail

if [[ "${SKIP_SIGNING:-false}" == true ]]; then
  echo "A beta must use the original signed nightly assets." >&2
  exit 1
fi

: "${R2_ACCOUNT_ID:?}" "${BUCKET:?}" "${BASE_URL:?}" "${NIGHTLY:?}" "${NIGHTLY_DIGEST:?}"
version="$(node scripts/prepare-personal-beta.mjs "$NIGHTLY")"
endpoint="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
source="v2/desktop/${NIGHTLY}"
destination="v2/desktop/${version}"

s3() { aws s3api "$@" --bucket "$BUCKET" --endpoint-url "$endpoint"; }
download() {
  aws s3 cp "s3://${BUCKET}/$1" "$2" --endpoint-url "$endpoint" --only-show-errors
}

download "$source/manifest.json" nightly-manifest.json
download "$source/SHA256SUMS" nightly-SHA256SUMS
node scripts/prepare-personal-beta.mjs "$NIGHTLY" "$NIGHTLY_DIGEST" "${BASE_URL%/}/v2/"

# A partially completed promotion can be retried. Existing objects must carry the same verified digest.
publish_immutable() {
  local file="$1" key="$2" type="$3" digest="$4" existing
  if ! s3 put-object --key "$key" --body "$file" --if-none-match '*' \
    --metadata "sha256=$digest" --content-type "$type" \
    --cache-control 'public, max-age=31536000, immutable' >/dev/null; then
    existing="$(s3 head-object --key "$key" --query Metadata.sha256 --output text)"
    if [[ "$existing" != "$digest" ]]; then
      echo "Cannot reuse $key with different or unverified bytes." >&2
      return 1
    fi
  fi
}

mkdir -p release-files
jq -r '.files[] | [.source, .destination, .sha256] | @tsv' beta-plan.json > beta-files.tsv
while IFS=$'\t' read -r original file digest; do
  download "$source/$original" "release-files/$file"
  printf '%s  %s\n' "$digest" "$file"
done < beta-files.tsv > SHA256SUMS
(cd release-files && sha256sum --check --strict ../SHA256SUMS)
node --input-type=module - <<'JS'
import { readFileSync } from "node:fs";
const { platforms } = JSON.parse(readFileSync("manifest.json", "utf8"));
for (const { url, signature } of Object.values(platforms)) {
  const file = url.split("/").at(-1);
  if (readFileSync(`release-files/${file}.sig`, "utf8").trim() !== signature) {
    throw new Error(`The nightly manifest signature does not match ${file}.sig.`);
  }
}
JS

while IFS=$'\t' read -r _ file digest; do
  case "$file" in
    *.dmg) type=application/x-apple-diskimage ;;
    *.tar.gz) type=application/gzip ;;
    *.exe) type=application/vnd.microsoft.portable-executable ;;
    *.sig) type=text/plain ;;
    *) type=application/octet-stream ;;
  esac
  publish_immutable "release-files/$file" "$destination/$file" "$type" "$digest"
  curl -fsSI --retry 3 "${BASE_URL%/}/$destination/$file" >/dev/null
done < beta-files.tsv

for file in SHA256SUMS manifest.json; do
  type=text/plain
  [[ "$file" != manifest.json ]] || type=application/json
  publish_immutable "$file" "$destination/$file" "$type" "$(sha256sum "$file" | cut -d ' ' -f 1)"
done

s3 put-object --key v2/desktop/beta.json --body manifest.json \
  --content-type application/json --cache-control no-cache >/dev/null
# Keep Markdown backticks literal in the workflow summary.
# shellcheck disable=SC2016
printf 'Promoted Personal `%s` to `%s`.\n' "$NIGHTLY" "$version" >> "$GITHUB_STEP_SUMMARY"

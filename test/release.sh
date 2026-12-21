#!/usr/bin/env bash
# Copyright 2026-present cueaz
# SPDX-License-Identifier: MIT
# Exercise the actual promotion steps with local archives and offline responses.
set -euo pipefail

if [[ ${1:-} == --fixture ]]; then
  export GITHUB_RUN_ID=123 GITHUB_RUN_ATTEMPT=2
  export RELEASE_SHA=abc RELEASE_ID=42 GH_TOKEN=fixture GITHUB_REPOSITORY=owner/repo
  scenario=$2
  if [[ $OSTYPE == darwin* ]]; then
    sha256sum() { shasum -a 256 "$@"; }
  fi
  sha256sum unplugin-keywords.tgz unplugin-keywords-bazel.tar.gz > SHA256SUMS
  DIGEST=$(sha256sum SHA256SUMS | cut -d ' ' -f1)
  case $scenario in
    tag) RELEASE_TAG=v999999.0.0 ;;
    revision) RELEASE_SHA=def ;;
    bazel) echo changed >> unplugin-keywords-bazel.tar.gz ;;
    archive) echo changed >> unplugin-keywords.tgz ;;
  esac

  gh() {
    if [[ $* == *git/ref* ]]; then
      echo '{"object":{"type":"commit","sha":"abc"}}'
    elif [[ $scenario == forbidden ]]; then
      return 1
    elif [[ $* == *PATCH* ]]; then
      echo complete >> events
      echo '{"draft":false}'
    else
      local assets='[]'
      if [[ $scenario == asset-conflict ]]; then
        assets='[{"name":"unplugin-keywords-bazel.tar.gz","digest":"sha256:wrong"}]'
      elif [[ $scenario == retry || $scenario == partial ]]; then
        assets=$(for item in unplugin-keywords-bazel.tar.gz unplugin-keywords-bazel.tar.gz.sha256; do
          if [[ $scenario == partial && $item == *.sha256 ]]; then continue; fi
          if [[ -f $item ]]; then
            jq -nc --arg name "$item" --arg digest "sha256:$(sha256sum "$item" | cut -d ' ' -f1)" '{name:$name,digest:$digest}'
          fi
        done | jq -s .)
      fi
      jq -n --arg tag "$RELEASE_TAG" --argjson assets "$assets" '{tag_name:$tag,target_commitish:"abc",draft:true,assets:$assets}'
    fi
  }
  curl() {
    if [[ $* == *uploads.github.com* ]]; then
      local file=${!#}
      file=${file##*=}
      if [[ $scenario == upload-error ]]; then return 22; fi
      echo upload >> events
      if [[ $scenario == wrong-upload ]]; then
        echo '{"digest":"sha256:wrong"}'
        return
      fi
      jq -n --arg digest "sha256:$(sha256sum "$file" | cut -d ' ' -f1)" '{digest:$digest}'
    elif [[ ${!#} == "https://registry.npmjs.org/unplugin-keywords/-/unplugin-keywords-${RELEASE_TAG#v}.tgz" ]]; then
      if [[ $scenario == wrong-download ]]; then
        echo wrong > published.tgz
      else
        cp unplugin-keywords.tgz published.tgz
      fi
    elif [[ $scenario == unavailable ]]; then
      echo 503
    elif [[ $* == *http_code* && ${!#} != *'?check=123-2' ]]; then
      return 1
    elif [[ $scenario == pending && $* != *http_code* ]]; then
      return 22
    elif [[ ( $scenario == new || $scenario == pending ) && $* == *http_code* ]]; then
      echo 404
    else
      if [[ $scenario == new ]]; then
        [[ ${!#} == *'?published=123-2' && $* == *--retry-all-errors* ]] || return 1
      fi
      local actual
      actual="sha512-$(node -p "require('node:crypto').hash('sha512',require('node:fs').readFileSync('unplugin-keywords.tgz'),'base64')")"
      if [[ $scenario == npm-conflict ]]; then actual=wrong; fi
      jq -n --arg actual "$actual" '{dist:{integrity:$actual}}' > metadata.json
      echo 200
    fi
  }
  pnpm() {
    [[ "$*" == 'publish unplugin-keywords.tgz --no-git-checks' ]]
    echo publish >> events
  }
  # shellcheck disable=SC1091
  source ../steps
  exit 0
fi

script="$PWD/test/release.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export RELEASE_TAG="v$(node -p "require('./package.json').version")"
# Recovery must verify the draft, tag and main ancestry before running any build.
awk '/^      - id: resume/ { resume=1 }
     resume && /^        run: [|]$/ { active=1; next }
     active && /^  verify:/ { exit }
     active && /^          / { print substr($0,11) }' .github/workflows/release.yaml > "$root/resume"
for scenario in valid published wrong-tag unrelated; do
  status=0
  (
    cd "$root"
    export GITHUB_REPOSITORY=owner/repo RELEASE_ID=42 GITHUB_SHA=main GITHUB_OUTPUT="$root/$scenario.outputs"
    sha=$(printf '%040d' 1)
    gh() {
      local draft=true ref=$sha
      case $2 in
        */releases/42)
          if [[ $scenario == published ]]; then draft=false; fi
          jq -n --arg sha "$sha" --argjson draft "$draft" '{draft:$draft,prerelease:false,tag_name:"v3.0.0",target_commitish:$sha}' ;;
        */git/ref/tags/v3.0.0)
          if [[ $scenario == wrong-tag ]]; then ref=other; fi
          jq -n --arg ref "$ref" '{object:{type:"commit",sha:$ref}}' ;;
        */compare/"$sha"...main)
          if [[ $scenario == unrelated ]]; then ref=other; fi
          jq -n --arg ref "$ref" '{merge_base_commit:{sha:$ref}}' ;;
        *) return 1 ;;
      esac
    }
    export -f gh
    export scenario sha
    bash -euo pipefail resume
  ) > "$root/$scenario.log" 2>&1 || status=$?
  if [[ $scenario == valid ]]; then
    [[ $status == 0 ]]
    grep -qx 'tag_name=v3.0.0' "$root/$scenario.outputs"
  else
    [[ $status != 0 && ! -s "$root/$scenario.outputs" ]]
  fi
done

# Require the verification, npm and asset shell sections to stay covered.
awk '/^  preflight:/ { promotion=1 }
     promotion && /^        run: [|]$/ { active=1; count++; next }
     /^        [^ ]/ || /^      -/ { active=0 }
     active && /^          / { print substr($0,11) }
     END { if (count != 4) exit 1 }' .github/workflows/release.yaml > "$root/steps"

for scenario in new retry partial pending forbidden wrong-download revision wrong-upload tag bazel archive unavailable npm-conflict asset-conflict upload-error; do
  dir="$root/$scenario"
  mkdir "$dir"
  cp "$1/unplugin-keywords.tgz" "$1/unplugin-keywords-bazel.tar.gz" "$dir/"
  touch "$dir/events"
  status=0
  (cd "$dir" && bash "$script" --fixture "$scenario") > "$dir/log" 2>&1 || status=$?
  events=$(paste -sd, "$dir/events")
  echo "$scenario ($status) $events"
  case $scenario in
    new) [[ $status == 0 && $events == publish,upload,upload,complete ]] ;;
    pending) [[ $status != 0 && $events == publish ]] ;;
    partial) [[ $status == 0 && $events == upload,complete ]] ;;
    wrong-upload) [[ $status != 0 && $events == upload ]] ;;
    retry) [[ $status == 0 && $events == complete ]] ;;
    *) [[ $status != 0 && -z $events ]] ;;
  esac
done

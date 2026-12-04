#!/bin/bash
set -euo pipefail

validate() {
  local archive=$1
  local bundle='EffeTune Mixwright.component'
  local components="$HOME/Library/Audio/Plug-Ins/Components"
  local effect='^[[:space:]]*aufx[[:space:]]+Mxwr[[:space:]]+Frve[[:space:]]'
  local music_effect='^[[:space:]]*aumf[[:space:]]+Mxwr[[:space:]]+Frve[[:space:]]'
  local instrument='^[[:space:]]*aumu[[:space:]]+Mxwi[[:space:]]+Frve[[:space:]]'
  local listing destination staging installed='' discovered=0

  if [[ ! -d "$components" ]]; then
    mkdir -p "$components"
    if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${GITHUB_ACTIONS:-} == true ]]; then
      refresh_registrar
    fi
  fi

  listing="$(/usr/bin/auval -a)"
  if grep -Eq "$effect|$music_effect|$instrument" <<< "$listing"; then
    echo 'A Mixwright Audio Unit is already registered.' >&2
    exit 1
  fi

  destination="$components/$bundle"
  if [[ -e "$destination" || -L "$destination" ]]; then
    echo 'The Audio Unit validation destination already exists.' >&2
    exit 1
  fi

  staging="$(mktemp -d "$components/.mixwright-validation.XXXXXX")"
  trap 'if [[ -n "$installed" ]]; then rm -rf -- "$installed"; fi; rm -rf -- "$staging"' EXIT
  trap 'exit 1' HUP INT TERM
  ditto -x -k "$archive" "$staging"
  local packaged archs
  for packaged in 'EffeTune Mixwright.vst3' "$bundle"; do
    archs="$(/usr/bin/lipo -archs "$staging/$packaged/Contents/MacOS/EffeTune Mixwright")"
    if [[ " $archs " != *' arm64 '* || " $archs " != *' x86_64 '* ]]; then
      echo "The packaged $packaged is missing a Universal architecture ($archs)." >&2
      exit 1
    fi
    /usr/bin/codesign --verify --strict "$staging/$packaged"
  done

  mv -n "$staging/$bundle" "$destination"
  [[ ! -e "$staging/$bundle" ]]
  installed="$destination"
  touch "$components"

  for ((attempt = 1; attempt <= 60; ++attempt)); do
    if listing="$(/usr/bin/auval -a 2>&1)" &&
        grep -Eq "$effect" <<< "$listing" &&
        grep -Eq "$music_effect" <<< "$listing" &&
        grep -Eq "$instrument" <<< "$listing"; then
      discovered=1
      break
    fi
    if ((attempt < 60)); then sleep 5; fi
  done
  if ((discovered == 0)); then
    echo 'System discovery did not list all packaged Mixwright Audio Units.' >&2
    printf '%s\n' "$listing" >&2
    /bin/launchctl print "gui/$UID/com.apple.audio.AudioComponentRegistrar" >&2 || true
    exit 1
  fi

  local failed=0
  /usr/bin/auval -v aufx Mxwr Frve || failed=1
  /usr/bin/auval -v aumf Mxwr Frve || failed=1
  /usr/bin/auval -v aumu Mxwi Frve || failed=1
  exit "$failed"
}

refresh_registrar() {
  # On hosted runners the registrar can start before the Components directory exists.
  local service="gui/$UID/com.apple.audio.AudioComponentRegistrar"
  local pid owner executable expected='/System/Library/Frameworks/AudioToolbox.framework/AudioComponentRegistrar'
  pid="$(/bin/launchctl print "$service" | awk '$1 == "pid" && $2 == "=" { print $3 }')"
  [[ -z "$pid" ]] && return 0
  [[ "$pid" =~ ^[1-9][0-9]*$ ]]
  read -r owner executable <<< "$(/bin/ps -p "$pid" -o uid= -o comm=)"
  if [[ "$owner" != "$UID" || ! "$executable" -ef "$expected" ]]; then
    echo 'Unexpected Audio Component Registrar process.' >&2
    exit 1
  fi
  if [[ "$pid" == "$(/bin/launchctl print "$service" | awk '$1 == "pid" && $2 == "=" { print $3 }')" ]]; then
    kill -KILL "$pid"
  fi
}

if [[ "$(/bin/launchctl managername)" == Aqua ]]; then
  validate "$1"
fi
if [[ ${2:-} == --login-session ]]; then
  echo 'Audio Unit validation did not enter the macOS login session.' >&2
  exit 1
fi

# A LaunchAgent runs registration and auval in the same login session as the registrar.
scratch="$(mktemp -d /tmp/mixwright-au.XXXXXX)"
label="com.frieve.mixwright.validation.${scratch##*.}"
domain="gui/$UID"
job="$domain/$label"
loaded=0
cleanup() {
  if ((loaded)); then /bin/launchctl bootout "$job" >/dev/null 2>&1 || true; fi
  if [[ -f "$scratch/validation.log" ]]; then cat "$scratch/validation.log"; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

case "$1" in
  /*) archive=$1 ;;
  *) archive="$PWD/$1" ;;
esac
script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/$(basename "${BASH_SOURCE[0]}")"
node - "$label" "$scratch" "$script" "$archive" <<'JS' > "$scratch/job.json"
const [label, scratch, script, archive] = process.argv.slice(2);
const log = scratch + '/validation.log';
console.log(JSON.stringify({
  Label: label,
  ProgramArguments: ['/bin/bash', '-c',
    '/bin/bash "$1" "$2" --login-session; code=$?; printf "%s\\n" "$code" > "$3.pending"; mv "$3.pending" "$3"',
    'mixwright-au-validation', script, archive, scratch + '/result'],
  EnvironmentVariables: {
    ...(process.env.DEVELOPER_DIR ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR } : {}),
    GITHUB_ACTIONS: process.env.GITHUB_ACTIONS ?? '',
    RUNNER_ENVIRONMENT: process.env.RUNNER_ENVIRONMENT ?? '',
  },
  StandardOutPath: log,
  StandardErrorPath: log,
}));
JS
/usr/bin/plutil -convert xml1 -o "$scratch/job.plist" "$scratch/job.json"
/bin/launchctl bootstrap "$domain" "$scratch/job.plist"
loaded=1
/bin/launchctl kickstart "$job"

for ((attempt = 1; attempt <= 420; ++attempt)); do
  if [[ -f "$scratch/result" ]]; then
    read -r result < "$scratch/result"
    exit "$result"
  fi
  sleep 2
done
echo 'Audio Unit validation in the macOS login session timed out.' >&2
exit 1

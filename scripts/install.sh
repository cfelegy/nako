#!/usr/bin/env bash
# Installs or updates Nako from a published release. Running it again updates in place.
#   curl -fsSL https://nako.bot/install.sh | bash                  stable
#   curl -fsSL https://nako.bot/install.sh | bash -s -- --nightly  nightly (every merge to develop)
# --check prints the channel's newest version and changes nothing.
set -euo pipefail

# The channel comes from the flag, then NAKO_CHANNEL, then the one this machine was installed with.
config=${XDG_CONFIG_HOME:-$HOME/.config}
env_file=$config/nako/gateway.env
channel=${NAKO_CHANNEL:-}
[[ -z $channel && -f $env_file ]] && channel=$(sed -n 's/^NAKO_CHANNEL=//p' "$env_file")
channel=${channel:-stable}
check=
for arg in "$@"; do
  case $arg in
    --nightly) channel=nightly ;;
    --stable) channel=stable ;;
    --check) check=1 ;;
    *) echo "usage: install.sh [--stable|--nightly] [--check]" >&2; exit 1 ;;
  esac
done

say() { printf 'nako: %s\n' "$*"; }
die() { printf 'nako: %s\n' "$*" >&2; exit 1; }

repo=https://github.com/QuillDev/nako/releases
case $channel in
  nightly) url=$repo/download/nightly/install.sh ;;
  stable) url=$repo/latest/download/install.sh ;;
  *) die "unknown channel $channel (use stable or nightly)" ;;
esac
if [[ -n $check ]]; then
  version=$(curl --proto '=https' -fsSL --retry 3 "$url" | sed -n 's/^version=//p')
  [[ -n $version ]] || die "couldn't read the $channel release"
  echo "$version"
  exit 0
fi

for tool in curl tar; do command -v "$tool" >/dev/null || die "$tool is required. install it and try again."; done
if ! command -v bun >/dev/null; then
  if [[ ! -x $HOME/.bun/bin/bun ]]; then
    say "installing bun..."
    curl -fsSL https://bun.sh/install | bash
  fi
  PATH=$HOME/.bun/bin:$PATH
fi
bun=$(command -v bun)

root=${XDG_DATA_HOME:-$HOME/.local/share}/nako
# Installers before the update button ran this every 15 minutes from a timer; updates now wait to be asked.
if [[ $(uname -s) == Linux && -f $config/systemd/user/nako-update.timer ]]; then
  systemctl --user disable --now -q nako-update.timer 2>/dev/null || true
  rm -f "$config/systemd/user/nako-update.timer"
fi
installer=$(mktemp)
trap 'rm -f "$installer"' EXIT
curl --proto '=https' -fsSL --retry 3 "$url" -o "$installer"
version=$(sed -n 's/^version=//p' "$installer")
[[ -n $version ]] || die "couldn't read the $channel release"
dest=$root/releases/$version
if [[ -d $dest ]]; then
  say "$version ($channel) is already installed"
else
  say "installing $version ($channel)..."
  bash "$installer" >/dev/null
fi

# The CLI. An unrelated `nako` already at this path is left alone.
bin_dir=${NAKO_BIN_DIR:-$HOME/.local/bin}
shim=$bin_dir/nako
mkdir -p "$bin_dir"
if [[ ! -e $shim ]] || grep -q '# nako release shim' "$shim"; then
  printf '#!/usr/bin/env bash\n# nako release shim\nexec "%s" "%s/current/agent/bin/nako-bun.ts" "$@"\n' "$bun" "$root" >"$shim"
  chmod +x "$shim"
else
  say "left the existing $shim alone"
fi

mkdir -p "$config/nako"
{ grep -v '^NAKO_CHANNEL=' "$env_file" 2>/dev/null || true; echo "NAKO_CHANNEL=$channel"; } >"$env_file.new"
mv "$env_file.new" "$env_file"

old=
[[ -L $root/current ]] && old=$(readlink -f "$root/current")
ln -sfn "$dest" "$root/current"

# A first install runs the portal for this machine only, at http://localhost:8797.
portal_data=$HOME/.nako/nako-portal
portal_config=$portal_data/server.json
portal_new=
if [[ ! -f $portal_config ]]; then
  portal_new=1
  mkdir -p "$portal_data"
  chmod 700 "$portal_data"
  rm -f "$portal_data/setup-link"
  [[ -s $portal_data/local-token ]] || (umask 077; od -An -tx1 -N32 /dev/urandom | tr -d ' \n' >"$portal_data/local-token")
  echo "http://127.0.0.1:8798" >"$portal_data/local-url"
  (umask 077; PORTAL_DATA=$portal_data AGENT_HOME=${NAKO_BUN_HOME:-$HOME/.nako-bun} "$bun" -e 'const e = process.env; console.log(JSON.stringify({ data: e.PORTAL_DATA, home: e.AGENT_HOME, origin: "http://localhost:8797", port: 8797, contact: "mailto:owner@localhost", code: "local" }, null, 2))' >"$portal_config")
fi
# Older releases also hold a .venv and __pycache__ in portal/; they say nothing about whether the portal changed.
portal_changed() { [[ ! -d $old/portal ]] || ! diff -rq -x .venv -x __pycache__ "$old/portal" "$dest/portal" >/dev/null; }
# Ask the stable front to switch backends and move open connections where possible.
# On 200 it switched; on 500 it kept the old backend. Skip the restart in both cases.
# If handover is unavailable, fall back to a service restart.
portal_handover() {
  local status
  systemctl --user -q is-active nako-portal.service && [[ -s $portal_data/local-url && -s $portal_data/local-token ]] || return 1
  status=$(curl -sS --max-time 180 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(cat "$portal_data/local-token")" \
    --data-binary "$dest" "$(cat "$portal_data/local-url")/front/handover" 2>/dev/null) || return 1
  [[ $status == 500 ]] && say "the portal of $version didn't start; the running portal keeps serving until it restarts"
  [[ $status == 200 || $status == 500 ]]
}
refused() {
  ln -sfn "$old" "$root/current"
  die "$version refused the handoff; still on ${old##*/}"
}

# On Linux the launcher requests a worker handoff so active turns can finish on the old release.
# On macOS the installer restarts the launchd job instead.
case $(uname -s) in
  Linux)
    systemctl --user show-environment >/dev/null 2>&1 || { say "installed. run 'nako serve' to start it; rerun this script to update."; exit 0; }
    units=$config/systemd/user
    mkdir -p "$units"
    for unit in nako-bun-supervisor.service nako-bun.service nako-portal.service nako-update.service; do
      cp "$dest/scripts/systemd/$unit" "$units/$unit"
    done
    systemctl --user daemon-reload
    portal=()
    [[ -f $portal_config ]] && portal=(nako-portal.service)
    systemctl --user enable -q nako-bun-supervisor.service nako-bun.service "${portal[@]}"
    if [[ -z $old ]]; then
      systemctl --user start nako-bun-supervisor.service nako-bun.service "${portal[@]}"
    else
      if [[ $old != "$dest" ]]; then
        systemctl --user restart nako-bun.service || refused
        portal_changed && { portal_handover || systemctl --user try-restart nako-portal.service; }
      fi
      if [[ -n $portal_new ]]; then
        systemctl --user start nako-portal.service
        # The gateway selects its Portal connection mode at startup. A release change already requested a handoff.
        [[ $old == "$dest" ]] && systemctl --user restart nako-bun-supervisor.service
      fi
    fi
    ;;
  Darwin)
    agents=$HOME/Library/LaunchAgents
    domain=gui/$(id -u)
    mkdir -p "$agents" "$HOME/Library/Logs/nako"
    jobs=(bot.nako.supervisor bot.nako.update)
    [[ -f $portal_config ]] && jobs+=(bot.nako.portal)
    for job in "${jobs[@]}"; do
      plist=$agents/$job.plist
      sed -e "s|@HOME@|$HOME|g" -e "s|@BUN@|$bun|g" "$dest/scripts/launchd/$job.plist" >"$plist.new"
      if ! cmp -s "$plist.new" "$plist"; then
        mv "$plist.new" "$plist"
        launchctl bootout "$domain/$job" 2>/dev/null || true
        launchctl bootstrap "$domain" "$plist"
      else
        rm "$plist.new"
        launchctl print "$domain/$job" >/dev/null 2>&1 || launchctl bootstrap "$domain" "$plist"
      fi
    done
    if [[ -n $old && $old != "$dest" ]]; then
      launchctl kickstart -k "$domain/bot.nako.supervisor" || refused
      [[ -f $portal_config ]] && portal_changed && launchctl kickstart -k "$domain/bot.nako.portal"
    elif [[ -n $old && -n $portal_new ]]; then
      launchctl kickstart -k "$domain/bot.nako.supervisor"
    fi
    ;;
  *)
    say "installed. run 'nako serve' to start it; rerun this script to update."
    exit 0
    ;;
esac
if [[ -n $portal_new ]]; then
  for _ in {1..30}; do [[ -f $portal_data/setup-link ]] && break; sleep 1; done
  if [[ -f $portal_data/setup-link ]]; then
    say "open this link in Chrome or Edge to make your passkey and sign in (it works once, for an hour):"
    say "$(cat "$portal_data/setup-link")"
  else
    say "the portal didn't start yet; once it does, its sign-in link is in $portal_data/setup-link"
  fi
fi
if [[ -z $old ]]; then
  say "installed $version and started it. update it from its version in the portal, or rerun this script."
elif [[ $old != "$dest" ]]; then
  say "updated ${old##*/} -> $version"
fi

in_use() { ps -axo command= | grep -qF -- "$1/"; }
# Keep the three newest releases for rollback, plus any release a process still runs from.
ls -1dt "$root"/releases/*/ | sed 's:/$::' | tail -n +4 | while read -r dir; do
  [[ $dir == "$(readlink -f "$root/current")" ]] && continue
  in_use "$dir" && continue
  rm -rf -- "$dir"
done

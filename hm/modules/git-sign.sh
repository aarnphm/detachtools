#!/usr/bin/env bash
set -euo pipefail

gpg=$1
default_key=$2
rex=$3
ssh=$4
jq=$5
routes=$6
shift 6

# Git supplies these arguments for commit and tag signatures. Explicit other keys stay local.
if [[ $# != 3 || $1 != --status-fd=2 || $2 != -bsau || $3 != "$default_key" ]]; then
  exec "$gpg" "$@"
fi
case "${GPG_SIGNING_HOST:-auto}" in
  local) exec "$gpg" "$@" ;;
  auto) ;;
  *) echo 'gpg-sign: GPG_SIGNING_HOST must be auto or local' >&2; exit 1 ;;
esac
if [[ "$routes" == '{}' || -z "${REX_BLOCK:-}" ]]; then
  exec "$gpg" "$@"
fi

rex_options=(--autostart=false --timeout 2s)
if [[ -n "${REX_SERVER:-}" ]]; then
  rex_options+=(--server "$REX_SERVER")
fi
if ! blocks=$("$rex" "${rex_options[@]}" block ls --json) ||
  ! owner=$("$jq" -er --arg block "$REX_BLOCK" '.blocks[] | select(.block_id == $block) | .owner // empty' <<< "$blocks") ||
  ! clients=$("$rex" "${rex_options[@]}" client ls --json) ||
  ! label=$("$jq" -er --arg owner "$owner" '.clients[] | select(.client_id == $owner and .connection_state == "connected" and .info.kind == "app") | .info.label // empty' <<< "$clients"); then
  echo 'gpg-sign: cannot identify the Rex pane owner; use GPG_SIGNING_HOST=local to sign locally' >&2
  exit 1
fi
route=$("$jq" -c --arg label "$label" '.[$label] // null' <<< "$routes")
if [[ "$route" == null ]]; then
  exec "$gpg" "$@"
fi
host=$("$jq" -er '.host' <<< "$route")
key=$("$jq" -er '.signingKey' <<< "$route")
program=$("$jq" -er '.gpgProgram' <<< "$route")

# SSH joins remote arguments into a shell command, so quote every word for that shell.
remote_command=''
for argument in env PINENTRY_USER_DATA=rex-touchid "$program" --pinentry-mode ask --status-fd=2 -bsau "$key"; do
  remote_command+="'${argument//\'/\'\\\'\'}' "
done
printf 'gpg-sign: signing with %s on %s (Rex client %s)\n' "$key" "$host" "$label" >&2
exec "$ssh" -T -x -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=8 \
  -o ForwardAgent=no -o ClearAllForwardings=yes -- "$host" "$remote_command"

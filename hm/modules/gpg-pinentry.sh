#!/usr/bin/env bash
set -euo pipefail

gui=$1
curses=$2
shift 2

if [[ "${PINENTRY_USER_DATA:-}" != rex-touchid &&
  ( -n "${SSH_CONNECTION:-}" || -n "${SSH_CLIENT:-}" || -n "${SSH_TTY:-}" ) ]]; then
  exec "$curses" "$@"
fi
exec "$gui" "$@"

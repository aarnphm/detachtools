#compdef activate-box

_activate-box() {
  local -a aliases cfg
  local i=${words[(I)-F]}
  (( i )) && cfg=(-F ${words[i+1]})
  aliases=(${(f)"$(activate-box $cfg --list 2>/dev/null)"})
  _arguments -s \
    '(--status --stop)--list[print the target aliases]' \
    '(--list --stop)--status[show which sockets are up]' \
    '(--list --status)--stop[close the sockets that are up]' \
    '-F[ssh config file]:config file:_files' \
    '(-t --timeout)'{-t,--timeout}'[ConnectTimeout in seconds]:seconds:(5 8 15 30)' \
    '(- *)'{-h,--help}'[show help]' \
    '*:alias:($aliases)'
}

_activate-box "$@"

template=$1
destination=$2
switchboard=$3

if [ -e "$destination" ] || [ -L "$destination" ]; then
  echo "switchboard-config: retained existing config unchanged"
  exit 0
fi

umask 077
configDir=$(dirname "$destination")
mkdir -p "$configDir"
candidate=$(mktemp "$configDir/.switchboard-XXXXXX.toml")
trap 'rm -f "$candidate"' EXIT
cat "$template" > "$candidate"
if ! "$switchboard" --config "$candidate" tools list --ns github.personal --limit 1 --json >/dev/null 2>&1; then
  echo "switchboard-config: native validation rejected the candidate; no configuration was installed" >&2
  exit 1
fi

# GNU ln publishes atomically, and -T prevents a concurrent directory becoming a target.
if ln -T "$candidate" "$destination" 2>/dev/null; then
  echo "switchboard-config: installed validated GitHub read-only config"
elif [ -e "$destination" ] || [ -L "$destination" ]; then
  echo "switchboard-config: retained concurrently created config unchanged"
else
  echo "switchboard-config: configuration installation failed" >&2
  exit 1
fi

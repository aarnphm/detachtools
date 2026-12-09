#! @shell@

set -euo pipefail

flakeUri="@FLAKE_URI_BASE@"

usage() {
	echo "usage: bootstrap <target> [--flake <flake_uri>] [--impure]"
}

ERROR_COLOR="\033[0;31m" # Red
LOG_COLOR="\033[0;32m"   # Green
WARN_COLOR="\033[0;34m"  # Blue
DEBUG_COLOR="\033[0;35m" # Purple
RESET_COLOR="\033[0m"

log() {
	local level=$1
	local caller=$2
	local message=$3

	# Convert caller to uppercase
	caller=$(echo "$caller" | tr '[:lower:]' '[:upper:]')

	# Set color based on log level
	local color=""
	case $level in
	"ERROR")
		color=$ERROR_COLOR
		;;
	"INFO")
		color=$LOG_COLOR
		;;
	"WARN" | "WARNING")
		color=$WARN_COLOR
		;;
	"DEBUG")
		color=$DEBUG_COLOR
		;;
	*)
		color=$RESET_COLOR
		;;
	esac

	# Print formatted log message
	echo -e "${color}[${caller}]${RESET_COLOR} ${message}"
}

log_info() {
	local message=$1
	log "INFO" "DETACH" "$message"
}

log_warn() {
	local message=$1
	log "WARN" "DETACH" "$message"
}

log_error() {
	local message=$1
	log "ERROR" "DETACH" "$message"
}

log_debug() {
	local message=$1
	log "DEBUG" "DETACH" "$message"
}

extraBuildFlags=(-v --show-trace)
extraLockFlags=(-L)

positionalArgs=()
while [[ $# -gt 0 ]]; do
	case $1 in
	--flake)
		if [[ -n "${2:-}" && "$2" != --* ]]; then
			flakeUri="$2"
			shift
			shift
		else
			log_error "--flake requires a non-empty argument."
			usage
			exit 1
		fi
		;;
	-h | --help)
		usage
		exit 0
		;;
	--impure)
		extraBuildFlags+=("--impure")
		log_info "using --impure mode (for ghostty if on darwin)"
		shift
		;;
	-*)
		log_error "Unknown option: $1"
		usage
		exit 1
		;;
	*)
		positionalArgs+=("$1")
		shift
		;;
	esac
done
set -- "${positionalArgs[@]}"

if [ "$#" -ne 1 ]; then
	usage
	exit 1
fi

targetName="$1"
if [[ "$flakeUri" == *'#'* ]]; then
	log_error "--flake accepts a flake URI without a target fragment."
	exit 1
fi

flake="$flakeUri"
if [[ -d "$flake" ]]; then
	flake=$(cd "$flake" && pwd -P)
fi
# Only inspect output names here; --impure for the rebuild remains opt-in.
systemType=$(BOOTSTRAP_FLAKE="$flake" BOOTSTRAP_TARGET="$targetName" nix eval --impure --raw --expr '
  let
    flake = builtins.getFlake (builtins.getEnv "BOOTSTRAP_FLAKE");
    target = builtins.getEnv "BOOTSTRAP_TARGET";
    darwin = builtins.hasAttr target (flake.darwinConfigurations or {});
    home = builtins.hasAttr target (flake.homeConfigurations or {});
  in
    if darwin && home then throw "Target exists in both darwinConfigurations and homeConfigurations"
    else if darwin then "darwin"
    else if home then "home"
    else throw "Unknown bootstrap target: ${target}"
')

log_info "setup $targetName ($systemType) at $(date +%Y-%m-%dT%H:%M:%S)"

case "$systemType" in
darwin)
	sudo -H nix run --inputs-from "$flake" nix-darwin#darwin-rebuild -- switch --flake "$flake#$targetName" "${extraBuildFlags[@]}" "${extraLockFlags[@]}" --option accept-flake-config true
	;;
home)
	nix run --inputs-from "$flake" home-manager#home-manager -- switch -b backup-from-hm --flake "$flake#$targetName" "${extraBuildFlags[@]}" "${extraLockFlags[@]}" --option accept-flake-config true
	;;
esac

if command -v gh &>/dev/null; then
	if ! gh auth status &>/dev/null; then
		log_info "setup with gh"
		gh auth login -p ssh
	fi
fi

if command -v nvim &>/dev/null; then
	NVIM_DIR="$HOME/.config/nvim"
	if [ ! -d "$NVIM_DIR" ]; then
		log_info "default nvim setup"
		gh repo clone aarnphm/editor "$NVIM_DIR"
		log_info "initialize nvim plugins"
		nix shell --inputs-from "$flake" nixpkgs#cargo nixpkgs#rustc --command nvim --headless \
			-c 'if v:errmsg != "" | cquit | endif' \
			-c PackBuild \
			-c 'if v:errmsg != "" | cquit | endif' \
			-c qa
		printf '\n' >&2
	fi

	if [ ! -f "$HOME/.vimrc" ] && [ ! -L "$HOME/.vimrc" ]; then
		log_info "link .vimrc config"
		ln -s "$NVIM_DIR/.vimrc" "$HOME/.vimrc"
	fi
fi

if command -v rustup &>/dev/null; then
	if ! rustup toolchain list | grep -q nightly; then
		log_info "install rust toolchain nightly"
		rustup toolchain install nightly
	fi
fi

log_info "finished @ $targetName ($systemType)"

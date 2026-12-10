# detachtools

Setting up environment shouldn't be this hard

## installations.

Supported platforms: Apple Silicon macOS (`aarch64-darwin`), x86-64 Linux (`x86_64-linux`), and ARM64 Linux (`aarch64-linux`).

```bash
curl --proto '=https' --tlsv1.2 -sSf -L https://install.determinate.systems/nix | sh -s -- install

nix run github:aarnphm/detachtools#bootstrap -- appl-mbp16
nix run github:aarnphm/detachtools#lambda -- --help # Run CLI to interact with Lambda Cloud
```

Stack:

- atuin to manage shell history
- gh + git + eza
- fzf + zsh + rg + neovim + fd + nix to manage setup across multiple systems.

## configuration.

`flake.nix` declares inputs. `nix/default.nix` composes the outputs and shares one package set per supported system.

Host choices live in `nix/hosts.nix`. Each host specifies its user and optional `home` module, using the same options as `hm/`. Darwin hosts can also set `computerName`, `hostName`, `dns`, and `enableSbx`; standalone home profiles can set `system`.

`nix/configurations.nix` owns Darwin and standalone Home Manager wiring. `nix/per-system.nix` owns packages, runnable apps, checks, formatting, and the development shell. Existing output names and bootstrap commands stay the same.

## bootstrap.

Pass the flake configuration name. Darwin configurations use `darwin-rebuild`; standalone home configurations use Home Manager. After the first switch, `bootstrap` is on PATH.

```bash
bootstrap appl-mbp16
bootstrap appl-nv
bootstrap ubuntu-nv
```

For the Ubuntu NVIDIA host, rebuild from the local checkout with:

```bash
nix run .#bootstrap -- ubuntu-nv --flake .
```

Linux switches save replaced files with the `.backup-from-hm` suffix.

## Git signing from Rex

The home Mac checks the current Rex pane's owner when Git signs a commit or tag with its default key. When the owner is the work laptop (`G1WLYJLVP6`), signing runs over SSH on `appl-nv` with work key `338680B12852855D571D778BAAA80A6DDDB165C0`. The work Mac's GPG agent handles Touch ID, and its private key stays there. The SSH connection ends after signing.

Other Rex clients and commands outside Rex use the home Mac's key. An explicit different signing key also stays local. Verification runs locally and needs the signer's public key in the local keyring.

SSH and signing errors stop the commit. If Rex cannot identify the pane owner, signing also stops. To use the local signer for one command, run:

```bash
GPG_SIGNING_HOST=local git commit -S -m "message"
```

Routes are configured through `git.rexSigningHosts`, indexed by Rex client label. The work Mac's pinentry selector honors the request's `PINENTRY_USER_DATA=rex-touchid` marker, including when SSH started its GPG agent. Ordinary SSH requests still use curses pinentry, and the Ubuntu forwarded agent setup is unchanged.

The route uses the pane owner at the start of signing. An existing GPG passphrase cache may allow a signature without another Touch ID prompt.

## Switchboard

The shared Home Manager package list installs [Switchboard](https://github.com/jessfraz/switchboard), so `switchboard` is available on PATH after a normal bootstrap. The `nix run .#switchboard` app remains available before activation.

The `appl-mbp16`, `appl-nv`, and `ubuntu-nv` profiles also install `switchboard-config` and seed a `github.personal` namespace during Home Manager activation. The initial config denies writes and uses each host's existing GitHub CLI login, with the account label `aarnphm`. Credentials stay on their original host. An existing Switchboard config is left alone.

Run the matching target from its checkout to install the Home Manager packages:

```bash
nix run .#bootstrap -- appl-mbp16 --flake .
nix run .#bootstrap -- appl-nv --flake .
nix run .#bootstrap -- ubuntu-nv --flake .
```

The GitHub account label does not choose or authenticate a login. If `gh api user --jq .login` fails on a host, complete `gh auth login --hostname github.com` there before making authenticated Switchboard requests. `switchboard-config` can validate and install the initial config without a provider login.

From this checkout, read CI status for its exact commit:

```bash
switchboard github.ci.status --ns github.personal --repo aarnphm/detachtools \
  --commit "$(git rev-parse HEAD)" --wait 30 --json
```

Once the config is present, `nix run .#switchboard --` can stand in for the installed `switchboard` command.

## notes.

I also include some standalone tools that can be installed, such as `lambda`.

Some packages include certain override:

- `gvim`: This will add support for remote via `--address`. More information with `gvim -h`
- to add a new derivation, uses `nix run github:nix-community/nix-init -- -u <url> -n ./overlays`
- to run update, uses `nix run github:Mic92/nix-update`

On MacOS, to add support to Ghostty, we have to build in impure mode for now

### appearance.

Ghostty, kitty, and Zed follow system appearance. On Linux, the standardized preference is the XDG desktop portal's `org.freedesktop.appearance` / `color-scheme` setting. The fzf and delta wrappers detect macOS appearance or the Linux terminal's background; bat selects its light or dark theme automatically.

`XDG_SYSTEM_THEME` is a custom Home Manager override, and is unset by default. Set `home.sessionVariables.XDG_SYSTEM_THEME` to `"light"` or `"dark"` to pin Ghostty, kitty, Helix, and Alacritty when rebuilding. Missing, empty, and unrecognized values use automatic behavior. An inherited shell variable does not affect pure Nix evaluation.

The pinned Helix (25.07.1) and Alacritty do not provide native light/dark theme switching here, so they keep their application defaults without an override. Both are disabled by default.

### lambda.

If you don't use Nix or only need the `lambda` tool, you can install it directly:

```bash
curl -sSfL https://raw.githubusercontent.com/aarnphm/detachtools/main/install.sh | bash
```

This will default to check whether `nix` is available on your system, and thus recommends the default `nix` way to install this binary.
However, if you wish to bypass this check, do the following:

```bash
curl -sSfL https://raw.githubusercontent.com/aarnphm/detachtools/main/install.sh | bash -s -- --force-install
```

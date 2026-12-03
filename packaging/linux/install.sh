#!/usr/bin/env bash
# Installs TurnPanel from the Linux tarball this script ships in.
#
#   sudo ./install.sh --system    a systemd system service under a "turnpanel" user in the kvm group
#   ./install.sh --user           a systemd user service for one person, with lingering enabled
#   ./install.sh --uninstall --system|--user   removes the program and service, keeps the data
#   --system also runs TurnPanel's web server (Caddy) on ports 80 and 443 for HTTPS on your own domain, unless
#   something else already listens there or --no-web is given, and opens those ports in ufw or firewalld when
#   either is on
#   sudo ./install.sh --sysext    the system service for the system extension build (distribution.md section 1):
#   the programs stay where this script is (read-only, /usr/lib/turnpanel) and their units come with the extension,
#   so only the machine's own part is done: the account, folders, secret key, config file and container setup. No
#   web server and no self-updates: whoever runs the machine replaces the extension. Run again after every update
#   (turnpanel-setup.service does, before each start); add --no-start to leave starting the service to systemd
#
# The tarball layout (see packaging/scripts/build-linux-tarball.sh): bin/, server/, ui/, cli/, lib/,
# systemd/, SHA256SUMS. Verify the download first: sha256sum -c SHA256SUMS and the detached signature.
set -euo pipefail

mode=""
uninstall=0
web=1
sysext=0
start=1
for arg in "$@"; do
  case "$arg" in
    --system) mode=system ;;
    --sysext) mode=system; sysext=1; web=0 ;;
    --no-start) start=0 ;;
    --user) mode=user ;;
    --uninstall) uninstall=1 ;;
    --no-web) web=0 ;;
    -h|--help) sed -n '2,19p' "$0"; exit 0 ;;
    *) echo "install.sh: unknown option $arg. Use --system or --user." >&2; exit 2 ;;
  esac
done
[ -n "$mode" ] || { echo "install.sh: choose --system or --user." >&2; exit 2; }
[ "$(uname -s)" = Linux ] || { echo "install.sh: this installer is for Linux." >&2; exit 1; }
command -v systemctl >/dev/null || { echo "install.sh: systemd was not found. Run TurnPanel with Docker or start $0's server/dist/main.js yourself." >&2; exit 1; }

here="$(cd "$(dirname "$0")" && pwd)"

# Puts the tarball's program folders into $1. Each folder is copied in beside the old one and swapped in by rename,
# never copied over it: Caddy and the space VMs' turnpanel-vmm and gvproxy keep running through an upgrade, and
# Linux refuses to write over a running program ("Text file busy"), which used to leave half of the new version
# installed. A running process keeps the old file until it restarts. Files the new version dropped go with the old
# folder. node/ holds the runtime bin/node links to; addon/ is the bundled add-on (official builds only).
install_program() {
  local prefix=$1 dir
  for dir in bin server ui cli lib node addon; do
    rm -rf "${prefix:?}/.$dir.new" "${prefix:?}/.$dir.old"
    [ -d "$here/$dir" ] || continue
    cp -a "$here/$dir" "$prefix/.$dir.new"
    if [ -e "$prefix/$dir" ]; then mv "$prefix/$dir" "$prefix/.$dir.old"; fi
    mv "$prefix/.$dir.new" "$prefix/$dir"
    rm -rf "${prefix:?}/.$dir.old"
  done
}

# How to reach the new workspace: this machine, an SSH tunnel when the install ran over SSH (the tunnel arrives on
# loopback, so setup and sign-in work as on the machine itself), and the one-time setup link for anywhere else
# (identity.md section 6). $1 is the data folder, $2 the config file; the rest run the CLI as the service account.
# The SSH session this install runs in, if any. sudo clears SSH_CONNECTION, so under sudo it is read from the
# environment of a process above this one (sudo's own, or the shell that ran it), which root may read.
ssh_connection() {
  if [ -n "${SSH_CONNECTION:-}" ]; then echo "$SSH_CONNECTION"; return; fi
  local pid=$PPID found
  for _ in 1 2 3 4 5 6; do
    [ -n "$pid" ] && [ "$pid" -gt 1 ] && [ -r "/proc/$pid/environ" ] || return 0
    found="$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null | sed -n 's/^SSH_CONNECTION=//p' | head -n 1)"
    if [ -n "$found" ]; then echo "$found"; return; fi
    pid="$(ps -o ppid= -p "$pid" 2>/dev/null | tr -d ' ')"
  done
}

# Whether something other than TurnPanel's own web server already listens on port 80 or 443.
ports_taken() {
  command -v ss >/dev/null || return 1
  [ -n "$(ss -Hltn '( sport = :80 or sport = :443 )' 2>/dev/null)" ]
}

# Sets a top-level key in a TOML file when it isn't there yet, above any [table] so it stays top-level.
toml_default() {
  local file="$1" key="$2" value="$3"
  grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "$file" && return 0
  awk -v line="$key = $value" 'BEGIN { done = 0 } !done && /^[[:space:]]*\[/ { print line; done = 1 } { print } END { if (!done) print line }' \
    "$file" > "$file.new" && mv "$file.new" "$file"
}

# TurnPanel's web server (reaching.md section 2): Caddy as its own user in the turnpanel group, so it can reach
# the proxy socket and TurnPanel can reach its admin socket, both 0660 in folders of their own under /run.
setup_web() {
  id turnpanel-web >/dev/null 2>&1 || useradd --system --no-create-home --home-dir /var/lib/turnpanel-web \
    --shell /usr/sbin/nologin --gid turnpanel turnpanel-web
  [ -f /etc/turnpanel/caddy.json ] ||
    printf '{"admin":{"listen":"unix//run/turnpanel-web/admin.sock|0660"}}\n' > /etc/turnpanel/caddy.json
  # Caddy reads it as a member of the turnpanel group; set every time, which also repairs an earlier install.
  chmod 0640 /etc/turnpanel/caddy.json
  toml_default /etc/turnpanel/turnpanel.toml caddy_admin '"/run/turnpanel-web/admin.sock"'
  toml_default /etc/turnpanel/turnpanel.toml proxy_socket '"/run/turnpanel/proxy.sock"'
  toml_default /etc/turnpanel/turnpanel.toml proxy_socket_mode '"660"'
  install -m 0644 "$here/systemd/turnpanel-web.service" /etc/systemd/system/turnpanel-web.service
}

# Opens ports 80 and 443 in the machine's own firewall when one is on (many cloud images ship ufw allowing only
# SSH), so the setup link and HTTPS work. A provider's firewall outside the machine can't be seen from here.
open_web_ports() {
  if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q '^Status: active'; then
    ufw allow 80/tcp comment TurnPanel >/dev/null && ufw allow 443/tcp comment TurnPanel >/dev/null &&
      echo "Opened ports 80 and 443 in ufw for TurnPanel's web server." ||
      echo "Couldn't open ports 80 and 443 in ufw. Open them with: ufw allow 80/tcp && ufw allow 443/tcp"
  elif command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then
    firewall-cmd --quiet --permanent --add-service=http --add-service=https && firewall-cmd --quiet --reload &&
      echo "Opened ports 80 and 443 in firewalld for TurnPanel's web server." ||
      echo "Couldn't open ports 80 and 443 in firewalld. Open them with: firewall-cmd --permanent --add-service=http --add-service=https && firewall-cmd --reload"
  fi
}

# Container spaces (space-runtime.md section 9), TurnPanel Server only: rootless, so the service account needs a
# range of subordinate uids and gids, newuidmap and newgidmap and debugfs (installed from the distribution's packages
# when missing; an update runs this installer too), user namespaces
# (an AppArmor profile on Ubuntu, which restricts them), and a service unit that lets it use them: a delegated cgroup
# for the limits, and none of the hardening that forbids user namespaces. What can't be done here is said, and the
# server's Machine page says it again; VMs and everything else work without containers.
setup_containers() {
  local helper="$prefix/bin/turnpanel-sandbox" dropin=/etc/systemd/system/turnpanel.service.d/containers.conf
  local missing=""
  [ -x "$helper" ] || return 0

  local f
  for f in /etc/subuid /etc/subgid; do
    touch "$f"
    if ! grep -q '^turnpanel:' "$f"; then
      # The first free 65536 ids from 100000 on, after every range already given to someone.
      local start
      start="$(awk -F: 'BEGIN { m = 100000 } { e = $2 + $3; if (e > m) m = e } END { print int((m + 65535) / 65536) * 65536 }' "$f")"
      echo "turnpanel:$start:65536" >> "$f"
    fi
  done
  has_uidmap() { command -v newuidmap >/dev/null && command -v newgidmap >/dev/null; }
  has_debugfs() { command -v debugfs >/dev/null || [ -x /sbin/debugfs ] || [ -x /usr/sbin/debugfs ]; }
  if ! has_uidmap || ! has_debugfs; then
    # The distribution's own packages, the only ones this installer adds: newuidmap and newgidmap, and debugfs.
    echo "Installing what container spaces need from the distribution's packages."
    if command -v apt-get >/dev/null; then
      DEBIAN_FRONTEND=noninteractive apt-get install -y -qq uidmap e2fsprogs >/dev/null 2>&1 ||
        { apt-get update -qq >/dev/null 2>&1 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq uidmap e2fsprogs >/dev/null 2>&1; } || true
    elif command -v dnf >/dev/null; then dnf install -y -q shadow-utils e2fsprogs >/dev/null 2>&1 || true
    elif command -v yum >/dev/null; then yum install -y -q shadow-utils e2fsprogs >/dev/null 2>&1 || true
    elif command -v zypper >/dev/null; then zypper --non-interactive -q install shadow e2fsprogs >/dev/null 2>&1 || true
    elif command -v pacman >/dev/null; then pacman -S --noconfirm --needed shadow e2fsprogs >/dev/null 2>&1 || true
    elif command -v apk >/dev/null; then apk add -q shadow-uidmap e2fsprogs >/dev/null 2>&1 || true
    fi
  fi
  has_uidmap || missing="$missing uidmap (newuidmap and newgidmap)"
  has_debugfs || missing="$missing e2fsprogs (debugfs)"
  [ -e /dev/net/tun ] || modprobe tun 2>/dev/null || missing="$missing the tun module"
  if [ -r /proc/sys/kernel/apparmor_restrict_unprivileged_userns ] &&
    [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns)" = 1 ] && [ -d /etc/apparmor.d ]; then
    # Ubuntu 23.10 and later let only programs with a profile saying so make user namespaces.
    cat > /etc/apparmor.d/turnpanel-sandbox <<EOF
# Lets TurnPanel's container helper make user namespaces (space-runtime.md section 9). Installed by install.sh.
abi <abi/4.0>,
include <tunables/global>

profile turnpanel-sandbox $helper flags=(unconfined) {
  userns,

  include if exists <local/turnpanel-sandbox>
}
EOF
    apparmor_parser -r /etc/apparmor.d/turnpanel-sandbox 2>/dev/null ||
      echo "Note: couldn't load TurnPanel's AppArmor profile, so containers can't make user namespaces yet."
  fi
  mkdir -p "$(dirname "$dropin")"
  {
    echo "# Written by install.sh: what container spaces need (space-runtime.md section 9)."
    echo "[Service]"
    echo "# newuidmap and newgidmap gain their rights through file capabilities, which no_new_privs would void."
    echo "NoNewPrivileges=no"
    echo "# A container mounts its own /proc, which the kernel refuses while parts of the service's are covered."
    echo "ProtectKernelTunables=no"
    echo "# A restore (a backup's, or a move's) puts back setgid folders such as Computer's /srv/turnpanel and the"
    echo "# setuid programs in a container's own system, which RestrictSUIDSGID refuses with EPERM."
    echo "RestrictSUIDSGID=no"
    # DelegateSubgroup= came in systemd 254; without it a restarted server would land in a cgroup it can't share.
    if [ "$(systemctl --version | awk 'NR == 1 { print $2 }')" -ge 254 ] 2>/dev/null; then
      echo "# Each container gets its own cgroup with the space's vCPU and memory limits; the server runs in server/."
      echo "ProtectControlGroups=no"
      echo "Delegate=cpu memory pids"
      echo "DelegateSubgroup=server"
    else
      echo "# systemd is older than 254, so containers run without vCPU and memory limits."
    fi
  } > "$dropin"
  if [ -n "$missing" ]; then
    echo "Note: container spaces need$missing, which couldn't be installed. Install them (on Debian and Ubuntu: apt install uidmap e2fsprogs) and run this installer again."
  fi
}

print_reach() {
  local data="$1" config="$2"; shift 2
  local link
  # The admin key appears once the server is up; the first start can take a while.
  for _ in $(seq 1 60); do [ -f "$data/node/admin.key" ] && break; sleep 1; done
  link="$("$@" env TURNPANEL_DATA_DIR="$data" TURNPANEL_CONFIG="$config" "$prefix/bin/turnpanel" setup-link 2>/dev/null || true)"
  echo
  echo "TurnPanel is running."
  echo "  On this machine, open http://localhost:7337"
  local ssh; ssh="$(ssh_connection)"
  if [ -n "$ssh" ]; then
    # SSH_CONNECTION is "client port server port": the server address is the one this session came in on.
    local addr; addr="$(echo "$ssh" | awk '{print $3}')"
    case "$addr" in *:*) addr="[$addr]" ;; esac
    echo "  From your own computer, run: ssh -L 7337:localhost:7337 ${SUDO_USER:-$USER}@$addr"
    echo "    then open http://localhost:7337 there (use the address you SSH to if it differs)."
  fi
  case "$link" in
    http*)
      echo "  From another machine, open this one-time setup link (valid 24 hours): $link"
      echo "    If it doesn't open, allow port 80 in your provider's firewall too."
      echo "  Or create your account right here, and get a link to sign in from anywhere: $SETUP_CMD"
      ;;
    *This\ workspace\ already\ has\ an\ owner*) echo "  This workspace is already set up; sign in as usual." ;;
    *) echo "  From another machine, get a one-time setup link with: $SETUP_HINT" ;;
  esac
}

if [ "$mode" = system ]; then
  [ "$(id -u)" = 0 ] || { echo "install.sh: --system needs root. Run it with sudo." >&2; exit 1; }
  prefix=/opt/turnpanel
  unit=/etc/systemd/system/turnpanel.service
  # The extension's programs are where this script is, and its units are in /usr/lib/systemd/system.
  [ "$sysext" = 0 ] || prefix="$here"
  if [ "$uninstall" = 1 ] && [ "$sysext" = 1 ]; then
    echo "install.sh: a system extension is removed by removing its image (and systemd-sysext refresh). Data is kept either way." >&2
    exit 2
  fi
  if [ "$uninstall" = 1 ]; then
    systemctl disable --now turnpanel.service turnpanel-web.service turnpanel-update.path 2>/dev/null || true
    rm -f "$unit" /etc/systemd/system/turnpanel-web.service /etc/systemd/system/turnpanel-update.path \
      /etc/systemd/system/turnpanel-update.service /etc/systemd/system/turnpanel-recover.service /usr/local/bin/turnpanel \
      /etc/systemd/system/turnpanel.service.d/containers.conf /etc/apparmor.d/turnpanel-sandbox
    rm -rf "$prefix"
    systemctl daemon-reload
    echo "Removed the program and service. Data in /var/lib/turnpanel, /etc/turnpanel and /srv/turnpanel is kept."
    exit 0
  fi

  getent group kvm >/dev/null || groupadd --system kvm
  getent group turnpanel >/dev/null || groupadd --system turnpanel
  id turnpanel >/dev/null 2>&1 || useradd --system --home-dir /var/lib/turnpanel --shell /usr/sbin/nologin \
    --gid turnpanel turnpanel
  usermod -aG kvm turnpanel

  # A folder of TurnPanel's own outside its data folder (space-runtime.md section 5): agents in Computer create
  # project folders here, and they share with a space without the warning a folder inside the data folder needs.
  # Group-owned with setgid, so people added to the turnpanel group can work in it too. Made once, left as it is.
  if [ ! -e /srv/turnpanel ]; then
    install -d -m 2770 -o turnpanel -g turnpanel /srv/turnpanel
    echo "Created /srv/turnpanel for project folders TurnPanel's agents make and spaces share."
  fi

  mkdir -p /etc/turnpanel
  if [ "$sysext" = 0 ]; then
    mkdir -p "$prefix"
    install_program "$prefix"
    ln -sf "$prefix/bin/turnpanel" /usr/local/bin/turnpanel
  fi

  # The secret key encrypts secrets and backups. Keep an offline copy: without it they cannot be read.
  if [ ! -f /etc/turnpanel/secret.key ]; then
    # Owner-only for the key alone: a umask left at 077 made caddy.json unreadable to Caddy.
    (umask 077 && head -c 32 /dev/urandom | base64 > /etc/turnpanel/secret.key)
    echo "Created /etc/turnpanel/secret.key. Back it up somewhere safe; losing it loses stored secrets."
  fi
  chmod 0600 /etc/turnpanel/secret.key
  if [ ! -f /etc/turnpanel/turnpanel.toml ]; then
    printf '# TurnPanel settings. See docs/self-hosting.md.\n' > /etc/turnpanel/turnpanel.toml
  fi
  web_unit=/etc/systemd/system/turnpanel-web.service
  if [ "$web" = 1 ] && [ -x "$prefix/bin/caddy" ]; then
    if [ -f "$web_unit" ] || ! ports_taken; then
      setup_web
    else
      web=0
      echo "Ports 80 or 443 are already in use, so TurnPanel's web server (Caddy) wasn't set up. For HTTPS on your own domain, point that web server at /run/turnpanel/proxy.sock (docs/self-hosting.md)."
    fi
  else
    web=0
  fi
  # Settings may name other files and addresses: readable by the service and its web server only.
  chmod 0640 /etc/turnpanel/turnpanel.toml
  chown -R turnpanel:turnpanel /etc/turnpanel 2>/dev/null || true

  [ "$sysext" = 1 ] || install -m 0644 "$here/systemd/turnpanel.service" "$unit"
  setup_containers
  if [ "$sysext" = 0 ]; then
    # Settings > Updates asks for an update by leaving a file; this root helper installs it (distribution.md section 4.2).
    install -m 0644 "$here/systemd/turnpanel-update.service" /etc/systemd/system/turnpanel-update.service
    install -m 0644 "$here/systemd/turnpanel-update.path" /etc/systemd/system/turnpanel-update.path
    # Started when turnpanel.service keeps failing to start, to clear the same and start it again as root.
    install -m 0644 "$here/systemd/turnpanel-recover.service" /etc/systemd/system/turnpanel-recover.service
  fi
  # Also from turnpanel-setup.service: reloading doesn't wait for jobs, and the start queued behind it then runs
  # with the drop-in setup_containers wrote.
  systemctl daemon-reload
  [ "$sysext" = 1 ] || systemctl enable --now turnpanel-update.path
  # The web server first, so TurnPanel can hand it the port 80 site as it starts and the setup link works at once.
  if [ "$web" = 1 ]; then
    systemctl enable turnpanel-web.service
    # TurnPanel works without its web server, so a Caddy that won't start is reported, not the end of the install.
    if systemctl restart turnpanel-web.service; then
      open_web_ports
    else
      echo "TurnPanel's web server (Caddy) didn't start, so port 80 and HTTPS on your own domain won't work yet. TurnPanel itself is running on port 7337."
      echo "See why with: journalctl -u turnpanel-web -n 30 --no-pager"
    fi
  fi
  if [ "$start" = 0 ]; then
    echo "Set up for the system extension; systemd starts TurnPanel."
    exit 0
  fi
  systemctl enable turnpanel.service
  # Not `systemctl restart`: turnpanel-restart first clears what a container space left that would keep systemd from
  # starting the new version (space-runtime.md section 9). Space VMs and containers keep running.
  "$prefix/bin/turnpanel-restart"
  SETUP_HINT="sudo -u turnpanel TURNPANEL_DATA_DIR=/var/lib/turnpanel TURNPANEL_CONFIG=/etc/turnpanel/turnpanel.toml turnpanel setup-link"
  SETUP_CMD="sudo -u turnpanel TURNPANEL_DATA_DIR=/var/lib/turnpanel TURNPANEL_CONFIG=/etc/turnpanel/turnpanel.toml turnpanel setup"
  print_reach /var/lib/turnpanel /etc/turnpanel/turnpanel.toml runuser -u turnpanel --
  echo "Logs: journalctl -u turnpanel"
  echo "Project folders: /srv/turnpanel (agents in Computer can create folders there to share with a space)."
  [ -e /dev/kvm ] || echo "Note: /dev/kvm is missing, so only Super Space works (no regular spaces)."
else
  [ "$(id -u)" != 0 ] || { echo "install.sh: run --user as your own account, not root." >&2; exit 1; }
  prefix="$HOME/.local/share/turnpanel"
  unitdir="$HOME/.config/systemd/user"
  if [ "$uninstall" = 1 ]; then
    systemctl --user disable --now turnpanel.service 2>/dev/null || true
    rm -f "$unitdir/turnpanel.service" "$HOME/.local/bin/turnpanel"
    rm -rf "$prefix"
    systemctl --user daemon-reload
    echo "Removed the program and service. Data in ~/.local/share/turnpanel-data is kept."
    exit 0
  fi
  mkdir -p "$prefix" "$unitdir" "$HOME/.config/turnpanel" "$HOME/.local/bin"
  install_program "$prefix"
  ln -sf "$prefix/bin/turnpanel" "$HOME/.local/bin/turnpanel"
  if [ ! -f "$HOME/.config/turnpanel/turnpanel.toml" ]; then
    printf '# TurnPanel settings. See docs/self-hosting.md.\n' > "$HOME/.config/turnpanel/turnpanel.toml"
  fi
  if [ ! -f "$HOME/.config/turnpanel/secret.key" ]; then
    (umask 077 && head -c 32 /dev/urandom | base64 > "$HOME/.config/turnpanel/secret.key")
    echo "Created ~/.config/turnpanel/secret.key. Back it up; losing it loses stored secrets."
  fi
  install -m 0644 "$here/systemd/turnpanel-user.service" "$unitdir/turnpanel.service"
  systemctl --user daemon-reload
  systemctl --user enable turnpanel.service
  systemctl --user restart turnpanel.service
  # Lingering keeps the service (and your spaces) running when you are logged out.
  loginctl enable-linger "$USER" || echo "Could not enable lingering. Run: sudo loginctl enable-linger $USER"
  if [ ! -r /dev/kvm ] || [ ! -w /dev/kvm ]; then
    echo "Note: your account can't use /dev/kvm. Add yourself to the kvm group (sudo usermod -aG kvm $USER) and log in again for regular spaces."
  fi
  SETUP_HINT="TURNPANEL_DATA_DIR=~/.local/share/turnpanel-data turnpanel setup-link"
  SETUP_CMD="TURNPANEL_DATA_DIR=~/.local/share/turnpanel-data turnpanel setup"
  print_reach "$HOME/.local/share/turnpanel-data" "$HOME/.config/turnpanel/turnpanel.toml"
  echo "Logs: journalctl --user -u turnpanel"
fi

# Architecture

The parts of TurnPanel v2, where each one runs, and how data is laid out on a node.

## 1. Parts

```
                  browsers, PWA, Tauri shell, MCP clients, CLI
                                   │  HTTPS + WebSocket (one API)
                                   ▼
┌──────────────────────────── node (host) ─────────────────────────────┐
│  server (Node)                                                        │
│   ├─ API (Hono) ── broker ── tool registry                            │
│   ├─ sign-in (Better Auth), keys, secrets                             │
│   ├─ jobs: harness adapters, event store, approvals                   │
│   ├─ model manager: llama-server (router mode), MLX on Apple silicon  │
│   ├─ space runtime: libkrun VMs, gvproxy networks, egress proxy       │
│   ├─ cluster: directory (Raft), node links (WebSocket + mutual TLS)   │
│   └─ add-on manager: the TurnPanel add-on, over a local socket        │
│                                                                       │
│   Super Space, local spaces: harness processes run directly on host   │
│                                                                       │
│   ┌──── space VM (libkrun) ────┐   ┌──── space VM ────┐   …           │
│   │ guest agent (vsock)        │   │                  │               │
│   │ harness processes per user │   │                  │               │
│   │ Chromium (agent browser)   │   │                  │               │
│   │ /space (virtio-fs)  /work  │   │                  │               │
│   └────────────────────────────┘   └──────────────────┘               │
└───────────────────────────────────────────────────────────────────────┘
          │ WebSocket links (mutual TLS, node keys)
          ▼
     other nodes in the cluster
```

- **The server is the only thing that holds authority.** Every request, from any caller, is checked by the broker. VMs, harnesses, apps and programs hold only short-lived tokens the server issued.
- **Harnesses run inside the space's VM**, each as the Linux user of the person whose job it is. In the Super Space and local spaces they run directly on the host as the service account.
- **Core makes no call to TurnPanel's own services.** Those are the closed-source TurnPanel add-on's, which core starts and talks to over a local socket (addon.md); without it, those features say so and everything else works.
- **The UI is a client of the API** and nothing else. It runs the same in a browser, the PWA and the Tauri shell.

## 2. Processes on a node

| Process | Runs as | Started by |
|---|---|---|
| `turnpanel-server` (Node, signed, with the hypervisor entitlement on macOS) | The service account | the Tauri shell as its parent (macOS, Windows), systemd (Linux), `tini` (Docker) |
| `llama-server` (one per engine, router mode) | The service account | The model manager |
| One VMM process per running space (libkrun, embedded through a small native helper) | The service account | The space runtime |
| One `gvproxy` per running space | The service account | The space runtime |
| The TurnPanel add-on (`turnpanel-addon serve`, one per node, official builds only; addon.md): the account connection, hosted models, TurnPanel's web search, the tunnel (front door only, Pro) and the default marketplace | The service account | The add-on manager |
| Harness processes for the Super Space and local spaces | The service account | Jobs |

The server process never loads libkrun itself: each VM runs in its own helper process (`turnpanel-vmm`), so a crash in one VM can't take down the server or another space.

## 3. Host data layout

`<data>` is `~/.turnpanel` on desktops, `/var/lib/turnpanel` for the Linux service, and `/data` in Docker.

```
<data>/
  node/
    node.key                 Ed25519 node key (0600)
    node.json                this node's id and name (never replicated)
    node.crt                 TLS certificate derived from the key
    logs/                    rotated server, VMM and engine logs
  cluster.db                 the cluster directory (replicated, data-schemas.md §2)
  spaces/
    <spaceId>/
      space.db               the space's database (data-schemas.md §3)
      folder/                shared into the VM as /space (base-image.md §3); a local space's /space on the host
      work/, home/, opt/     a local space only: its /work, its people's homes and its harness installs, on the host
      disks/data.img         the space's data disk (/home, /work, /opt, installed tools)
      run/                   the VM's config, run state (PIDs, boot token, mode 0600) and internal listener port (space-runtime.md §2)
      snapshots/             reserved for later (snapshots are deferred)
  run/<hash>/                short-named Unix sockets of running VMs (a socket path must fit in about 100 bytes)
  super/
    <nodeId>/                the Super Space's folder and database on this node
  images/
    <version>.img            downloaded base images, verified (base-image.md); <version> is like base-2026.11.1
  models/                    model files and the model manager's index
  node/addon/                the TurnPanel add-on: turnpanel-addon-<version>, verified (addon.md §2),
                             its socket (addon.sock, 0600) and state/ (caches only)
  backups/                   encrypted local backups, if configured
  audit/<nodeId>/            the append-only audit log and its seals (audit.md)
```

The secret key that encrypts secrets and backups is **not** in `<data>`: it comes from the OS keychain (desktop), `$CREDENTIALS_DIRECTORY` (systemd), or `TURNPANEL_SECRET_KEY_FILE` (Docker).

## 4. Trust boundaries

| Boundary | Enforced by |
|---|---|
| Outside network → node | Sign-in (Better Auth), API keys, the proxy listener for remote traffic |
| Person → space | Space membership and role, checked by the broker on every call |
| Caller → tool | The registry's access class and the caller's token, checked by the broker |
| Space → space | Separate VMs; nothing shared between them except through the server's API |
| Space → host | The VM boundary; only `/space`, granted host folders, vsock to the guest agent, and the space's network |
| Member → member inside a space | Separate Linux users in the VM for harness logins and personal secrets; otherwise members of a space share it |
| Node → node | Mutual TLS with keys pinned in the cluster directory |

The Super Space and local spaces have no VM boundary: their jobs can read and change anything the service account can, including other spaces' data. They are for organization admins only (identity.md §2) and marked everywhere (screens.md §6). TurnPanel's own file tools keep its data folder closed to them (except the space's own folders), but a harness process on the host is not limited by that.

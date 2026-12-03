//! Port forwards (docs/specs/vm-networking.md section 5a): a port in a space, reached on this computer.
//!
//! The shell only listens: it binds a port on 127.0.0.1 (the local network only when the person shares it), accepts
//! connections and hands their bytes to the page that opened the forward, as `turnpanel:forward` events. The page
//! carries each connection to the space over the organization's tunnel (a WebSocket the page is already signed in
//! to make) and sends the answers back with `forward_write`. So the forward needs nothing installed and works with
//! a local or a remote organization alike. The standard library, `socket2` for one listener on IPv4 and IPv6 and
//! `if-addrs` for this computer's addresses, so it runs the same on macOS, Windows and Linux.

use std::collections::{HashMap, HashSet};
use std::io::{ErrorKind, Read, Write};
use std::net::{
    IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream, UdpSocket,
};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

/// How many ports past the one asked for are tried before the system picks any free one.
const NEXT_TRIES: u16 = 20;
/// No page may hold more listeners than this.
const MAX_FORWARDS: usize = 64;
const READ_CHUNK: usize = 64 * 1024;

/// What happens on a forward's connections, for the page that owns it.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// A program on this computer connected; the page opens a tunnel for `conn`.
    Accept {
        id: String,
        conn: u64,
    },
    Data {
        conn: u64,
        data: Vec<u8>,
    },
    /// The program closed its side, or the connection failed.
    End {
        conn: u64,
    },
}

/// Delivers an event to the page (window label) that owns the forward.
pub type Sink = Arc<dyn Fn(&str, Event) + Send + Sync>;

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub port: u16,
    pub host: String,
    /// The window whose page carries its traffic.
    pub owner: String,
    /// It was already open (another window, or this page before a reload).
    pub existing: bool,
    /// The calling window carries its traffic: it opened it, or opened it before a reload.
    pub mine: bool,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub id: String,
    pub port: u16,
    pub host: String,
    pub owner: String,
    pub connections: usize,
}

/// Where a forward listens (vm-networking.md section 5a, "Sharing on the local network").
#[derive(Debug, Clone, PartialEq)]
pub enum Bind {
    /// 127.0.0.1: this computer only. The default.
    Loopback,
    /// Every interface, IPv6 and IPv4 at once where the computer has IPv6 (`::`), else IPv4 (`0.0.0.0`).
    Lan,
    /// One address of this computer, so only the network behind that interface reaches it.
    Address(IpAddr),
}

impl Bind {
    /// What the page asks for: `allow_lan` and, optionally, one address of this computer.
    pub fn from_args(allow_lan: bool, bind_address: Option<&str>) -> Result<Bind, String> {
        if !allow_lan {
            return Ok(Bind::Loopback);
        }
        match bind_address.map(str::trim).filter(|a| !a.is_empty()) {
            None => Ok(Bind::Lan),
            Some(raw) => {
                let ip: IpAddr = raw
                    .trim_start_matches('[')
                    .trim_end_matches(']')
                    .parse()
                    .map_err(|_| format!("{raw} isn't an IP address of this computer."))?;
                Ok(if ip.is_unspecified() {
                    Bind::Lan
                } else if ip.is_loopback() {
                    Bind::Loopback
                } else {
                    Bind::Address(ip)
                })
            }
        }
    }
}

struct Forward {
    owner: String,
    port: u16,
    host: String,
    bind: Bind,
    stop: Arc<AtomicBool>,
    /// The accept loop, which owns the listener: joined so a stopped listener is gone before the call returns.
    accepting: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct State {
    forwards: HashMap<String, Forward>,
    /// Each open connection's forward and a handle to write to it.
    conns: HashMap<u64, (String, TcpStream)>,
    /// Every forward opened since the app started: a forward the page finds on the server but not here was left
    /// over from an earlier run of the app.
    seen: HashSet<String>,
}

pub struct Forwards {
    state: Arc<Mutex<State>>,
    next: Arc<AtomicU64>,
    sink: Sink,
}

/// Listens on every interface for IPv6 and IPv4 at once: one socket on `::` that also takes IPv4 (Windows makes
/// IPv6 sockets IPv6-only by default, so it is turned off explicitly).
fn bind_dual_stack(port: u16) -> std::io::Result<TcpListener> {
    use socket2::{Domain, Protocol, SockAddr, Socket, Type};
    let socket = Socket::new(Domain::IPV6, Type::STREAM, Some(Protocol::TCP))?;
    socket.set_only_v6(false)?;
    // As the standard library does for its listeners: a port whose connections linger can be listened on again.
    #[cfg(not(windows))]
    socket.set_reuse_address(true)?;
    let addr = SocketAddr::new(IpAddr::V6(Ipv6Addr::UNSPECIFIED), port);
    socket.bind(&SockAddr::from(addr))?;
    socket.listen(128)?;
    Ok(socket.into())
}

/// Binds one port where `bind` says, and returns the listener with the address it listens on.
fn bind(port: u16, bind: &Bind) -> std::io::Result<(TcpListener, String)> {
    match bind {
        Bind::Loopback => Ok((
            TcpListener::bind((Ipv4Addr::LOCALHOST, port))?,
            Ipv4Addr::LOCALHOST.to_string(),
        )),
        Bind::Lan => match bind_dual_stack(port) {
            Ok(l) => Ok((l, Ipv6Addr::UNSPECIFIED.to_string())),
            // Taken is taken on IPv4 too; anything else means this computer has no IPv6, so IPv4 alone.
            Err(e)
                if e.kind() == ErrorKind::AddrInUse || e.kind() == ErrorKind::PermissionDenied =>
            {
                Err(e)
            }
            Err(_) => Ok((
                TcpListener::bind((Ipv4Addr::UNSPECIFIED, port))?,
                Ipv4Addr::UNSPECIFIED.to_string(),
            )),
        },
        Bind::Address(ip) => Ok((TcpListener::bind((*ip, port))?, ip.to_string())),
    }
}

/// Binds the port asked for, or the next free one after it, or any free one.
pub fn bind_next_free(wanted: u16, to: &Bind) -> std::io::Result<(TcpListener, String)> {
    let last = wanted.saturating_add(NEXT_TRIES);
    let mut p = wanted;
    while p < last && p != 0 {
        match bind(p, to) {
            Ok(l) => return Ok(l),
            // Taken, or below 1024 where this computer needs privileges: try the next one.
            Err(e)
                if e.kind() == ErrorKind::AddrInUse || e.kind() == ErrorKind::PermissionDenied =>
            {
                p += 1
            }
            Err(e) => return Err(e),
        }
    }
    bind(0, to)
}

/// One of this computer's addresses another device could use to reach a shared forward.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LanAddress {
    pub address: String,
    pub ipv6: bool,
    /// The interface's name as the system gives it (`en0`, `wlan0`, `Wi-Fi`).
    pub interface: String,
    /// A VPN or other tunnel: devices on the same Wi-Fi can't use it.
    pub vpn: bool,
    /// The address this computer's traffic leaves from now (the active interface).
    pub active: bool,
}

/// Names of tunnel and VPN interfaces on macOS, Linux and Windows.
const VPN_NAMES: [&str; 14] = [
    "utun",
    "tun",
    "tap",
    "wg",
    "ppp",
    "ipsec",
    "tailscale",
    "zt",
    "nordlynx",
    "vpn",
    "wireguard",
    "openvpn",
    "anyconnect",
    "zerotier",
];
/// Bridges for virtual machines and containers on this computer: no other device reaches them.
const VIRTUAL_NAMES: [&str; 9] = [
    "docker",
    "br-",
    "veth",
    "virbr",
    "vmnet",
    "vboxnet",
    "vethernet",
    "bridge",
    "lxc",
];

fn has_name(name: &str, list: &[&str]) -> bool {
    let name = name.to_ascii_lowercase();
    list.iter()
        .any(|n| name.starts_with(n) || (n.len() >= 3 && name.contains(n)))
}

/// The address the system sends from to reach `target`, without sending anything (a UDP socket only routes).
fn route_source(target: SocketAddr) -> Option<IpAddr> {
    let local: SocketAddr = match target {
        SocketAddr::V4(_) => (Ipv4Addr::UNSPECIFIED, 0).into(),
        SocketAddr::V6(_) => (Ipv6Addr::UNSPECIFIED, 0).into(),
    };
    let socket = UdpSocket::bind(local).ok()?;
    socket.connect(target).ok()?;
    socket.local_addr().ok().map(|a| a.ip())
}

/// A private address: what a home or office network hands out.
fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_private(),
        // Unique local addresses, fc00::/7.
        IpAddr::V6(v6) => (v6.segments()[0] & 0xfe00) == 0xfc00,
    }
}

/// Carrier-grade NAT space, which Tailscale and other overlay networks use.
fn is_shared_space(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V4(v4) if v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64)
}

fn is_link_local(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_link_local(),
        IpAddr::V6(v6) => (v6.segments()[0] & 0xffc0) == 0xfe80,
    }
}

/// Sorts what `if-addrs` reports for a person to pick from: the active interface's address first, then other
/// private addresses on real interfaces, then the rest, VPNs last, IPv4 before IPv6. Loopback, link-local and the
/// bridges of local virtual machines and containers are left out: no other device can use them.
pub fn rank_addresses(found: Vec<(String, IpAddr, bool)>, active: &[IpAddr]) -> Vec<LanAddress> {
    let mut out: Vec<LanAddress> = found
        .into_iter()
        .filter(|(name, ip, _)| {
            !ip.is_loopback()
                && !ip.is_unspecified()
                && !is_link_local(*ip)
                && !has_name(name, &VIRTUAL_NAMES)
        })
        .map(|(name, ip, p2p)| LanAddress {
            address: ip.to_string(),
            ipv6: ip.is_ipv6(),
            vpn: p2p || has_name(&name, &VPN_NAMES) || is_shared_space(ip),
            active: active.contains(&ip),
            interface: name,
        })
        .collect();
    let key = |a: &LanAddress| {
        let ip: IpAddr = a
            .address
            .parse()
            .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
        (a.vpn, !a.active, !is_private(ip), a.ipv6)
    };
    out.sort_by_key(key);
    out.dedup_by(|a, b| a.address == b.address);
    out
}

/// This computer's addresses on its networks, best first (see `rank_addresses`).
pub fn lan_addresses() -> Vec<LanAddress> {
    // Documentation addresses: never reached, only routed, so this finds the active interface without traffic.
    let active: Vec<IpAddr> = [
        SocketAddr::from((Ipv4Addr::new(192, 0, 2, 1), 9)),
        SocketAddr::from((Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1), 9)),
    ]
    .into_iter()
    .filter_map(route_source)
    .collect();
    let found = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|i| {
            !matches!(
                i.oper_status,
                if_addrs::IfOperStatus::Down
                    | if_addrs::IfOperStatus::NotPresent
                    | if_addrs::IfOperStatus::LowerLayerDown
            )
        })
        .map(|i| {
            let ip = i.ip();
            let p2p = i.is_p2p();
            (i.name, ip, p2p)
        })
        .collect();
    rank_addresses(found, &active)
}

impl Forwards {
    pub fn new(sink: Sink) -> Self {
        Forwards {
            state: Arc::new(Mutex::new(State::default())),
            next: Arc::new(AtomicU64::new(1)),
            sink,
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        // A panicked reader thread must not take every forward down with it.
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Opens a forward, or answers with the one already open under `id` (`rebind` changes where that listens).
    pub fn open(&self, id: &str, owner: &str, wanted: u16, to: Bind) -> Result<Opened, String> {
        {
            let st = self.lock();
            if let Some(f) = st.forwards.get(id) {
                return Ok(Opened {
                    port: f.port,
                    host: f.host.clone(),
                    owner: f.owner.clone(),
                    existing: true,
                    mine: f.owner == owner,
                });
            }
            if st.forwards.len() >= MAX_FORWARDS {
                return Err(format!(
                    "{MAX_FORWARDS} ports are forwarded already. Stop one first."
                ));
            }
        }
        let (listener, host) = bind_next_free(wanted, &to)
            .map_err(|e| format!("Couldn't listen on port {wanted} of this computer: {e}."))?;
        let port = listener.local_addr().map_err(|e| e.to_string())?.port();
        let (stop, accepting) = self.accept(listener, id)?;
        {
            let mut st = self.lock();
            st.seen.insert(id.to_string());
            st.forwards.insert(
                id.to_string(),
                Forward {
                    owner: owner.to_string(),
                    port,
                    host: host.clone(),
                    bind: to,
                    stop,
                    accepting: Some(accepting),
                },
            );
        }
        Ok(Opened {
            port,
            host,
            owner: owner.to_string(),
            existing: false,
            mine: true,
        })
    }

    /// Starts the accept loop for a listener; it stops when the flag is set, dropping the listener.
    fn accept(
        &self,
        listener: TcpListener,
        id: &str,
    ) -> Result<(Arc<AtomicBool>, JoinHandle<()>), String> {
        // Polled rather than blocked on, so stopping needs no connection to wake it.
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let stop = Arc::new(AtomicBool::new(false));
        let (state, next, sink, id_owned, flag) = (
            self.state.clone(),
            self.next.clone(),
            self.sink.clone(),
            id.to_string(),
            stop.clone(),
        );
        let handle =
            thread::spawn(move || accept_loop(listener, flag, id_owned, state, next, sink));
        Ok((stop, handle))
    }

    /// Listens on the same port somewhere else (sharing it on the local network or taking it back to this
    /// computer only). The open connections carry on: only the listener changes. When the port is taken where it
    /// should go (another program listens on it on that address), it goes back to where it was and says so.
    pub fn rebind(&self, id: &str, owner: &str, to: Bind) -> Result<Opened, String> {
        let (port, from, stop, accepting) = {
            let mut st = self.lock();
            let Some(f) = st.forwards.get_mut(id) else {
                return Err("That forward isn't open in this app.".into());
            };
            if f.owner != owner {
                return Err("Another window of the app runs this forward. Change it there.".into());
            }
            if f.bind == to {
                return Ok(Opened {
                    port: f.port,
                    host: f.host.clone(),
                    owner: f.owner.clone(),
                    existing: true,
                    mine: true,
                });
            }
            (f.port, f.bind.clone(), f.stop.clone(), f.accepting.take())
        };
        // The old listener must be gone before the port can be listened on elsewhere.
        stop.store(true, Ordering::SeqCst);
        if let Some(h) = accepting {
            let _ = h.join();
        }
        let (bound, problem) = match bind(port, &to) {
            Ok((listener, host)) => ((listener, host, to), None),
            Err(e) => {
                let why = if e.kind() == ErrorKind::AddrInUse {
                    format!(
                        "Port {port} is in use on {} by another program",
                        describe(&to)
                    )
                } else {
                    format!("Couldn't listen on port {port} on {}: {e}", describe(&to))
                };
                match bind(port, &from) {
                    Ok((listener, host)) => ((listener, host, from), Some(why)),
                    Err(e) => {
                        self.close(id);
                        return Err(format!(
                            "{why}, and port {port} couldn't be listened on again: {e}. The forward stopped."
                        ));
                    }
                }
            }
        };
        let (listener, host, now) = bound;
        let (stop, accepting) = self.accept(listener, id)?;
        let mut st = self.lock();
        let Some(f) = st.forwards.get_mut(id) else {
            // Stopped while it moved: the new listener goes too.
            stop.store(true, Ordering::SeqCst);
            return Err("The forward stopped.".into());
        };
        f.host = host.clone();
        f.bind = now;
        f.stop = stop;
        f.accepting = Some(accepting);
        match problem {
            Some(why) => Err(format!("{why}. It stays where it was.")),
            None => Ok(Opened {
                port,
                host,
                owner: owner.to_string(),
                existing: true,
                mine: true,
            }),
        }
    }

    /// Bytes from the space for one connection.
    pub fn write(&self, conn: u64, data: &[u8]) -> Result<(), String> {
        let stream = {
            let st = self.lock();
            st.conns.get(&conn).and_then(|(_, s)| s.try_clone().ok())
        };
        match stream {
            Some(mut s) => s
                .write_all(data)
                .map_err(|e| format!("The connection closed: {e}.")),
            None => Err("That connection has closed.".into()),
        }
    }

    /// The space's side ended: close the connection on this computer too.
    pub fn end(&self, conn: u64) {
        if let Some((_, s)) = self.lock().conns.remove(&conn) {
            let _ = s.shutdown(Shutdown::Both);
        }
    }

    /// Stops listening and closes the forward's connections. The listener is gone when this returns.
    pub fn close(&self, id: &str) -> bool {
        let mut st = self.lock();
        let Some(mut f) = st.forwards.remove(id) else {
            return false;
        };
        f.stop.store(true, Ordering::SeqCst);
        let gone: Vec<u64> = st
            .conns
            .iter()
            .filter(|(_, (fid, _))| fid == id)
            .map(|(c, _)| *c)
            .collect();
        for c in gone {
            if let Some((_, s)) = st.conns.remove(&c) {
                let _ = s.shutdown(Shutdown::Both);
            }
        }
        drop(st);
        if let Some(h) = f.accepting.take() {
            let _ = h.join();
        }
        true
    }

    /// A window closed: its page carried these forwards, so they stop (another window's page opens them again).
    pub fn close_owner(&self, owner: &str) {
        let ids: Vec<String> = self
            .lock()
            .forwards
            .iter()
            .filter(|(_, f)| f.owner == owner)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.close(&id);
        }
    }

    pub fn list(&self) -> Vec<Info> {
        let st = self.lock();
        let mut out: Vec<Info> = st
            .forwards
            .iter()
            .map(|(id, f)| Info {
                id: id.clone(),
                port: f.port,
                host: f.host.clone(),
                owner: f.owner.clone(),
                connections: st.conns.values().filter(|(fid, _)| fid == id).count(),
            })
            .collect();
        out.sort_by(|a, b| a.id.cmp(&b.id));
        out
    }

    /// Whether the forward was opened at some point since the app started.
    pub fn seen(&self, id: &str) -> bool {
        self.lock().seen.contains(id)
    }
}

fn accept_loop(
    listener: TcpListener,
    stop: Arc<AtomicBool>,
    id: String,
    state: Arc<Mutex<State>>,
    next: Arc<AtomicU64>,
    sink: Sink,
) {
    while !stop.load(Ordering::SeqCst) {
        match listener.accept() {
            Ok((stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_nodelay(true);
                let Ok(reader) = stream.try_clone() else {
                    continue;
                };
                let conn = next.fetch_add(1, Ordering::SeqCst);
                let owner = {
                    let mut st = state.lock().unwrap_or_else(|e| e.into_inner());
                    let Some(owner) = st.forwards.get(&id).map(|f| f.owner.clone()) else {
                        break;
                    };
                    st.conns.insert(conn, (id.clone(), stream));
                    owner
                };
                sink(
                    &owner,
                    Event::Accept {
                        id: id.clone(),
                        conn,
                    },
                );
                let (state, sink) = (state.clone(), sink.clone());
                thread::spawn(move || read_loop(reader, conn, owner, state, sink));
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(25)),
            Err(_) => thread::sleep(Duration::from_millis(100)),
        }
    }
}

fn read_loop(
    mut reader: TcpStream,
    conn: u64,
    owner: String,
    state: Arc<Mutex<State>>,
    sink: Sink,
) {
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => sink(
                &owner,
                Event::Data {
                    conn,
                    data: buf[..n].to_vec(),
                },
            ),
        }
    }
    let was_open = state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .conns
        .remove(&conn)
        .is_some();
    // A connection the page or a stop already ended needs no second word.
    if was_open {
        sink(&owner, Event::End { conn });
    }
}

/// Where a listener is, in words for a message.
fn describe(to: &Bind) -> String {
    match to {
        Bind::Loopback => "this computer".into(),
        Bind::Lan => "your local network".into(),
        Bind::Address(ip) => ip.to_string(),
    }
}

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Bytes cross to the page as base64 in the event's JSON.
pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            B64[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

pub fn base64_decode(text: &str) -> Result<Vec<u8>, String> {
    let value = |c: u8| -> Result<u32, String> {
        match c {
            b'A'..=b'Z' => Ok(u32::from(c - b'A')),
            b'a'..=b'z' => Ok(u32::from(c - b'a') + 26),
            b'0'..=b'9' => Ok(u32::from(c - b'0') + 52),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err("The data isn't base64.".into()),
        }
    };
    let bytes = text.trim_end_matches('=').as_bytes();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        if chunk.len() == 1 {
            return Err("The data isn't base64.".into());
        }
        let mut n = 0u32;
        for (i, c) in chunk.iter().enumerate() {
            n |= value(*c)? << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn forwards() -> (Forwards, mpsc::Receiver<(String, Event)>) {
        let (tx, rx) = mpsc::channel();
        let tx = Mutex::new(tx);
        let sink: Sink = Arc::new(move |owner, ev| {
            let _ = tx.lock().unwrap().send((owner.to_string(), ev));
        });
        (Forwards::new(sink), rx)
    }

    fn next(rx: &mpsc::Receiver<(String, Event)>) -> (String, Event) {
        rx.recv_timeout(Duration::from_secs(5)).expect("an event")
    }

    #[test]
    fn carries_a_connection_both_ways_on_loopback_only() {
        let (fw, rx) = forwards();
        let opened = fw.open("spc_a:5432", "main", 0, Bind::Loopback).unwrap();
        assert_eq!(opened.host, "127.0.0.1");
        assert!(!opened.existing);
        let mut client = TcpStream::connect(("127.0.0.1", opened.port)).unwrap();
        let (owner, accept) = next(&rx);
        assert_eq!(owner, "main");
        let Event::Accept { id, conn } = accept else {
            panic!("{accept:?}")
        };
        assert_eq!(id, "spc_a:5432");
        client.write_all(b"select 1").unwrap();
        let mut got = Vec::new();
        while got.len() < 8 {
            match next(&rx).1 {
                Event::Data { data, .. } => got.extend(data),
                other => panic!("{other:?}"),
            }
        }
        assert_eq!(got, b"select 1");
        fw.write(conn, b"one row").unwrap();
        let mut buf = [0u8; 7];
        client.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"one row");
        assert_eq!(fw.list()[0].connections, 1);
        drop(client);
        assert_eq!(next(&rx).1, Event::End { conn });
        assert_eq!(fw.list()[0].connections, 0);
    }

    #[test]
    fn opening_again_answers_with_the_open_forward() {
        let (fw, _rx) = forwards();
        let a = fw.open("spc_a:3000", "main", 0, Bind::Loopback).unwrap();
        let b = fw
            .open("spc_a:3000", "workspace-2", 0, Bind::Loopback)
            .unwrap();
        assert_eq!(
            b,
            Opened {
                existing: true,
                mine: false,
                ..a.clone()
            }
        );
        let again = fw.open("spc_a:3000", "main", 0, Bind::Loopback).unwrap();
        assert!(again.existing && again.mine);
        assert!(fw.seen("spc_a:3000"));
        assert!(!fw.seen("spc_a:4000"));
    }

    #[test]
    fn takes_the_next_free_port_when_the_one_asked_for_is_taken() {
        let taken = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = taken.local_addr().unwrap().port();
        let (next, host) = bind_next_free(port, &Bind::Loopback).unwrap();
        assert_ne!(next.local_addr().unwrap().port(), port);
        assert_eq!(host, "127.0.0.1");
    }

    #[test]
    fn reads_where_the_page_asks_to_listen() {
        assert_eq!(
            Bind::from_args(false, Some("192.168.1.23")),
            Ok(Bind::Loopback)
        );
        assert_eq!(Bind::from_args(true, None), Ok(Bind::Lan));
        assert_eq!(Bind::from_args(true, Some(" ")), Ok(Bind::Lan));
        assert_eq!(Bind::from_args(true, Some("0.0.0.0")), Ok(Bind::Lan));
        assert_eq!(Bind::from_args(true, Some("::")), Ok(Bind::Lan));
        assert_eq!(Bind::from_args(true, Some("127.0.0.1")), Ok(Bind::Loopback));
        assert_eq!(
            Bind::from_args(true, Some("192.168.1.23")),
            Ok(Bind::Address("192.168.1.23".parse().unwrap()))
        );
        assert_eq!(
            Bind::from_args(true, Some("[fd00::17]")),
            Ok(Bind::Address("fd00::17".parse().unwrap()))
        );
        assert!(Bind::from_args(true, Some("en0")).is_err());
    }

    #[test]
    fn listens_on_the_local_network_only_when_shared() {
        let (fw, _rx) = forwards();
        let lan = fw.open("lan", "main", 0, Bind::Lan).unwrap();
        // IPv6 and IPv4 on one socket, or IPv4 alone on a computer without IPv6.
        assert!(lan.host == "::" || lan.host == "0.0.0.0", "{}", lan.host);
        // Every interface includes this computer's own.
        assert!(TcpStream::connect(("127.0.0.1", lan.port)).is_ok());
        let one = fw
            .open("one", "main", 0, Bind::Address(Ipv4Addr::LOCALHOST.into()))
            .unwrap();
        assert_eq!(one.host, "127.0.0.1");
        assert_eq!(
            fw.open("local", "main", 0, Bind::Loopback).unwrap().host,
            "127.0.0.1"
        );
    }

    fn has_ipv6_loopback() -> bool {
        TcpListener::bind((Ipv6Addr::LOCALHOST, 0)).is_ok()
    }

    fn reaches(ip: IpAddr, port: u16) -> bool {
        TcpStream::connect_timeout(&SocketAddr::new(ip, port), Duration::from_secs(2)).is_ok()
    }

    #[test]
    fn rebinding_moves_the_listener_and_keeps_open_connections() {
        if !has_ipv6_loopback() {
            return;
        }
        let (fw, rx) = forwards();
        let v4: IpAddr = Ipv4Addr::LOCALHOST.into();
        let v6: IpAddr = Ipv6Addr::LOCALHOST.into();
        let opened = fw.open("spc_a:3000", "main", 0, Bind::Loopback).unwrap();
        let port = opened.port;
        let mut client = TcpStream::connect((v4, port)).unwrap();
        let Event::Accept { conn, .. } = next(&rx).1 else {
            panic!()
        };

        // Shared on one address (here the IPv6 loopback, which every test machine has, standing in for a LAN one).
        let moved = fw.rebind("spc_a:3000", "main", Bind::Address(v6)).unwrap();
        assert_eq!((moved.port, moved.host.as_str()), (port, "::1"));
        assert!(!reaches(v4, port), "the old listener is gone");
        assert!(reaches(v6, port));
        let _ = next(&rx);
        // The connection made before the move still carries bytes both ways.
        fw.write(conn, b"still here").unwrap();
        let mut buf = [0u8; 10];
        client.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"still here");
        client.write_all(b"hi").unwrap();
        loop {
            if let Event::Data { conn: c, data } = next(&rx).1
                && c == conn
            {
                assert_eq!(data, b"hi");
                break;
            }
        }

        // Taken back to this computer only: nothing listens on the other address any more.
        let back = fw.rebind("spc_a:3000", "main", Bind::Loopback).unwrap();
        assert_eq!((back.port, back.host.as_str()), (port, "127.0.0.1"));
        assert!(!reaches(v6, port), "the shared listener is gone");
        assert!(reaches(v4, port));
        assert_eq!(fw.list().len(), 1);
        assert_eq!(fw.list()[0].host, "127.0.0.1");

        // Moving to where it already is changes nothing.
        assert_eq!(
            fw.rebind("spc_a:3000", "main", Bind::Loopback)
                .unwrap()
                .port,
            port
        );
        assert!(fw.rebind("spc_a:3000", "workspace-2", Bind::Lan).is_err());
        assert!(fw.rebind("missing", "main", Bind::Lan).is_err());
    }

    #[test]
    fn a_port_taken_on_the_shared_address_keeps_the_forward_where_it_was() {
        if !has_ipv6_loopback() {
            return;
        }
        let (fw, _rx) = forwards();
        let opened = fw.open("spc_a:3000", "main", 0, Bind::Loopback).unwrap();
        // Another program listens on the same port on the address to share on.
        let _other = TcpListener::bind((Ipv6Addr::LOCALHOST, opened.port)).unwrap();
        let err = fw
            .rebind(
                "spc_a:3000",
                "main",
                Bind::Address(Ipv6Addr::LOCALHOST.into()),
            )
            .unwrap_err();
        assert!(err.contains("in use"), "{err}");
        assert_eq!(fw.list()[0].host, "127.0.0.1");
        assert!(reaches(Ipv4Addr::LOCALHOST.into(), opened.port));
    }

    #[test]
    fn ranks_the_active_private_address_first_and_vpns_last() {
        let ip = |s: &str| s.parse::<IpAddr>().unwrap();
        let found = vec![
            ("utun3".to_string(), ip("10.8.0.2"), true),
            ("lo0".to_string(), ip("127.0.0.1"), false),
            ("en0".to_string(), ip("fe80::1"), false),
            ("docker0".to_string(), ip("172.17.0.1"), false),
            ("en7".to_string(), ip("192.168.1.23"), false),
            ("en7".to_string(), ip("fd00::23"), false),
            ("Tailscale".to_string(), ip("100.101.102.103"), false),
            ("en5".to_string(), ip("10.0.0.40"), false),
        ];
        let ranked = rank_addresses(found, &[ip("192.168.1.23")]);
        let order: Vec<&str> = ranked.iter().map(|a| a.address.as_str()).collect();
        assert_eq!(
            order,
            vec![
                "192.168.1.23",
                "10.0.0.40",
                "fd00::23",
                "10.8.0.2",
                "100.101.102.103"
            ]
        );
        assert!(ranked[0].active && !ranked[0].vpn && ranked[0].interface == "en7");
        assert!(ranked[2].ipv6);
        assert!(ranked[3].vpn && ranked[4].vpn);
        // A VPN that carries all traffic is still a VPN: the Wi-Fi address comes first.
        let ranked = rank_addresses(
            vec![
                ("utun4".to_string(), ip("10.8.0.2"), true),
                ("wlan0".to_string(), ip("192.168.1.23"), false),
            ],
            &[ip("10.8.0.2")],
        );
        assert_eq!(ranked[0].address, "192.168.1.23");
    }

    #[test]
    fn closing_stops_listening_and_ends_connections() {
        let (fw, rx) = forwards();
        let opened = fw.open("spc_a:3000", "main", 0, Bind::Loopback).unwrap();
        let mut client = TcpStream::connect(("127.0.0.1", opened.port)).unwrap();
        let _ = next(&rx);
        assert!(fw.close("spc_a:3000"));
        let mut buf = [0u8; 1];
        assert_eq!(client.read(&mut buf).unwrap_or(0), 0);
        // The listener is gone by the time close returns.
        assert!(TcpStream::connect(("127.0.0.1", opened.port)).is_err());
        assert!(fw.list().is_empty());
        // Still remembered as opened in this run.
        assert!(fw.seen("spc_a:3000"));
    }

    #[test]
    fn a_closed_window_takes_its_forwards_with_it() {
        let (fw, _rx) = forwards();
        fw.open("a", "workspace-2", 0, Bind::Loopback).unwrap();
        fw.open("b", "main", 0, Bind::Loopback).unwrap();
        fw.close_owner("workspace-2");
        assert_eq!(
            fw.list().iter().map(|i| i.id.as_str()).collect::<Vec<_>>(),
            vec!["b"]
        );
    }

    #[test]
    fn base64_round_trips() {
        for sample in [
            &b""[..],
            b"f",
            b"fo",
            b"foo",
            b"foob",
            b"fooba",
            b"foobar",
            &[0, 255, 128, 7],
        ] {
            assert_eq!(base64_decode(&base64_encode(sample)).unwrap(), sample);
        }
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert!(base64_decode("@@@@").is_err());
    }
}

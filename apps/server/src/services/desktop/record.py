"""Keep wf-recorder's H.264 pipeline but request cursor-free frames."""
import os
import select
import socket
import struct
import subprocess
import sys


def relay(client, display):
    # wf-recorder 0.6 always requests an overlay. Only intercept its private
    # connection. Pixels stay in shared buffers, never copied through Python.
    manager = None
    pending = bytearray()
    while True:
        for src in select.select([client, display], [], [])[0]:
            data, fds, flags, _ = socket.recv_fds(src, 65536, 32)
            try:
                if not data or flags & socket.MSG_CTRUNC:
                    return
                dst = display if src is client else client
                if src is client:
                    pending.extend(data)
                    end = 0
                    while len(pending) - end >= 8:
                        obj, header = struct.unpack_from("=II", pending, end)
                        size, opcode = header >> 16, header & 65535
                        if size < 8 or size % 4:
                            raise ValueError("Invalid Wayland request")
                        if end + size > len(pending):
                            break
                        # wl_registry.bind includes the interface and new object ID.
                        if opcode == 0 and pending[end+16:end+size-8].rstrip(b"\0") == b"zwlr_screencopy_manager_v1":
                            manager, = struct.unpack_from("=I", pending, end + size - 4)
                        elif obj == manager and opcode in (0, 1) and size in (20, 36):
                            # capture_output[_region](frame, overlay_cursor, output, ...)
                            struct.pack_into("=I", pending, end + 12, 0)
                        end += size
                    data = pending[:end]
                    del pending[:end]
                    if not data:
                        if fds:
                            raise ValueError("Incomplete buffer request")
                        continue
                sent = socket.send_fds(dst, [data], fds)
                dst.sendall(data[sent:])
            finally:
                for fd in fds:
                    os.close(fd)


with socket.socket(socket.AF_UNIX) as display:
    display.connect(os.path.join(os.environ["XDG_RUNTIME_DIR"], os.environ["WAYLAND_DISPLAY"]))
    client, child = socket.socketpair()
    with client, child:
        fd = child.fileno()
        with subprocess.Popen(sys.argv[1:], pass_fds=(fd,), env=dict(os.environ, WAYLAND_SOCKET=str(fd))) as proc:
            child.close()
            try:
                relay(client, display)
            finally:
                if proc.poll() is None:
                    proc.kill()

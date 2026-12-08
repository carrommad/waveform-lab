#!/usr/bin/env python3
"""
Waveform Lab HTTP & MIDI Telemetry Server.
Serves static visualizer files and streams categorized live MIDI events
from Akai MPK Mini, Akai APC40 mkII, and Apple Magic Trackpad 2.
Zero external dependencies (pure Python standard library).
"""
import argparse
import json
import os
import posixpath
import queue
import re
import signal
import socket
import ssl
import subprocess
import sys
import threading
import time
from collections import deque
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from typing import Dict, List, Optional, Set
from urllib.parse import unquote, urlparse

DEFAULT_PORT = 8080
MAX_HISTORY = 300
MAX_SSE_CLIENTS = 16
SSE_SOCKET_TIMEOUT = 10.0
TLS_HANDSHAKE_TIMEOUT = 5.0
REQUEST_SOCKET_TIMEOUT = 15.0
JOURNAL_GRACE_SECONDS = 15.0

JOURNAL_UNITS = (
    "synth.service",
    "apc40.service",
    "magicpad.service",
    "atom-s3.service",
)

ALLOWED_ROOT_FILES = frozenset({"index.html", "app.js", "styles.css", "favicon.svg"})
ALLOWED_SUBDIRS = frozenset({"assets", "manual"})
BLOCKED_EXTENSIONS = frozenset({".py", ".pyc", ".pyo", ".sh", ".service", ".pem", ".key"})

# Precompiled regexes (compiled once at module load instead of per log line)
_RE_ANSI = re.compile(r"\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])")
_RE_MPK_PRESET_PLAY = re.compile(r"'(.*?)'\s*a\s*(\d+\s*BPM)")
_RE_MPK_PRESET_STOP = re.compile(r"'(.*?)'\s*detenido")
_RE_MPK_RANDOM_KEYS = re.compile(r"Keys:\s*\[?(?:[\d\.]+\s*)?([^\]]+?)\]?\s*(.+?)(?:\s*\(Prog|\s*\|)")
_RE_MPK_RANDOM_DRUMS = re.compile(r"Drums:\s*Kit\s*\d+\s*(.+?)(?:\s*\(Kit|\s*$)")
_RE_MPK_MELODIC_SET = re.compile(r"->\s*([\d\.]+\s*.+?)\s*(?:\(1er Sonido:\s*(.+?)\)|\(|$)")
_RE_MPK_KEY_SELECT = re.compile(r"Tecla \d+:\s*(.+?)(?:\s*\(Prog|\s*$)")
_RE_MPK_PAD_INSTR = re.compile(r":\s*(.+?)(?:\s*\(Prog|\s*$)")
_RE_MPK_PAD_SET = re.compile(r"Set\s*(?:Siguiente|Anterior)?:\s*(.+?)(?:\s*\(|\s*$)")
_RE_MPK_DRUM_KIT = re.compile(r"Kit \d+:\s*(.+?)(?:\s*\(Kit|\s*$)")
_RE_MPK_REVOICE_TRACKS = re.compile(r"RE-VOICE PISTAS\s+([0-9,\s]+)")
_RE_MPK_RESET_DEFAULT = re.compile(r"1er Instrumento:\s*(.+?)(?:\s*\||\s*$)")
_RE_MPK_LOOPER = re.compile(r"(\d+\s*compás.*?BPM|MODO LIBRE.*?BPM|\d+\s*BPM)")
_RE_MPK_TEMPO = re.compile(r"BPM:\s*(\d+)")
_RE_APC_MODE = re.compile(r"MODE \d+:\s*([^\]]+)")
_RE_ARROW_TAIL = re.compile(r"->\s*(.+?)$")
_RE_APC_BPM = re.compile(r"(\d+(?:\.\d+)?)\s*BPM")
_RE_MAGIC_MODE = re.compile(r"MODO ->\s*(.+?)$")
_RE_MAGIC_VOL = re.compile(r"maestro:\s*(\d+%)")

# Telemetry state
_lock = threading.Lock()
_history: Dict[str, deque] = {
    "mpk": deque(maxlen=MAX_HISTORY),
    "apc": deque(maxlen=MAX_HISTORY),
    "magic_pad": deque(maxlen=MAX_HISTORY),
    "atom_s3": deque(maxlen=MAX_HISTORY),
}
_status: Dict[str, str] = {
    "mpk": "Standby · Ready",
    "apc": "Standby · Ready",
    "magic_pad": "Standby · Ready",
    "atom_s3": "Standby · Ready",
}
_subscribers: Set[queue.Queue] = set()

# On-demand journalctl lifecycle state
_shutdown_event = threading.Event()
_journal_wakeup = threading.Event()
_journal_lock = threading.Lock()
_journal_proc: Optional[subprocess.Popen] = None
_journal_stop_timer: Optional[threading.Timer] = None
_last_cursor: Optional[str] = None
_use_stdbuf = True


def _clean_ansi(text: str) -> str:
    """Strip ANSI escape sequences from journal logs."""
    return _RE_ANSI.sub("", text).strip()


def _parse_and_route_line(unit: str, msg: str):
    """Classify log line into device and extract summary status."""
    clean = _clean_ansi(msg)
    if not clean or clean.startswith("="):
        return

    # Determine device
    dev = None
    if "synth.service" in unit:
        dev = "mpk"
    elif "apc40.service" in unit:
        dev = "apc"
    elif "magicpad.service" in unit:
        dev = "magic_pad"
    elif "atom-s3.service" in unit:
        dev = "atom_s3"
    else:
        # Fallback keyword matching
        lower = clean.lower()
        if "magic pad" in lower or "linnstrument" in lower:
            dev = "magic_pad"
        elif "apc40" in lower:
            dev = "apc"
        elif "atom-s3" in lower or "atom s3" in lower:
            dev = "atom_s3"
        elif "mpk" in lower or "looper" in lower or "pad cc" in lower or "set melódico" in lower or "drum set" in lower:
            dev = "mpk"

    if not dev:
        return

    timestamp = time.strftime("%H:%M:%S")
    entry = {"time": timestamp, "text": clean}

    # Extract dynamic status per device
    status_update = None

    if dev == "mpk":
        if "PRESET BEAT ▶" in clean:
            match = _RE_MPK_PRESET_PLAY.search(clean)
            if match:
                status_update = f"Preset: '{match.group(1)}' ({match.group(2)})"
        elif "PRESET BEAT ⏹" in clean:
            match = _RE_MPK_PRESET_STOP.search(clean)
            status_update = f"Preset: '{match.group(1)}' Detenido" if match else "Preset: Detenido"
        elif "RANDOM" in clean and ("RECALL" in clean or "RE-ROLL" in clean):
            keys_match = _RE_MPK_RANDOM_KEYS.search(clean)
            drums_match = _RE_MPK_RANDOM_DRUMS.search(clean)
            k_name = keys_match.group(2).strip() if keys_match else ""
            d_name = drums_match.group(1).strip() if drums_match else ""
            if k_name and d_name:
                status_update = f"Random: 🎹 {k_name} | 🥁 {d_name}"
            elif k_name:
                status_update = f"Random Keys: {k_name}"
            elif d_name:
                status_update = f"Random Drums: {d_name}"
        elif "SET MELÓDICO SELECCIONADO" in clean:
            match = _RE_MPK_MELODIC_SET.search(clean)
            if match:
                set_name = match.group(1).strip()
                sound_name = match.group(2).strip() if match.group(2) else ""
                status_update = f"Keys: {sound_name} ({set_name})" if sound_name else f"Keys Set: {set_name}"
        elif "KEYBOARD SELECT" in clean:
            match = _RE_MPK_KEY_SELECT.search(clean)
            if match:
                status_update = f"Keys: {match.group(1).strip()}"
        elif "PAD CC" in clean and ("TAP" in clean or "MANTENIDO" in clean):
            if "Instrumento" in clean:
                match = _RE_MPK_PAD_INSTR.search(clean)
                if match:
                    status_update = f"Keys: {match.group(1).strip()}"
            elif "Set Siguiente" in clean or "Set Anterior" in clean or "Set" in clean:
                match = _RE_MPK_PAD_SET.search(clean)
                if match:
                    status_update = f"Keys Set: {match.group(1).strip()}"
        elif "DRUM SET SELECCIONADO" in clean:
            match = _RE_MPK_DRUM_KIT.search(clean)
            if match:
                status_update = f"Drums: {match.group(1).strip()}"
        elif "NUEVOS INSTRUMENTOS FIJADOS" in clean:
            status_update = "Looper: Voces Fijadas 🔒"
        elif "RE-VOICE MODE" in clean:
            if "MULTI-INSTRUMENT LOCK" in clean:
                status_update = "Looper: Bloqueo Voces 🔒"
            elif "RE-VOICE ALL" in clean:
                status_update = "Looper: Re-Voice Todo 🔀"
            else:
                match = _RE_MPK_REVOICE_TRACKS.search(clean)
                if match:
                    status_update = f"Looper: Re-Voice P{match.group(1).strip().replace(' ', '')} 🔀"
                elif "RE-VOICE PISTA ACTUAL" in clean:
                    status_update = "Looper: Re-Voice Última 🔀"
                else:
                    status_update = "Looper: Re-Voice Audición 🔀"
        elif "RESET DEFAULT COMPLETADO" in clean:
            match = _RE_MPK_RESET_DEFAULT.search(clean)
            status_update = f"Reset: {match.group(1).strip()}" if match else "Reset: Factory Default"
        elif "LOOPER" in clean and ("CONFIRMADOS" in clean or "COMPASES" in clean or "BPM" in clean):
            match = _RE_MPK_LOOPER.search(clean)
            if match:
                status_update = f"Looper: {match.group(1).strip()}"
        elif "KNOB 3 - TEMPO" in clean:
            match = _RE_MPK_TEMPO.search(clean)
            if match:
                status_update = f"Tempo: {match.group(1)} BPM"

    elif dev == "apc":
        if "APC40 MODE" in clean:
            match = _RE_APC_MODE.search(clean)
            if match:
                status_update = f"Mode: {match.group(1).strip()}"
        elif "DRUM KIT" in clean:
            match = _RE_ARROW_TAIL.search(clean)
            if match:
                status_update = f"Drums: {match.group(1).strip()}"
        elif "METRONOME" in clean or "TAP TEMPO" in clean or "TEMPO E10" in clean or "NUDGE BPM" in clean:
            match = _RE_APC_BPM.search(clean)
            if match:
                status_update = f"Tempo: {match.group(1)} BPM"

    elif dev == "magic_pad":
        if "MODO ->" in clean:
            match = _RE_MAGIC_MODE.search(clean)
            if match:
                status_update = f"Mode: {match.group(1).strip()}"
        elif "Sonido (" in clean:
            match = _RE_ARROW_TAIL.search(clean)
            if match:
                status_update = f"Sound: {match.group(1).strip()}"
        elif "VOLUMEN SESIÓN" in clean:
            match = _RE_MAGIC_VOL.search(clean)
            if match:
                status_update = f"Volume: {match.group(1).strip()}"

    elif dev == "atom_s3":
        if "MODO ->" in clean:
            match = _RE_MAGIC_MODE.search(clean)
            if match:
                status_update = f"Mode: {match.group(1).strip()}"
        elif "->" in clean:
            match = _RE_ARROW_TAIL.search(clean)
            if match:
                status_update = match.group(1).strip()

    # Broadcast to memory and subscribers
    is_knob = clean.startswith("[KNOB ")
    knob_id = clean.split("]")[0] if is_knob else None

    with _lock:
        coalesced = False
        if is_knob and len(_history[dev]) > 0:
            last_item = _history[dev][-1]
            if last_item.get("text", "").startswith(knob_id):
                last_item["text"] = clean
                last_item["time"] = timestamp
                entry = last_item
                coalesced = True
        if not coalesced:
            _history[dev].append(entry)
        if status_update:
            _status[dev] = status_update
        active_status = _status[dev]
        subs = list(_subscribers)

    payload = json.dumps({
        "device": dev,
        "entry": entry,
        "status": active_status,
        "coalesced": coalesced,
    })

    for client_queue in subs:
        try:
            client_queue.put_nowait(payload)
        except queue.Full:
            pass  # Drop if client queue is saturated to prevent blocking the reader


def _stop_journal_proc():
    """Terminate the active journalctl subprocess if running."""
    global _journal_proc
    with _journal_lock:
        proc = _journal_proc
        _journal_proc = None
    if proc is not None and proc.poll() is None:
        try:
            proc.terminate()
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=1.0)
        except OSError:
            pass


def _stop_journal_if_idle():
    """Called after grace period when no SSE clients are connected."""
    global _journal_stop_timer
    with _lock:
        _journal_stop_timer = None
        has_subs = bool(_subscribers)
    if not has_subs:
        _journal_wakeup.clear()
        _stop_journal_proc()


def _on_subscriber_added():
    """Ensure journalctl is running when at least one SSE client connects."""
    global _journal_stop_timer
    if _journal_stop_timer is not None:
        _journal_stop_timer.cancel()
        _journal_stop_timer = None
    _journal_wakeup.set()


def _on_subscriber_removed():
    """Schedule stopping journalctl after grace period once all SSE clients disconnect."""
    global _journal_stop_timer
    if not _subscribers and not _shutdown_event.is_set():
        if _journal_stop_timer is not None:
            _journal_stop_timer.cancel()
        timer = threading.Timer(JOURNAL_GRACE_SECONDS, _stop_journal_if_idle)
        timer.daemon = True
        _journal_stop_timer = timer
        timer.start()


def _build_journal_cmd(cursor: Optional[str]) -> List[str]:
    cmd: List[str] = ["stdbuf", "-oL", "-eL"] if _use_stdbuf else []
    cmd.extend(["journalctl", "-q"])
    for unit in JOURNAL_UNITS:
        cmd.extend(["-u", unit])
    cmd.append("-f")
    if cursor:
        cmd.extend(["--after-cursor", cursor])
    else:
        cmd.extend(["-n", "100"])
    cmd.extend(["-o", "json"])
    return cmd


def _journal_listener_thread():
    """Background thread following systemd journal on demand while SSE subscribers exist."""
    global _journal_proc, _last_cursor, _use_stdbuf

    while not _shutdown_event.is_set():
        if not _journal_wakeup.wait(timeout=1.0):
            continue
        if _shutdown_event.is_set():
            break

        with _lock:
            if not _subscribers:
                _journal_wakeup.clear()
                continue

        used_cursor = _last_cursor
        cmd = _build_journal_cmd(used_cursor)
        proc: Optional[subprocess.Popen] = None

        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                universal_newlines=True,
                bufsize=1,
            )
            with _journal_lock:
                _journal_proc = proc

            if not proc.stdout:
                _stop_journal_proc()
                _shutdown_event.wait(3.0)
                continue

            while not _shutdown_event.is_set():
                raw_line = proc.stdout.readline()
                if not raw_line:
                    break
                if not raw_line.strip():
                    continue
                try:
                    data = json.loads(raw_line)
                    cursor = data.get("__CURSOR")
                    if cursor:
                        _last_cursor = cursor
                    unit = data.get("_SYSTEMD_UNIT", "") or data.get("_SYSTEMD_USER_UNIT", "")
                    msg = data.get("MESSAGE", "")
                    if msg:
                        _parse_and_route_line(unit, msg)
                except Exception:
                    continue

            rc = proc.wait()
            if rc != 0 and used_cursor and not _shutdown_event.is_set():
                # Cursor may have rotated out of journal; fall back to -n 100
                _last_cursor = None
        except FileNotFoundError:
            if _use_stdbuf:
                _use_stdbuf = False
            else:
                _shutdown_event.wait(5.0)
        except Exception:
            _shutdown_event.wait(3.0)
        finally:
            if proc is not None:
                if proc.stdout:
                    try:
                        proc.stdout.close()
                    except Exception:
                        pass
                with _journal_lock:
                    if _journal_proc is proc:
                        _journal_proc = None

        with _lock:
            if not _subscribers:
                _journal_wakeup.clear()


def _is_allowed_static_path(raw_path: str) -> bool:
    """Allow only public web assets; block dotfiles, scripts, services, and traversal."""
    parsed_path = unquote(urlparse(raw_path).path)
    if "\x00" in parsed_path or "\\" in parsed_path:
        return False

    raw_parts = [p for p in parsed_path.split("/") if p]
    if any(p in (".", "..") or p.startswith(".") or p == "__pycache__" for p in raw_parts):
        return False

    normalized = posixpath.normpath(parsed_path).lstrip("/")
    if normalized in ("", "."):
        return True

    parts = [p for p in normalized.split("/") if p]
    if not parts:
        return True

    if any(p.startswith(".") or p == "__pycache__" for p in parts):
        return False

    _, ext = os.path.splitext(parts[-1].lower())
    if ext in BLOCKED_EXTENSIONS:
        return False

    if len(parts) == 1:
        return parts[0] in ALLOWED_ROOT_FILES or parts[0] in ALLOWED_SUBDIRS

    return parts[0] in ALLOWED_SUBDIRS


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


class TLSThreadingHTTPServer(ReusableThreadingHTTPServer):
    """ThreadingHTTPServer that wraps TLS inside each worker thread with a handshake timeout."""

    def __init__(self, server_address, RequestHandlerClass, ssl_context: ssl.SSLContext,
                 handshake_timeout: float = TLS_HANDSHAKE_TIMEOUT):
        self.ssl_context = ssl_context
        self.handshake_timeout = handshake_timeout
        super().__init__(server_address, RequestHandlerClass)

    def process_request_thread(self, request, client_address):
        try:
            request.settimeout(self.handshake_timeout)
            tls_request = self.ssl_context.wrap_socket(request, server_side=True)
            tls_request.settimeout(REQUEST_SOCKET_TIMEOUT)
        except (ssl.SSLError, socket.timeout, OSError):
            self.shutdown_request(request)
            return
        super().process_request_thread(tls_request, client_address)


class MidiStreamHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        self.directory = os.path.dirname(os.path.abspath(__file__))
        super().__init__(*args, directory=self.directory, **kwargs)

    def setup(self):
        super().setup()
        try:
            self.connection.settimeout(REQUEST_SOCKET_TIMEOUT)
        except OSError:
            pass

    def end_headers(self):
        # Enable CORS for local network and VPN access
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        super().end_headers()

    def list_directory(self, path):
        self.send_error(403, "Directory listing is forbidden")
        return None

    def _validate_static_request(self) -> bool:
        if not _is_allowed_static_path(self.path):
            self.send_error(403, "Forbidden")
            return False
        resolved = os.path.realpath(self.translate_path(self.path))
        root_real = os.path.realpath(self.directory)
        try:
            if os.path.commonpath([root_real, resolved]) != root_real:
                self.send_error(403, "Forbidden")
                return False
        except ValueError:
            self.send_error(403, "Forbidden")
            return False
        return True

    def do_OPTIONS(self):
        self.send_response(200)
        self.end_headers()

    def do_HEAD(self):
        parsed = urlparse(self.path)
        if parsed.path in ("/api/midi/state", "/api/midi/stream"):
            self.send_response(200)
            self.end_headers()
            return
        if not self._validate_static_request():
            return
        super().do_HEAD()

    def do_GET(self):
        parsed = urlparse(self.path)

        if parsed.path == "/api/midi/state":
            with _lock:
                state = {
                    "online": True,
                    "hostname": socket.gethostname(),
                    "status": dict(_status),
                    "logs": {dev: list(_history[dev]) for dev in _history},
                }
            raw = json.dumps(state).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-cache, no-store, must-revalidate")
            self.end_headers()
            self.wfile.write(raw)
            return

        elif parsed.path == "/api/midi/stream":
            client_queue: queue.Queue = queue.Queue(maxsize=100)
            with _lock:
                if len(_subscribers) >= MAX_SSE_CLIENTS:
                    body = b'{"error":"too many SSE clients"}\n'
                    self.send_response(503)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Retry-After", "5")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                _subscribers.add(client_queue)
                _on_subscriber_added()

            try:
                self.connection.settimeout(SSE_SOCKET_TIMEOUT)
            except OSError:
                pass

            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()

            # Send initial connected greeting and stream events from queue
            try:
                self.wfile.write(b": connected\n\n")
                self.wfile.flush()
                while not _shutdown_event.is_set():
                    try:
                        event_data = client_queue.get(timeout=15.0)
                        if event_data is None:
                            break
                        msg = f"data: {event_data}\n\n".encode("utf-8")
                        self.wfile.write(msg)
                        self.wfile.flush()
                    except queue.Empty:
                        if _shutdown_event.is_set():
                            break
                        self.wfile.write(b": ping\n\n")
                        self.wfile.flush()
            except (ConnectionResetError, BrokenPipeError, socket.timeout, ssl.SSLError, OSError):
                pass
            finally:
                with _lock:
                    _subscribers.discard(client_queue)
                    _on_subscriber_removed()
            return

        # Serve static visualizer assets (allowlisted only)
        if not self._validate_static_request():
            return
        super().do_GET()

    def log_message(self, fmt, *args):
        # Silence routine static asset spam in terminal
        if "GET /api/" in (str(args[0]) if args else ""):
            return
        # super().log_message(fmt, *args)


def _ensure_ssl_certs():
    """Ensure a self-signed TLS certificate exists for HTTPS LAN operation."""
    cert_dir = os.path.expanduser("~/.waveform-lab-certs")
    os.makedirs(cert_dir, exist_ok=True)
    cert_file = os.path.join(cert_dir, "cert.pem")
    key_file = os.path.join(cert_dir, "key.pem")
    if not (os.path.exists(cert_file) and os.path.exists(key_file)):
        cmd = [
            "openssl", "req", "-x509",
            "-newkey", "rsa:2048",
            "-keyout", key_file,
            "-out", cert_file,
            "-days", "3650",
            "-nodes",
            "-subj", "/CN=waveform-lab",
        ]
        subprocess.check_call(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return cert_file, key_file


def main():
    parser = argparse.ArgumentParser(description="Waveform Lab Web & MIDI Telemetry Server")
    parser.add_argument("--port", "-p", type=int, default=int(os.environ.get("PORT", DEFAULT_PORT)),
                        help=f"HTTP Port to listen on (default: {DEFAULT_PORT})")
    parser.add_argument("--ssl-port", type=int, default=int(os.environ.get("SSL_PORT", 8443)),
                        help="HTTPS Port to listen on (default: 8443, 0 to disable)")
    parser.add_argument("--no-ssl", action="store_true", help="Disable HTTPS server")
    args = parser.parse_args()

    # Start on-demand journalctl manager thread (stays idle until an SSE client connects)
    t = threading.Thread(target=_journal_listener_thread, daemon=True)
    t.start()

    # 1. HTTP Server
    http_address = ("0.0.0.0", args.port)
    httpd = ReusableThreadingHTTPServer(http_address, MidiStreamHandler)

    # 2. HTTPS Server (per-connection threaded TLS wrap so slow handshakes never stall accept())
    https_server = None
    if not args.no_ssl and args.ssl_port > 0:
        try:
            cert_file, key_file = _ensure_ssl_certs()
            ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            ssl_ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)
            https_address = ("0.0.0.0", args.ssl_port)
            https_server = TLSThreadingHTTPServer(https_address, MidiStreamHandler, ssl_ctx)
            https_thread = threading.Thread(target=https_server.serve_forever, daemon=True)
            https_thread.start()
        except Exception as e:
            print(f"[!] HTTPS setup warning: {e} (running HTTP only)")

    def _initiate_shutdown(signum, _frame):
        if _shutdown_event.is_set():
            return
        print(f"\nReceived signal {signum}, stopping server...", flush=True)
        _shutdown_event.set()
        _journal_wakeup.set()
        with _lock:
            global _journal_stop_timer
            if _journal_stop_timer is not None:
                _journal_stop_timer.cancel()
                _journal_stop_timer = None
            subs = list(_subscribers)
        for q in subs:
            try:
                q.put_nowait(None)
            except queue.Full:
                pass
        _stop_journal_proc()

        def _stop_servers():
            try:
                httpd.shutdown()
            except Exception:
                pass
            if https_server is not None:
                try:
                    https_server.shutdown()
                except Exception:
                    pass

        threading.Thread(target=_stop_servers, daemon=True).start()

    signal.signal(signal.SIGTERM, _initiate_shutdown)
    signal.signal(signal.SIGINT, _initiate_shutdown)

    print("==================================================================")
    print(" Waveform Lab - Audio Visualizer & Multi-Device MIDI Telemetry   ")
    print(f" HTTP Server:  http://0.0.0.0:{args.port}/ (or localhost:{args.port})")
    if https_server:
        print(f" HTTPS Server: https://0.0.0.0:{args.ssl_port}/ (Secure Context for LAN)")
    print(" Endpoints:    /api/midi/state, /api/midi/stream                 ")
    print("==================================================================", flush=True)

    try:
        httpd.serve_forever()
    finally:
        _shutdown_event.set()
        _journal_wakeup.set()
        _stop_journal_proc()
        httpd.server_close()
        if https_server:
            https_server.server_close()


if __name__ == "__main__":
    main()


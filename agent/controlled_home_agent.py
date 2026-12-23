"""Controlled Home Agent.

Connects this computer to the Controlled Home website (over Supabase, no local server):
- connects to the website with a pairing code from the website
  (the room code on the website only connects website and program)
- polls the room every few seconds and reports online status
- executes queued commands on this computer (shell, run file, list folder)
  and sends the result back to the website
"""

from __future__ import annotations

import json
import locale
import os
import platform
import queue
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
import webbrowser
from datetime import datetime
from pathlib import Path

APP_NAME = "Controlled Home Agent"
AGENT_VERSION = "2.4.0"
POLL_INTERVAL = 2.5
OUTPUT_LIMIT = 40000
DEFAULT_TIMEOUT = 120
MAX_TIMEOUT = 600
RUNNABLE_EXTENSIONS = {".exe", ".bat", ".cmd", ".ps1", ".py", ".com"}

DEFAULT_SUPABASE_URL = "https://ucxhtcenezjgctscphus.supabase.co"
DEFAULT_SUPABASE_KEY = "sb_publishable_I4ra25UmXCZGhYpOuVCmEQ_qY0FtYb1"
DEFAULT_WEBSITE_URL = "http://127.0.0.1:3000"


# ---------------------------------------------------------------------------
# basics
# ---------------------------------------------------------------------------


def data_dir() -> Path:
    override = os.environ.get("CONTROLLED_HOME_CONFIG_DIR")
    if override:
        base = Path(override)
    else:
        appdata = os.environ.get("APPDATA")
        base = Path(appdata) / "ControlledHome" if appdata else Path.home() / ".controlled-home"
    base.mkdir(parents=True, exist_ok=True)
    return base


LOG_PATH = data_dir() / "agent.log"


def log(message: str) -> None:
    line = f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] {message}"
    try:
        with open(LOG_PATH, "a", encoding="utf-8") as handle:
            handle.write(line + "\n")
    except OSError:
        pass
    if sys.stdout and getattr(sys.stdout, "isatty", lambda: False)():
        try:
            print(line, flush=True)
        except OSError:
            pass


def emit(payload) -> None:
    text = json.dumps(payload, ensure_ascii=False)
    log(text)
    if sys.stdout is not None:
        try:
            print(text, flush=True)
        except OSError:
            pass


def platform_name() -> str:
    if os.name == "nt":
        return "windows"
    if sys.platform == "darwin":
        return "macos"
    return "linux"


def normalize_pairing_code(code: str) -> str:
    raw = "".join(ch for ch in (code or "").upper() if ch.isalnum())[:8]
    return "-".join(raw[i:i + 4] for i in range(0, len(raw), 4))


class ApiError(Exception):
    def __init__(self, message: str, code: str | None = None):
        super().__init__(message)
        self.message = message
        self.code = code


def friendly_error(error: Exception) -> str:
    text = str(error)
    code = getattr(error, "code", "") or ""
    raw = f"{code} {text}"
    if "PGRST202" in raw or "Could not find the function" in raw or "does not exist" in raw:
        return (
            "Die Raum-Funktionen fehlen in der Datenbank. Bitte die Dateien "
            "supabase/migrations/202612210001_rooms_and_commands.sql und "
            "supabase/migrations/202612210002_room_device_manage.sql im Supabase-SQL-Editor "
            "ausführen und erneut versuchen."
        )
    if "invalid_room_code" in raw:
        return "Der Raum-Code ist ungültig. Prüfe den Code auf der Website."
    if "invalid_credentials" in raw:
        return "Dieser Computer ist nicht mehr mit der Website verbunden. Bitte gib einen neuen Pairing-Code von der Website ein."
    if "device_not_found" in raw:
        return "Dieser Computer wurde aus dem Raum entfernt."
    if "empty_device_name" in raw:
        return "Bitte gib einen Namen für den Computer ein."
    if "invalid_platform" in raw:
        return "Diese Plattform wird nicht unterstützt."
    if "invalid_pairing_code" in raw:
        return "Der Pairing-Code ist ungültig oder abgelaufen. Klicke auf der Website auf „Gerät hinzufügen“ für einen neuen Code."
    if "empty_command" in raw:
        return "Der Befehl ist leer."
    if "missing_path" in raw:
        return "Bitte gib einen Pfad an."
    if "invalid_command_kind" in raw:
        return "Dieser Befehlstyp wird nicht unterstützt."
    if "too_many_commands" in raw:
        return "Zu viele offene Befehle. Bitte warte kurz."
    if isinstance(error, urllib.error.URLError) or "timed out" in raw.lower() or "getaddrinfo" in raw.lower():
        return "Keine Verbindung zum Server. Bitte Internetverbindung prüfen."
    return "Die Verbindung ist gerade nicht möglich. Bitte versuche es später erneut."


class SupabaseClient:
    def __init__(self, url: str, key: str):
        self.url = url.rstrip("/")
        self.key = key

    def rpc(self, name: str, payload: dict, timeout: int = 15):
        request = urllib.request.Request(
            f"{self.url}/rest/v1/rpc/{name}",
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "apikey": self.key,
                "Authorization": f"Bearer {self.key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                body = response.read().decode("utf-8")
                return json.loads(body) if body else None
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")
            message = body or f"HTTP {exc.code}"
            code = None
            try:
                parsed = json.loads(body)
                if isinstance(parsed, dict):
                    message = parsed.get("message") or parsed.get("msg") or message
                    code = parsed.get("code")
            except ValueError:
                pass
            raise ApiError(message, code) from None


# ---------------------------------------------------------------------------
# command execution
# ---------------------------------------------------------------------------


def _decode(data: bytes | None) -> str:
    if not data:
        return ""
    encodings = ["utf-8", locale.getpreferredencoding(False) or "", "cp850", "latin-1"]
    for encoding in encodings:
        if not encoding:
            continue
        try:
            return data.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return data.decode("utf-8", errors="replace")


def _truncate(text: str, limit: int = OUTPUT_LIMIT) -> str:
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n… Ausgabe gekürzt ({len(text)} Zeichen)."


def _resolve_path(raw) -> Path:
    value = str(raw or "").strip().strip('"')
    if not value:
        return Path.home()
    value = os.path.expandvars(os.path.expanduser(value))
    path = Path(value)
    if not path.is_absolute():
        path = Path.home() / path
    return path


def _hidden_flags() -> dict:
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {}


def _timeout_for(payload: dict) -> int:
    try:
        value = int(payload.get("timeout") or DEFAULT_TIMEOUT)
    except (TypeError, ValueError):
        value = DEFAULT_TIMEOUT
    return max(1, min(value, MAX_TIMEOUT))


def _run_process(command, cwd: str, timeout: int) -> tuple[int, str]:
    try:
        proc = subprocess.run(
            command,
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=timeout,
            **_hidden_flags(),
        )
    except subprocess.TimeoutExpired as exc:
        out = _decode(exc.stdout or b"")
        text = (out + f"\nZeitüberschreitung nach {timeout} Sekunden.").strip()
        return 124, _truncate(text)
    except FileNotFoundError as exc:
        return 127, f"Programm nicht gefunden: {exc}"
    except OSError as exc:
        return 126, f"Start nicht möglich: {exc}"
    return proc.returncode, _truncate(_decode(proc.stdout) or "")


def _is_runnable(path: Path) -> bool:
    try:
        if not path.is_file():
            return False
        if os.name == "nt":
            return path.suffix.lower() in RUNNABLE_EXTENSIONS
        return os.access(path, os.X_OK) or path.suffix.lower() in (".sh", ".py")
    except OSError:
        return False


def _list_dir(payload: dict) -> tuple[int, str]:
    path = _resolve_path(payload.get("path"))
    if not path.exists():
        return 1, f"Ordner nicht gefunden: {path}"
    if not path.is_dir():
        return 1, f"Das ist kein Ordner: {path}"
    try:
        children = sorted(path.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower()))
    except OSError as exc:
        return 1, f"Ordner kann nicht gelesen werden: {exc}"

    entries = []
    for child in children[:500]:
        try:
            is_dir = child.is_dir()
            size = None if is_dir else child.stat().st_size
        except OSError:
            is_dir = False
            size = None
        entries.append({
            "name": child.name,
            "path": str(child),
            "is_dir": is_dir,
            "size": size,
            "runnable": _is_runnable(child),
        })

    parent = str(path.parent) if path.parent != path else None
    result = {
        "path": str(path),
        "parent": parent,
        "entries": entries,
        "truncated": len(children) > 500,
    }
    return 0, json.dumps(result, ensure_ascii=False)


def _run_file(payload: dict) -> tuple[int, str]:
    path = _resolve_path(payload.get("path"))
    if not path.exists():
        return 1, f"Datei nicht gefunden: {path}"
    if not path.is_file():
        return 1, f"Das ist keine Datei: {path}"

    raw_args = str(payload.get("args") or "")
    try:
        args = shlex.split(raw_args, posix=(os.name != "nt"))
    except ValueError as exc:
        return 1, f"Argumente ungültig: {exc}"

    raw_cwd = str(payload.get("cwd") or "").strip()
    cwd_path = _resolve_path(raw_cwd) if raw_cwd else path.parent
    if not cwd_path.is_dir():
        return 1, f"Arbeitsordner nicht gefunden: {cwd_path}"

    ext = path.suffix.lower()
    if os.name == "nt":
        if ext in (".bat", ".cmd"):
            quoted = '"' + str(path) + '"'
            if args:
                quoted += " " + subprocess.list2cmdline(args)
            target = 'cmd.exe /d /s /c "' + quoted + '"'
        elif ext == ".ps1":
            target = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(path), *args]
        elif ext == ".py":
            python_exe = shutil.which("py") or shutil.which("python") or shutil.which("python3")
            if not python_exe:
                return 1, "Python wurde auf diesem Computer nicht gefunden."
            target = [python_exe, str(path), *args]
        else:
            target = [str(path), *args]
    else:
        if ext == ".py":
            python_exe = shutil.which("python3") or shutil.which("python")
            if not python_exe:
                return 1, "Python wurde auf diesem Computer nicht gefunden."
            target = [python_exe, str(path), *args]
        elif ext == ".sh":
            target = [str(path), *args] if os.access(path, os.X_OK) else ["bash", str(path), *args]
        else:
            target = [str(path), *args]

    return _run_process(target, str(cwd_path), _timeout_for(payload))


def _run_shell(payload: dict) -> tuple[int, str]:
    command = str(payload.get("command") or "").strip()
    if not command:
        return 1, "Kein Befehl angegeben."

    shell = str(payload.get("shell") or "auto").strip().lower()
    raw_cwd = str(payload.get("cwd") or "").strip()
    cwd_path = _resolve_path(raw_cwd) if raw_cwd else Path.home()
    if not cwd_path.is_dir():
        return 1, f"Arbeitsordner nicht gefunden: {cwd_path}"

    if os.name == "nt":
        if shell == "auto":
            shell = "cmd"
        if shell == "cmd":
            target = 'cmd.exe /d /s /c "' + command + '"'
        elif shell == "powershell":
            target = ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command]
        elif shell == "bash":
            bash = shutil.which("bash")
            if not bash:
                return 1, "Bash wurde nicht gefunden. Installiere z. B. Git Bash oder wähle CMD."
            target = [bash, "-lc", command]
        else:
            return 1, f"Diese Shell wird nicht unterstützt: {shell}"
    else:
        if shell in ("auto", "bash"):
            bash = shutil.which("bash") or "/bin/bash"
            target = [bash, "-lc", command] if Path(bash).exists() else ["/bin/sh", "-c", command]
        elif shell == "sh":
            target = ["/bin/sh", "-c", command]
        elif shell == "powershell":
            return 1, "PowerShell gibt es nur unter Windows."
        else:
            return 1, f"Diese Shell wird nicht unterstützt: {shell}"

    return _run_process(target, str(cwd_path), _timeout_for(payload))


def execute_command(kind: str, payload) -> tuple[int, str]:
    data = payload if isinstance(payload, dict) else {}
    if kind == "list_dir":
        return _list_dir(data)
    if kind == "run_file":
        return _run_file(data)
    if kind == "shell":
        return _run_shell(data)
    return 1, f"Unbekannter Befehlstyp: {kind}"


# ---------------------------------------------------------------------------
# backend
# ---------------------------------------------------------------------------


class AgentBackend:
    def __init__(self):
        self.config_path = data_dir() / "config.json"
        self.lock = threading.Lock()
        self.stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self.last_ok_ts: float | None = None
        self.last_poll_text: str | None = None
        self.last_error: str = ""
        self.config = self._load_config()

    # ---------- config ----------

    def _load_config(self) -> dict:
        config = {
            "supabase_url": DEFAULT_SUPABASE_URL,
            "supabase_key": DEFAULT_SUPABASE_KEY,
            "website_url": DEFAULT_WEBSITE_URL,
            "device_id": None,
            "device_token": None,
            "computer_name": None,
            "hostname": socket.gethostname(),
        }
        try:
            stored = json.loads(self.config_path.read_text(encoding="utf-8"))
            if isinstance(stored, dict):
                for key in ("website_url", "device_id", "device_token", "computer_name"):
                    if stored.get(key):
                        config[key] = stored[key]
        except (OSError, ValueError):
            pass

        env_url = os.environ.get("CONTROLLED_HOME_SUPABASE_URL")
        env_key = os.environ.get("CONTROLLED_HOME_SUPABASE_KEY")
        env_site = os.environ.get("CONTROLLED_HOME_WEBSITE_URL")
        if env_url:
            config["supabase_url"] = env_url
        if env_key:
            config["supabase_key"] = env_key
        if env_site:
            config["website_url"] = env_site
        return config

    def _save_config(self) -> None:
        with self.lock:
            stored = {
                "website_url": self.config.get("website_url") or DEFAULT_WEBSITE_URL,
                "device_id": self.config.get("device_id"),
                "device_token": self.config.get("device_token"),
                "computer_name": self.config.get("computer_name"),
            }
        try:
            self.config_path.write_text(json.dumps(stored, indent=2), encoding="utf-8")
        except OSError as exc:
            log(f"Could not save config: {exc}")

    def _client(self) -> SupabaseClient:
        return SupabaseClient(self.config["supabase_url"], self.config["supabase_key"])

    def set_website_url(self, site: str | None) -> None:
        value = (site or "").strip()
        if not value:
            return
        if not value.startswith(("http://", "https://")):
            value = "https://" + value
        with self.lock:
            self.config["website_url"] = value
        self._save_config()

    # ---------- state ----------

    def get_state(self) -> dict:
        with self.lock:
            cfg = dict(self.config)
            last_ok = self.last_ok_ts
            last_poll = self.last_poll_text
            last_error = self.last_error

        joined = bool(cfg.get("device_id") and cfg.get("device_token"))
        age = time.time() - last_ok if last_ok else None

        if not joined:
            status, status_text = "unjoined", "Nicht verbunden"
        elif last_error and (age is None or age > 15):
            status, status_text = "error", "Verbindungsfehler"
        elif age is not None and age < 15:
            status, status_text = "online", "Online"
        else:
            status, status_text = "connecting", "Verbinde …"

        device_id = cfg.get("device_id") or ""
        return {
            "joined": joined,
            "status": status,
            "status_text": status_text,
            "computer_name": cfg.get("computer_name") or cfg.get("hostname") or socket.gethostname(),
            "hostname": cfg.get("hostname") or socket.gethostname(),
            "device_short": device_id[:8],
            "last_poll": last_poll,
            "last_error": last_error,
            "website_url": cfg.get("website_url") or DEFAULT_WEBSITE_URL,
            "platform": platform_name(),
            "agent_version": AGENT_VERSION,
        }

    # ---------- pairing / leave ----------

    def claim_pairing_code(self, pairing_code: str, name: str | None = None) -> dict:
        raw = "".join(ch for ch in (pairing_code or "").upper() if ch.isalnum())
        if len(raw) < 8:
            return {"ok": False, "error": "Bitte gib den Pairing-Code von der Website ein (z. B. ABCD-EFGH)."}
        computer_name = (name or "").strip()[:80] or socket.gethostname()

        try:
            log("Pairing started")
            data = self._client().rpc(
                "agent_claim_pairing_code",
                {
                    "p_pairing_code": raw,
                    "p_hostname": socket.gethostname(),
                    "p_name": computer_name,
                    "p_platform": platform_name(),
                    "p_os_version": platform.platform()[:120],
                    "p_agent_version": AGENT_VERSION,
                },
            )
            if not isinstance(data, dict) or not data.get("device_id") or not data.get("token"):
                raise ApiError("invalid pairing response")
        except Exception as exc:  # noqa: BLE001
            log(f"Pairing failed: {exc}")
            return {"ok": False, "error": friendly_error(exc)}

        with self.lock:
            self.config["device_id"] = data["device_id"]
            self.config["device_token"] = data["token"]
            self.config["computer_name"] = data.get("name") or computer_name
            self.last_error = ""
            self.last_ok_ts = time.time()
            self.last_poll_text = None
        self._save_config()
        log(f"Paired with website as device {data['device_id']}")
        self.start_loop()
        return {"ok": True, "name": data.get("name") or computer_name}

    def disconnect(self) -> dict:
        self.stop_loop()
        with self.lock:
            self.config["device_id"] = None
            self.config["device_token"] = None
            self.last_error = ""
            self.last_ok_ts = None
            self.last_poll_text = None
        self._save_config()
        log("Device disconnected locally")
        return {"ok": True}

    def open_website(self, website_url: str | None = None) -> dict:
        site = (website_url or self.config.get("website_url") or DEFAULT_WEBSITE_URL).strip()
        if not site.startswith(("http://", "https://")):
            site = "https://" + site
        self.set_website_url(site)
        try:
            webbrowser.open(site)
            return {"ok": True}
        except Exception as exc:  # noqa: BLE001
            log(f"Could not open website: {exc}")
            return {"ok": False, "error": "Die Website konnte nicht geöffnet werden."}

    # ---------- room dashboard (same room as the website) ----------

    def _credentials(self) -> tuple[str | None, str | None]:
        with self.lock:
            return self.config.get("device_id"), self.config.get("device_token")

    def list_room_devices(self) -> dict:
        own_id, token = self._credentials()
        if not own_id or not token:
            return {"ok": False, "error": "not_joined"}
        try:
            data = self._client().rpc(
                "agent_list_room_devices",
                {"p_device_id": own_id, "p_token": token},
            )
        except Exception as exc:  # noqa: BLE001
            log(f"Room device list failed: {exc}")
            return {"ok": False, "error": friendly_error(exc)}
        devices = data.get("devices") if isinstance(data, dict) else None
        return {"ok": True, "devices": devices if isinstance(devices, list) else []}

    def list_room_commands(self, device_id: str, limit: int = 40) -> dict:
        own_id, token = self._credentials()
        if not own_id or not token or not device_id:
            return {"ok": False, "error": "not_joined"}
        try:
            data = self._client().rpc(
                "agent_list_room_commands",
                {
                    "p_device_id": own_id,
                    "p_token": token,
                    "p_target_device_id": device_id,
                    "p_limit": limit,
                },
            )
        except Exception as exc:  # noqa: BLE001
            log(f"Room command list failed: {exc}")
            return {"ok": False, "error": friendly_error(exc)}
        commands = data.get("commands") if isinstance(data, dict) else None
        return {"ok": True, "commands": commands if isinstance(commands, list) else []}

    def send_room_command(self, device_id: str, kind: str, payload: dict) -> dict:
        own_id, token = self._credentials()
        if not own_id or not token or not device_id:
            return {"ok": False, "error": "not_joined"}
        try:
            data = self._client().rpc(
                "agent_create_room_command",
                {
                    "p_device_id": own_id,
                    "p_token": token,
                    "p_target_device_id": device_id,
                    "p_kind": kind,
                    "p_payload": payload,
                },
            )
        except Exception as exc:  # noqa: BLE001
            log(f"Room command send failed: {exc}")
            return {"ok": False, "error": friendly_error(exc)}
        command_id = data.get("command_id") if isinstance(data, dict) else None
        return {"ok": True, "command_id": command_id}

    # ---------- room device management ----------

    def update_room_device(
        self,
        device_id: str,
        name: str,
        hostname: str | None = None,
        platform: str | None = None,
    ) -> dict:
        own_id, token = self._credentials()
        if not own_id or not token or not device_id:
            return {"ok": False, "error": "not_joined"}
        payload: dict = {
            "p_device_id": own_id,
            "p_token": token,
            "p_target_device_id": device_id,
            "p_name": name,
        }
        if hostname is not None:
            payload["p_hostname"] = hostname
        if platform is not None:
            payload["p_platform"] = platform
        try:
            data = self._client().rpc("agent_update_room_device", payload)
        except Exception as exc:  # noqa: BLE001
            log(f"Room device update failed: {exc}")
            return {"ok": False, "error": friendly_error(exc)}
        device = data.get("device") if isinstance(data, dict) else None
        return {"ok": True, "device": device}

    def delete_room_device(self, device_id: str) -> dict:
        own_id, token = self._credentials()
        if not own_id or not token or not device_id:
            return {"ok": False, "error": "not_joined"}
        try:
            self._client().rpc(
                "agent_delete_room_device",
                {
                    "p_device_id": own_id,
                    "p_token": token,
                    "p_target_device_id": device_id,
                },
            )
        except Exception as exc:  # noqa: BLE001
            log(f"Room device delete failed: {exc}")
            return {"ok": False, "error": friendly_error(exc)}
        return {"ok": True}

    # ---------- polling ----------

    def poll_once(self, background: bool = True) -> dict:
        with self.lock:
            cfg = dict(self.config)
        device_id = cfg.get("device_id")
        token = cfg.get("device_token")
        if not device_id or not token:
            return {"ok": False, "error": "not_joined"}

        try:
            data = self._client().rpc(
                "agent_poll",
                {
                    "p_device_id": device_id,
                    "p_token": token,
                    "p_agent_version": AGENT_VERSION,
                },
            )
        except Exception as exc:  # noqa: BLE001
            message = friendly_error(exc)
            raw = f"{getattr(exc, 'code', '') or ''} {exc}"
            if "invalid_credentials" in raw:
                log("Device is no longer connected to the website – credentials cleared")
                with self.lock:
                    self.config["device_id"] = None
                    self.config["device_token"] = None
                    self.last_error = message
                    self.last_ok_ts = None
                    self.last_poll_text = None
                self._save_config()
                self.stop_event.set()
                return {"ok": False, "error": message}
            with self.lock:
                self.last_error = message
            log(f"Poll failed: {exc}")
            return {"ok": False, "error": message}

        with self.lock:
            self.last_ok_ts = time.time()
            self.last_poll_text = datetime.now().strftime("%H:%M:%S")
            self.last_error = ""

        commands = data.get("commands") if isinstance(data, dict) else None
        if not isinstance(commands, list):
            commands = []

        results = []
        for cmd in commands:
            if not isinstance(cmd, dict) or not cmd.get("id"):
                continue
            if background:
                threading.Thread(
                    target=self.run_command,
                    args=(cmd, device_id, token),
                    name=f"cmd-{cmd.get('id')}",
                    daemon=True,
                ).start()
            else:
                results.append(self.run_command(cmd, device_id, token))

        return {"ok": True, "commands": len(commands), "results": results}

    def run_command(self, cmd: dict, device_id: str, token: str) -> dict:
        command_id = str(cmd.get("id"))
        kind = str(cmd.get("kind") or "")
        payload = cmd.get("payload") if isinstance(cmd.get("payload"), dict) else {}
        log(f"Running command {command_id} ({kind})")
        try:
            exit_code, output = execute_command(kind, payload)
        except Exception as exc:  # noqa: BLE001
            exit_code, output = 1, f"Interner Fehler: {exc}"

        try:
            self._client().rpc(
                "agent_complete",
                {
                    "p_device_id": device_id,
                    "p_token": token,
                    "p_command_id": command_id,
                    "p_exit_code": int(exit_code),
                    "p_output": output[:60000],
                },
            )
            log(f"Command {command_id} finished with exit code {exit_code}")
        except Exception as exc:  # noqa: BLE001
            log(f"Could not report command {command_id}: {exc}")
        return {"id": command_id, "kind": kind, "exit_code": exit_code, "output": output}

    # ---------- poll loop ----------

    def _poll_loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                self.poll_once(background=True)
            except Exception as exc:  # noqa: BLE001
                log(f"Poll loop error: {exc}")
            self.stop_event.wait(POLL_INTERVAL)

    def start_loop(self) -> None:
        thread = self._thread
        if thread and thread.is_alive() and not self.stop_event.is_set():
            return
        self.stop_loop()
        self.stop_event = threading.Event()
        self._thread = threading.Thread(target=self._poll_loop, name="poll", daemon=True)
        self._thread.start()

    def stop_loop(self) -> None:
        self.stop_event.set()
        thread = self._thread
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=2)
        self._thread = None


# ---------------------------------------------------------------------------
# shared helpers for the room dashboard (window and terminal)
# ---------------------------------------------------------------------------

HINT_TK_MISSING = (
    "Hinweis: tkinter ist nicht installiert. Der Agent läuft im Terminal-Modus. "
    "Für das Fenster: sudo apt install python3-tk"
)


def tkinter_available() -> bool:
    try:
        import tkinter  # noqa: F401
        return True
    except Exception:  # noqa: BLE001
        return False


def _format_clock(iso) -> str:
    if not iso:
        return ""
    try:
        stamp = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
        return stamp.astimezone().strftime("%H:%M:%S")
    except ValueError:
        return ""


def _command_summary(command: dict) -> str:
    payload = command.get("payload") if isinstance(command.get("payload"), dict) else {}
    kind = command.get("kind")
    if kind == "shell":
        return str(payload.get("command") or "")
    if kind == "run_file":
        return str(payload.get("path") or "")
    return str(payload.get("path") or "Benutzerordner")


def _command_title(command: dict) -> str:
    kind = command.get("kind")
    if kind == "shell":
        return "Befehl"
    if kind == "run_file":
        return "Datei ausführen"
    return "Ordner"


def _format_listing(output: str) -> str:
    try:
        data = json.loads(output)
    except (TypeError, ValueError):
        return output
    if not isinstance(data, dict) or not isinstance(data.get("entries"), list):
        return output
    lines = [f"Ordner: {data.get('path') or ''}"]
    entries = data.get("entries") or []
    if not entries:
        lines.append("  (leer)")
    for entry in entries[:200]:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("name") or "")
        if entry.get("is_dir"):
            name += "/"
        if entry.get("runnable"):
            name += "  (ausführbar)"
        lines.append(f"  {name}")
    if data.get("truncated"):
        lines.append("  … gekürzt")
    return "\n".join(lines)


def format_command_block(command: dict) -> str:
    status = {
        "pending": "Wartet",
        "running": "Läuft",
        "done": "Fertig",
        "failed": "Fehler",
        "expired": "Abgelaufen",
    }.get(str(command.get("status")), str(command.get("status") or ""))
    head = f"[{status}] {_command_title(command)}: {_command_summary(command)}"
    when = _format_clock(command.get("created_at"))
    if when:
        head += f"  ({when})"
    lines = [head]
    output = command.get("output")
    if output:
        if command.get("kind") == "list_dir" and command.get("status") == "done":
            lines.append(_format_listing(str(output)))
        else:
            lines.append(str(output).rstrip())
    if command.get("kind") == "shell" and command.get("exit_code") is not None:
        lines.append(f"Exit-Code {command.get('exit_code')}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# desktop window (tkinter, optional)
# ---------------------------------------------------------------------------


def run_gui(backend: AgentBackend) -> int | None:
    """Starts the Tk window. Returns None when the window cannot be created."""
    try:
        gui = AgentGui(backend)
    except Exception:  # noqa: BLE001
        log("GUI could not start:\n" + traceback.format_exc())
        return None
    try:
        gui.run()
        return 0
    except Exception:  # noqa: BLE001
        log("GUI crashed:\n" + traceback.format_exc())
        return 1
    finally:
        backend.stop_loop()


class AgentGui:
    BG = "#10151d"
    CARD = "#171e28"
    CARD_LINE = "#2b3542"
    INPUT_BG = "#111821"
    INPUT_LINE = "#3a4654"
    TEXT = "#f1f4f8"
    MUTED = "#8a96a6"
    BLUE = "#397ce8"
    BLUE_HOVER = "#4b8bf3"
    GREEN = "#61c9a4"
    RED = "#f06469"
    AMBER = "#e4bd7b"

    def __init__(self, backend: AgentBackend):
        import tkinter as tk
        from tkinter import messagebox, simpledialog

        self.tk = tk
        self.messagebox = messagebox
        self.simpledialog = simpledialog
        self.backend = backend
        self.device_action_busy = False
        self.events: queue.Queue = queue.Queue()
        self.busy = False
        self.sending = False
        self.state: dict = {}
        self.was_joined = False
        self.devices: list[dict] = []
        self.selected_device_id: str | None = None
        self.commands: list[dict] = []
        self.device_signature = None
        self.rendered_commands = None
        self.dashboard_busy = False
        self.last_dashboard_fetch = 0.0

        self.root = tk.Tk()
        self.root.title(f"{APP_NAME} {AGENT_VERSION}")
        self.root.geometry("780x760")
        self.root.minsize(680, 620)
        self.root.configure(bg=self.BG)
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self._build()
        self.refresh()
        self.root.after(120, self._drain_events)

    # ---------- widgets ----------

    def _label(self, parent, text, size=10, color=None, bold=False, **kwargs):
        return self.tk.Label(
            parent,
            text=text,
            bg=kwargs.pop("bg", self.BG),
            fg=color or self.TEXT,
            font=("Segoe UI", size, "bold" if bold else "normal"),
            anchor="w",
            justify="left",
            **kwargs,
        )

    def _entry(self, parent, font=None, center=False):
        return self.tk.Entry(
            parent,
            bg=self.INPUT_BG,
            fg=self.TEXT,
            insertbackground=self.TEXT,
            relief="solid",
            bd=1,
            highlightthickness=1,
            highlightbackground=self.INPUT_LINE,
            highlightcolor="#82adf5",
            font=font or ("Segoe UI", 11),
            justify="center" if center else "left",
        )

    def _button(self, parent, text, command, primary=False):
        return self.tk.Button(
            parent,
            text=text,
            command=command,
            bg=self.BLUE if primary else "#1c2531",
            fg="#ffffff" if primary else self.TEXT,
            activebackground=self.BLUE_HOVER if primary else "#243043",
            activeforeground="#ffffff" if primary else self.TEXT,
            relief="solid" if not primary else "flat",
            bd=1,
            font=("Segoe UI", 10, "bold"),
            cursor="hand2",
            padx=12,
            pady=8,
        )

    def _build(self):
        tk = self.tk
        outer = tk.Frame(self.root, bg=self.BG)
        outer.pack(fill="both", expand=True, padx=24, pady=18)

        # header
        header = tk.Frame(outer, bg=self.BG)
        header.pack(fill="x")
        mark = tk.Label(header, text="CH", bg=self.BLUE, fg="#ffffff", font=("Segoe UI", 10, "bold"), width=4, height=1)
        mark.pack(side="left")
        self._label(header, "controlledhome  Agent", size=13, bold=True).pack(side="left", padx=(10, 0))
        self._label(header, f"v{AGENT_VERSION}", size=9, color=self.MUTED).pack(side="right")

        # status card
        card = tk.Frame(outer, bg=self.CARD, highlightthickness=1, highlightbackground=self.CARD_LINE)
        card.pack(fill="x", pady=(14, 8))
        inner = tk.Frame(card, bg=self.CARD)
        inner.pack(fill="x", padx=12, pady=8)
        self.dot = tk.Label(inner, text="●", bg=self.CARD, fg="#788391", font=("Segoe UI", 14))
        self.dot.pack(side="left", padx=(0, 10))
        text_box = tk.Frame(inner, bg=self.CARD)
        text_box.pack(side="left", fill="x", expand=True)
        self.status_title = self._label(text_box, "Nicht verbunden", size=10, bold=True, bg=self.CARD)
        self.status_title.pack(anchor="w")
        self.status_sub = self._label(text_box, "Dieser Computer ist noch nicht mit der Website verbunden.", size=9, color=self.MUTED, bg=self.CARD, wraplength=640)
        self.status_sub.pack(anchor="w")

        # message
        self.message = self._label(outer, "", size=9, color=self.AMBER, wraplength=720)
        self.message.pack(fill="x", pady=(0, 6))

        self.body = tk.Frame(outer, bg=self.BG)
        self.body.pack(fill="both", expand=True)

        # ---------- join form ----------
        self.form = tk.Frame(self.body, bg=self.BG)
        self._label(self.form, "Pairing-Code von der Website", size=9, color="#c4ccd6", bold=True).pack(anchor="w")
        self.code_entry = self._entry(self.form, font=("Consolas", 18, "bold"), center=True)
        self.code_entry.pack(fill="x", ipady=6, pady=(4, 2))
        self.code_entry.bind("<KeyRelease>", self._format_code_entry)
        self._label(self.form, "Klicke auf der Website unter „Geräte“ oder „Funktionen“ auf „Gerät hinzufügen“ – dort erscheint der Code.", size=8, color=self.MUTED).pack(anchor="w")

        self._label(self.form, "Name dieses Computers", size=9, color="#c4ccd6", bold=True).pack(anchor="w", pady=(10, 0))
        self.name_entry = self._entry(self.form)
        self.name_entry.pack(fill="x", ipady=5, pady=(4, 0))
        saved_name = self.backend.config.get("computer_name") or socket.gethostname()
        self.name_entry.insert(0, saved_name)

        self.connect_button = self._button(self.form, "Computer verbinden", self.connect, primary=True)
        self.connect_button.pack(fill="x", pady=(12, 0))

        self.site_row = tk.Frame(self.form, bg=self.BG)
        self.site_row.pack(fill="x", pady=(10, 0))
        self._label(self.site_row, "Website-Adresse (nur für „Website öffnen“ nötig)", size=8, color=self.MUTED).pack(anchor="w")
        self.site_entry = self._entry(self.site_row, font=("Segoe UI", 9))
        self.site_entry.pack(fill="x", ipady=4, pady=(3, 0))
        self.site_entry.insert(0, self.backend.config.get("website_url") or DEFAULT_WEBSITE_URL)

        self.site_button = self._button(self.form, "Website öffnen", self.open_site)
        self.site_button.pack(fill="x", pady=(10, 0))

        # steps
        self.steps = tk.Frame(self.body, bg=self.BG)
        self._label(self.steps, "So verbindest du diesen Computer:", size=9, color="#dce4ee", bold=True).pack(anchor="w")
        for line in (
            "1. Öffne auf der Website die Kategorie „Geräte“ (oder „Funktionen“).",
            "2. Klicke auf „Gerät hinzufügen“. Die Website zeigt einen Pairing-Code (z. B. ABCD-EFGH).",
            "3. Gib den Pairing-Code hier ein und klicke auf „Computer verbinden“.",
            "4. Danach erscheint hier das Dashboard: Befehle senden und Computer steuern – auch ohne Website.",
        ):
            self._label(self.steps, line, size=9, color=self.MUTED).pack(anchor="w", pady=(2, 0))

        # ---------- joined dashboard ----------
        self.joined = tk.Frame(self.body, bg=self.BG)

        room_card = tk.Frame(self.joined, bg=self.CARD, highlightthickness=1, highlightbackground=self.CARD_LINE)
        room_card.pack(fill="x")
        room_inner = tk.Frame(room_card, bg=self.CARD)
        room_inner.pack(fill="x", padx=14, pady=10)
        self._label(room_inner, "MIT DER WEBSITE VERBUNDEN", size=8, color=self.MUTED, bold=True, bg=self.CARD).pack(anchor="w")
        self.room_label = self._label(room_inner, "—", size=19, color="#b8d2ff", bold=True, bg=self.CARD)
        self.room_label.pack(anchor="w", pady=(2, 4))
        self.computer_label = self._label(room_inner, "", size=9, color=self.MUTED, bg=self.CARD, wraplength=640)
        self.computer_label.pack(anchor="w")
        self.joined_buttons = tk.Frame(self.joined, bg=self.BG)
        self.joined_buttons.pack(fill="x", pady=(8, 8))
        self.site_button_joined = self._button(self.joined_buttons, "Website öffnen", self.open_site)
        self.site_button_joined.pack(side="left", expand=True, fill="x", padx=(0, 5))
        self.refresh_button = self._button(self.joined_buttons, "Aktualisieren", self.refresh_dashboard_now)
        self.refresh_button.pack(side="left", expand=True, fill="x", padx=5)
        self.disconnect_button = self._button(self.joined_buttons, "Trennen", self.disconnect)
        self.disconnect_button.pack(side="left", expand=True, fill="x", padx=(5, 0))

        device_card = tk.Frame(self.joined, bg=self.CARD, highlightthickness=1, highlightbackground=self.CARD_LINE)
        device_card.pack(fill="x")
        device_inner = tk.Frame(device_card, bg=self.CARD)
        device_inner.pack(fill="x", padx=14, pady=8)
        self._label(device_inner, "COMPUTER IM RAUM", size=8, color=self.MUTED, bold=True, bg=self.CARD).pack(anchor="w", pady=(0, 4))
        self.device_frame = tk.Frame(device_inner, bg=self.CARD)
        self.device_frame.pack(fill="x")
        self.device_action_row = tk.Frame(device_inner, bg=self.CARD)
        self.device_action_row.pack(fill="x", pady=(8, 0))
        self.edit_device_button = self._button(self.device_action_row, "Bearbeiten", self.edit_device)
        self.edit_device_button.pack(side="left", padx=(0, 6))
        self.delete_device_button = self._button(self.device_action_row, "Entfernen", self.delete_device)
        self.delete_device_button.pack(side="left")
        self._label(
            device_inner,
            "Computer anklicken, um ihn auszuwählen. Geräte lassen sich hier bearbeiten und entfernen; hinzufügen geht auf der Website mit dem Pairing-Code.",
            size=8,
            color=self.MUTED,
            bg=self.CARD,
        ).pack(anchor="w", pady=(4, 0))

        command_card = tk.Frame(self.joined, bg=self.CARD, highlightthickness=1, highlightbackground=self.CARD_LINE)
        command_card.pack(fill="x", pady=(8, 0))
        command_inner = tk.Frame(command_card, bg=self.CARD)
        command_inner.pack(fill="x", padx=14, pady=8)
        self._label(command_inner, "BEFEHL (SHELL)", size=8, color=self.MUTED, bold=True, bg=self.CARD).pack(anchor="w")
        command_row = tk.Frame(command_inner, bg=self.CARD)
        command_row.pack(fill="x", pady=(4, 6))
        self.cmd_entry = self._entry(command_row, font=("Consolas", 11))
        self.cmd_entry.pack(side="left", fill="x", expand=True, ipady=6, padx=(0, 8))
        self.cmd_entry.bind("<Return>", self.submit_command)
        self.send_button = self._button(command_row, "Ausführen", self.submit_command, primary=True)
        self.send_button.pack(side="right")
        folder_row = tk.Frame(command_inner, bg=self.CARD)
        folder_row.pack(fill="x")
        self.folder_entry = self._entry(folder_row, font=("Segoe UI", 9))
        self.folder_entry.pack(side="left", fill="x", expand=True, ipady=4, padx=(0, 8))
        self.folder_entry.insert(0, "")
        self.folder_button = self._button(folder_row, "Ordner anzeigen", self.submit_folder)
        self.folder_button.pack(side="right")
        self._label(command_inner, "Ordner leer lassen = Benutzerordner.", size=8, color=self.MUTED, bg=self.CARD).pack(anchor="w", pady=(3, 0))

        self._label(self.joined, "AUSGABE", size=8, color=self.MUTED, bold=True).pack(anchor="w", pady=(10, 3))
        output_frame = tk.Frame(self.joined, bg=self.CARD, highlightthickness=1, highlightbackground=self.CARD_LINE)
        output_frame.pack(fill="both", expand=True)
        scrollbar = tk.Scrollbar(output_frame)
        scrollbar.pack(side="right", fill="y")
        self.output = tk.Text(
            output_frame,
            bg=self.INPUT_BG,
            fg=self.TEXT,
            font=("Consolas", 9),
            wrap="word",
            relief="flat",
            bd=0,
            padx=10,
            pady=8,
            height=12,
            state="disabled",
            yscrollcommand=scrollbar.set,
        )
        self.output.pack(side="left", fill="both", expand=True)
        scrollbar.configure(command=self.output.yview)

        # meta footer
        footer = tk.Frame(outer, bg=self.BG)
        footer.pack(side="bottom", fill="x", pady=(8, 0))
        self.meta_left = self._label(footer, "", size=8, color="#6f7c8c")
        self.meta_left.pack(side="left")
        self.meta_right = self._label(footer, "", size=8, color="#6f7c8c")
        self.meta_right.pack(side="right")

    # ---------- helpers ----------

    def _format_code_entry(self, _event=None):
        current = self.code_entry.get()
        raw = "".join(ch for ch in current.upper() if ch.isalnum())[:8]
        formatted = "-".join(raw[i:i + 4] for i in range(0, len(raw), 4))
        if formatted != current:
            self.code_entry.delete(0, "end")
            self.code_entry.insert(0, formatted)

    def show_message(self, text: str, ok: bool = False):
        self.message.configure(text=text or "", fg=self.GREEN if ok else self.AMBER)

    def _post(self, callback):
        self.events.put(callback)

    def _drain_events(self):
        try:
            while True:
                callback = self.events.get_nowait()
                try:
                    callback()
                except Exception:  # noqa: BLE001
                    log("UI callback error:\n" + traceback.format_exc())
        except queue.Empty:
            pass
        self.root.after(120, self._drain_events)

    def _reset_dashboard(self):
        self.devices = []
        self.selected_device_id = None
        self.commands = []
        self.device_signature = None
        self.rendered_commands = None
        self.last_dashboard_fetch = 0.0

    # ---------- actions ----------

    def connect(self):
        if self.busy:
            return
        code = self.code_entry.get().strip()
        name = self.name_entry.get().strip()
        if not code:
            self.show_message("Bitte gib den Pairing-Code von der Website ein.")
            return
        site = self.site_entry.get().strip()
        if site:
            self.backend.set_website_url(site)
        self.busy = True
        self.show_message("")
        self.connect_button.configure(state="disabled", text="Verbinde …")

        def work():
            result = self.backend.claim_pairing_code(code, name)
            self._post(lambda: self.after_connect(result))

        threading.Thread(target=work, name="pair", daemon=True).start()

    def after_connect(self, result: dict):
        self.busy = False
        self.connect_button.configure(state="normal", text="Computer verbinden")
        if result.get("ok"):
            self.code_entry.delete(0, "end")
            self._reset_dashboard()
            self.show_message(
                f"{result.get('name') or 'Computer'} ist jetzt mit der Website verbunden. Das Dashboard ist bereit – du kannst Befehle senden.",
                ok=True,
            )
        else:
            self.show_message(result.get("error") or "Verbindung fehlgeschlagen.")
        self.refresh()

    def open_site(self):
        site = self.site_entry.get().strip() if self.site_entry.winfo_ismapped() else ""
        result = self.backend.open_website(site or None)
        if not result.get("ok"):
            self.show_message(result.get("error") or "Die Website konnte nicht geöffnet werden.")

    def disconnect(self):
        if not self.messagebox.askyesno(APP_NAME, "Verbindung zur Website trennen?\nAuf der Website erscheint dieser Computer danach als offline."):
            return
        self.backend.disconnect()
        self._reset_dashboard()
        self.show_message("Verbindung getrennt. Du kannst dich jederzeit mit einem neuen Pairing-Code wieder verbinden.", ok=True)
        self.refresh()

    def refresh_dashboard_now(self):
        self.last_dashboard_fetch = 0.0
        self._tick_dashboard()

    # ---------- dashboard data ----------

    def _tick_dashboard(self):
        if not self.state.get("joined") or self.dashboard_busy:
            return
        now = time.monotonic()
        if now - self.last_dashboard_fetch < POLL_INTERVAL:
            return
        self.last_dashboard_fetch = now
        self.dashboard_busy = True
        selected = self.selected_device_id
        backend = self.backend

        def work():
            devices_res = backend.list_room_devices()
            devices = devices_res.get("devices") if devices_res.get("ok") else []
            if not isinstance(devices, list):
                devices = []
            next_selected = selected
            if not any(str(device.get("id")) == next_selected for device in devices):
                next_selected = str(devices[0].get("id")) if devices else None
            commands = []
            if next_selected:
                cmds_res = backend.list_room_commands(next_selected)
                if cmds_res.get("ok"):
                    commands = cmds_res.get("commands") or []
            self._post(lambda: self._apply_dashboard(devices, next_selected, commands))

        threading.Thread(target=work, name="dashboard", daemon=True).start()

    def _apply_dashboard(self, devices, selected_id, commands):
        self.dashboard_busy = False
        if not self.backend.get_state().get("joined"):
            return
        self.devices = devices
        self.selected_device_id = selected_id
        self.commands = commands
        self._render_devices()
        self._render_commands()

    def _render_devices(self):
        signature = (
            tuple((str(d.get("id")), d.get("name"), d.get("platform"), bool(d.get("online"))) for d in self.devices),
            self.selected_device_id,
            str(self.backend.config.get("device_id") or ""),
        )
        if signature == self.device_signature:
            return
        self.device_signature = signature
        for child in self.device_frame.winfo_children():
            child.destroy()
        if not self.devices:
            self._label(
                self.device_frame,
                "Noch keine Computer verbunden. Klicke auf der Website auf „Gerät hinzufügen“ und gib den Pairing-Code im Agenten auf einem Computer ein.",
                size=9,
                color=self.MUTED,
                bg=self.CARD,
                wraplength=640,
            ).pack(anchor="w")
            return
        own_id = str(self.backend.config.get("device_id") or "")
        for device in self.devices:
            device_id = str(device.get("id"))
            online = bool(device.get("online"))
            selected = device_id == self.selected_device_id
            name = str(device.get("name") or "Computer")
            if device_id == own_id:
                name += " (dieser PC)"
            text = f"{'●' if online else '○'} {name} · {'online' if online else 'offline'}"
            button = self._button(
                self.device_frame,
                text,
                lambda value=device_id: self.select_device(value),
            )
            if selected:
                button.configure(bg=self.BLUE, fg="#ffffff")
            button.pack(side="left", padx=(0, 6), pady=2)

    def select_device(self, device_id: str):
        if device_id == self.selected_device_id:
            return
        self.selected_device_id = device_id
        self.commands = []
        self.rendered_commands = None
        self.device_signature = None
        self.last_dashboard_fetch = 0.0
        self._render_devices()
        self._render_commands()
        self._tick_dashboard()

    # ---------- device management ----------

    def _run_device_action(self, label: str, work, done: str) -> None:
        if self.device_action_busy:
            return
        self.device_action_busy = True
        for button in (self.edit_device_button, self.delete_device_button):
            button.configure(state="disabled")
        self.show_message(label)

        def runner():
            try:
                result = work()
            except Exception as exc:  # noqa: BLE001
                result = {"ok": False, "error": str(exc)}
            self._post(lambda: self._after_device_action(result, done))

        threading.Thread(target=runner, name="device-action", daemon=True).start()

    def _after_device_action(self, result: dict, done: str) -> None:
        self.device_action_busy = False
        for button in (self.edit_device_button, self.delete_device_button):
            button.configure(state="normal")
        if not result.get("ok"):
            self.show_message(result.get("error") or "Die Aktion ist gerade nicht möglich.")
            return
        self.show_message(done, ok=True)
        if not self.backend.get_state().get("joined"):
            self._reset_dashboard()
            return
        self.last_dashboard_fetch = 0.0
        self.device_signature = None
        self._tick_dashboard()

    def edit_device(self):
        device = self.selected_device()
        if not device:
            self.show_message("Kein Computer ausgewählt.")
            return
        device_id = str(device.get("id"))
        new_name = self.simpledialog.askstring(
            APP_NAME,
            "Neuer Name für diesen Computer:",
            initialvalue=str(device.get("name") or ""),
            parent=self.root,
        )
        if new_name is None:
            return
        new_name = new_name.strip()
        if not new_name:
            self.show_message("Bitte gib einen Namen ein.")
            return
        self._run_device_action(
            "Computer wird gespeichert …",
            lambda: self.backend.update_room_device(device_id, new_name),
            "Computer wurde gespeichert.",
        )

    def delete_device(self):
        device = self.selected_device()
        if not device:
            self.show_message("Kein Computer ausgewählt.")
            return
        device_id = str(device.get("id"))
        own = device_id == str(self.backend.config.get("device_id") or "")
        question = f"Computer „{device.get('name')}“ aus dem Raum entfernen?"
        if own:
            question += "\n\nAchtung: Das ist dieser Computer. Danach trennt sich der Agent und du musst ihn neu mit einem Pairing-Code von der Website verbinden."
        if not self.messagebox.askyesno(APP_NAME, question):
            return

        def work():
            result = self.backend.delete_room_device(device_id)
            if result.get("ok") and own:
                self.backend.disconnect()
            return result

        self._run_device_action("Computer wird entfernt …", work, "Computer wurde entfernt.")

    def _render_commands(self):
        if self.commands == self.rendered_commands:
            return
        at_bottom = self.output.yview()[1] >= 0.999
        self.rendered_commands = list(self.commands)
        if not self.commands:
            text = "Noch keine Befehle. Gib oben einen Befehl ein oder zeige einen Ordner an."
        else:
            chunks = [format_command_block(command) for command in reversed(self.commands)]
            text = "\n\n".join(chunks)
        self.output.configure(state="normal")
        self.output.delete("1.0", "end")
        self.output.insert("1.0", text)
        self.output.configure(state="disabled")
        if at_bottom:
            self.output.see("end")

    def selected_device(self) -> dict | None:
        for device in self.devices:
            if str(device.get("id")) == self.selected_device_id:
                return device
        return None

    def submit_command(self, _event=None):
        text = self.cmd_entry.get().strip()
        if not text:
            self.show_message("Bitte gib einen Befehl ein.")
            return
        if self._send("shell", {"command": text, "shell": "auto", "cwd": ""}):
            self.cmd_entry.delete(0, "end")

    def submit_folder(self):
        path = self.folder_entry.get().strip()
        self._send("list_dir", {"path": path})

    def _send(self, kind: str, payload: dict) -> bool:
        if self.sending:
            return False
        device = self.selected_device()
        if not device:
            self.show_message("Kein Computer ausgewählt.")
            return False
        if not device.get("online"):
            self.show_message("Dieser Computer ist offline. Befehle werden ausgeführt, sobald der Agent wieder läuft.")
            return False
        self.sending = True
        self.send_button.configure(state="disabled", text="Sende …")
        self.folder_button.configure(state="disabled")
        backend = self.backend
        device_id = str(device.get("id"))

        def work():
            result = backend.send_room_command(device_id, kind, payload)
            self._post(lambda: self._after_send(result))

        threading.Thread(target=work, name="send", daemon=True).start()
        return True

    def _after_send(self, result: dict):
        self.sending = False
        self.send_button.configure(state="normal", text="Ausführen")
        self.folder_button.configure(state="normal")
        if result.get("ok"):
            self.show_message("Befehl gesendet. Die Ausgabe erscheint gleich unten.", ok=True)
            self.last_dashboard_fetch = 0.0
            self.root.after(400, self._tick_dashboard)
        else:
            self.show_message(result.get("error") or "Der Befehl konnte nicht gesendet werden.")

    # ---------- refresh ----------

    def refresh(self):
        state = self.backend.get_state()
        self.state = state
        joined = bool(state.get("joined"))
        previous_joined = self.was_joined
        self.was_joined = joined
        if previous_joined and not joined and state.get("last_error"):
            self.show_message(state.get("last_error") or "")

        status = state.get("status")
        dot_color = {"online": self.GREEN, "connecting": self.AMBER, "error": self.RED}.get(status, "#788391")
        self.dot.configure(fg=dot_color)
        self.status_title.configure(text=state.get("status_text") or "")
        if status == "online":
            sub = f"{state.get('computer_name')} ist mit der Website verbunden."
        elif status == "error":
            sub = state.get("last_error") or "Verbindung gestört."
        elif status == "connecting":
            sub = "Verbinde mit der Website …"
        else:
            sub = "Dieser Computer ist noch nicht mit der Website verbunden."
        self.status_sub.configure(text=sub)

        if joined:
            if self.form.winfo_manager():
                self.form.pack_forget()
            if self.steps.winfo_manager():
                self.steps.pack_forget()
            if not self.joined.winfo_manager():
                self.joined.pack(fill="both", expand=True)
            self.room_label.configure(text=state.get("computer_name") or "—")
            self.computer_label.configure(
                text=f"Mit der Website verbunden · Gerät {state.get('device_short')}"
            )
            self.site_entry.delete(0, "end")
            self.site_entry.insert(0, state.get("website_url") or DEFAULT_WEBSITE_URL)
            self._tick_dashboard()
        else:
            if self.joined.winfo_manager():
                self.joined.pack_forget()
            if not self.form.winfo_manager():
                self.form.pack(fill="x")
            if not self.steps.winfo_manager():
                self.steps.pack(fill="x", pady=(12, 0))

        self.meta_left.configure(
            text=f"Gerät {state.get('device_short')}" if joined else ""
        )
        self.meta_right.configure(
            text=f"Letzte Abfrage {state.get('last_poll')}" if state.get("last_poll") else ""
        )
        self.root.after(500, self.refresh)

    # ---------- lifecycle ----------

    def run(self):
        log("Starting GUI")
        self.root.mainloop()
        log("GUI closed")

    def on_close(self):
        try:
            self.backend.stop_loop()
        finally:
            self.root.destroy()


# ---------------------------------------------------------------------------
# terminal dashboard (no tkinter needed)
# ---------------------------------------------------------------------------


def print_console_devices(devices: list, selected_id: str | None, own_id: str) -> None:
    if not devices:
        return
    for index, device in enumerate(devices, 1):
        device_id = str(device.get("id"))
        marker = "*" if device_id == selected_id else " "
        online = "online" if device.get("online") else "offline"
        suffix = " (dieser PC)" if device_id == own_id else ""
        print(f" {marker} [{index}] {device.get('name')}{suffix} · {device.get('platform')} · {online}")


def _wait_for_command(backend: AgentBackend, device_id: str, command_id, timeout: float = 35.0) -> dict | None:
    if not command_id:
        return None
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        res = backend.list_room_commands(device_id, limit=10)
        if res.get("ok"):
            for command in res.get("commands") or []:
                if str(command.get("id")) == str(command_id):
                    last = command
                    if command.get("status") not in ("pending", "running"):
                        return command
                    break
        time.sleep(0.8)
    return last


def run_console_dashboard(backend: AgentBackend) -> str:
    """Terminal dashboard for the joined room. Returns 'left' or 'quit'."""
    selected_id: str | None = None
    help_line = (
        "Nummer = Computer wählen · <Text> = Shell-Befehl · ordner [Pfad] · verlauf · "
        "umbenennen <Name> · entfernen · website · trennen · beenden"
    )
    while True:
        devices_res = backend.list_room_devices()
        devices = devices_res.get("devices") if devices_res.get("ok") else []
        if not isinstance(devices, list):
            devices = []
        if not any(str(device.get("id")) == selected_id for device in devices):
            selected_id = str(devices[0].get("id")) if devices else None
        state = backend.get_state()
        print("\n" + "=" * 64)
        print(f"{state.get('computer_name')} · {state.get('status_text')}")
        if not state.get("joined"):
            if state.get("last_error"):
                print(state.get("last_error"))
            return "left"
        if not devices_res.get("ok"):
            print("Fehler:", devices_res.get("error"))
        print_console_devices(devices, selected_id, str(backend.config.get("device_id") or ""))
        if not devices:
            print("Noch keine Computer verbunden. Klicke auf der Website auf „Gerät hinzufügen“ und gib den Pairing-Code im Agenten auf einem Computer ein.")
        print(help_line)
        try:
            line = input("> ").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            return "quit"

        if not line:
            continue
        lower = line.lower()
        if lower in ("ende", "beenden", "quit", "exit"):
            return "quit"
        if lower in ("trennen", "leave"):
            backend.disconnect()
            return "left"
        if lower in ("hilfe", "help", "?"):
            print(help_line)
            continue
        if lower in ("website", "open"):
            res = backend.open_website()
            if not res.get("ok"):
                print("Fehler:", res.get("error") or "Website konnte nicht geöffnet werden.")
            continue
        if lower in ("verlauf", "hist", "history"):
            if not selected_id:
                print("Kein Computer ausgewählt.")
                continue
            res = backend.list_room_commands(selected_id)
            if not res.get("ok"):
                print("Fehler:", res.get("error"))
                continue
            commands = res.get("commands") or []
            if not commands:
                print("Noch keine Befehle.")
                continue
            for command in reversed(commands[:10]):
                print("-" * 64)
                print(format_command_block(command))
            continue
        if lower.isdigit():
            number = int(lower)
            if 1 <= number <= len(devices):
                selected_id = str(devices[number - 1].get("id"))
                print("Ausgewählt:", devices[number - 1].get("name"))
            else:
                print("Diese Nummer gibt es nicht.")
            continue
        if lower.startswith(("umbenennen ", "rename ", "name ")):
            if not selected_id:
                print("Kein Computer ausgewählt.")
                continue
            new_name = line.split(" ", 1)[1].strip()
            if not new_name:
                print("Bitte gib einen Namen an: umbenennen NeuerName")
                continue
            res = backend.update_room_device(selected_id, new_name)
            print("Computer wurde umbenannt." if res.get("ok") else f"Fehler: {res.get('error')}")
            continue
        if lower in ("entfernen", "löschen", "loeschen", "delete", "remove"):
            if not selected_id:
                print("Kein Computer ausgewählt.")
                continue
            current = next((item for item in devices if str(item.get("id")) == selected_id), None)
            name = current.get("name") if current else "Computer"
            own = selected_id == str(backend.config.get("device_id") or "")
            extra = " (dieser PC – der Agent trennt sich danach)" if own else ""
            try:
                confirm = input(f"Computer „{name}“{extra} wirklich entfernen? (j/n): ").strip().lower()
            except (EOFError, KeyboardInterrupt):
                print()
                return "quit"
            if confirm not in ("j", "ja", "y", "yes"):
                continue
            res = backend.delete_room_device(selected_id)
            if not res.get("ok"):
                print("Fehler:", res.get("error"))
                continue
            print("Computer wurde entfernt.")
            if own:
                backend.disconnect()
                return "left"
            selected_id = None
            continue
        if not selected_id:
            print("Kein Computer im Raum ausgewählt.")
            continue

        if lower == "ordner" or lower.startswith("ordner "):
            path = line[len("ordner"):].strip()
            kind, payload = "list_dir", {"path": path}
        else:
            command = line
            for prefix in ("cmd ", "sh ", "shell "):
                if lower.startswith(prefix):
                    command = line[len(prefix):].strip()
                    break
            if not command:
                print("Kein Befehl angegeben.")
                continue
            kind, payload = "shell", {"command": command, "shell": "auto", "cwd": ""}

        device = next((item for item in devices if str(item.get("id")) == selected_id), None)
        device_name = device.get("name") if device else "Computer"
        if device and not device.get("online"):
            print("Hinweis: Dieser Computer ist offline. Der Befehl läuft, sobald der Agent wieder verbunden ist.")
        res = backend.send_room_command(selected_id, kind, payload)
        if not res.get("ok"):
            print("Fehler:", res.get("error"))
            continue
        print(f"Befehl an {device_name} gesendet. Warte auf Ergebnis …")
        result = _wait_for_command(backend, selected_id, res.get("command_id"))
        if result is None:
            print("Noch kein Ergebnis. Mit 'verlauf' später prüfen.")
        elif result.get("status") in ("pending", "running"):
            print("Läuft noch. Mit 'verlauf' später prüfen.")
        else:
            print(format_command_block(result))


def run_console(backend: AgentBackend) -> int:
    interactive = bool(sys.stdin and sys.stdin.isatty())
    print(f"{APP_NAME} {AGENT_VERSION} – Terminal-Modus")
    try:
        if not interactive:
            if not backend.get_state()["joined"]:
                print("Nicht verbunden. Starte mit: python3 controlled_home_agent.py --pair CODE --name NAME")
                return 1
            backend.start_loop()
            print("Verbunden. Der Agent läuft im Hintergrund. Mit Strg+C beenden.")
            while True:
                time.sleep(3600)
        while True:
            state = backend.get_state()
            if not state["joined"]:
                try:
                    code = input("Pairing-Code von der Website (leer = beenden): ").strip()
                except (EOFError, KeyboardInterrupt):
                    print()
                    return 0
                if not code:
                    return 0
                default_name = state.get("computer_name") or socket.gethostname()
                try:
                    name = input(f"Name dieses Computers [{default_name}]: ").strip() or default_name
                except (EOFError, KeyboardInterrupt):
                    print()
                    return 0
                result = backend.claim_pairing_code(code, name)
                if not result.get("ok"):
                    print("Fehler:", result.get("error"))
                    continue
                print(f"{result.get('name') or name} ist jetzt mit der Website verbunden.")
            outcome = run_console_dashboard(backend)
            if outcome != "left":
                return 0
            state = backend.get_state()
            print((state.get("last_error") or "Verbindung getrennt.") + "\n")
    except KeyboardInterrupt:
        print()
        return 0
    finally:
        backend.stop_loop()


# ---------------------------------------------------------------------------
# entry point
# ---------------------------------------------------------------------------


def _log_uncaught(exc_type, exc_value, exc_tb):
    log("Uncaught error:\n" + "".join(traceback.format_exception(exc_type, exc_value, exc_tb)))


def main() -> int:
    sys.excepthook = _log_uncaught
    threading.excepthook = lambda args: _log_uncaught(args.exc_type, args.exc_value, args.exc_traceback)

    args = sys.argv[1:]
    try:
        if "--selftest" in args:
            backend = AgentBackend()
            emit(backend.get_state())
            return 0

        if "--pair" in args:
            backend = AgentBackend()
            index = args.index("--pair")
            code = args[index + 1] if len(args) > index + 1 else ""
            name = None
            if "--name" in args:
                name_index = args.index("--name")
                name = args[name_index + 1] if len(args) > name_index + 1 else None
            result = backend.claim_pairing_code(code, name)
            emit({"result": result, "state": backend.get_state()})
            backend.stop_loop()
            return 0 if result.get("ok") else 1

        if "--poll-once" in args:
            backend = AgentBackend()
            result = backend.poll_once(background=False)
            emit({"result": result, "state": backend.get_state()})
            return 0 if result.get("ok") else 1

        if "--disconnect" in args:
            backend = AgentBackend()
            emit(backend.disconnect())
            return 0

        backend = AgentBackend()
        if backend.get_state()["joined"]:
            backend.start_loop()

        if "--console" in args:
            return run_console(backend)
        if not tkinter_available():
            log("tkinter not available – starting terminal mode")
            print(HINT_TK_MISSING)
            return run_console(backend)
        gui_result = run_gui(backend)
        if gui_result is None:
            print(HINT_TK_MISSING)
            return run_console(backend)
        return gui_result
    except Exception:  # noqa: BLE001
        log("Fatal error:\n" + traceback.format_exc())
        return 1


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""
server.py — Servidor local para qa-metricas.html con puente de ejecución para
runner/pytest_history_oev.sh y acceso local a carpetas/archivos por ruta explícita.
Sin dependencias externas (solo biblioteca estándar de Python 3).

Uso:
  python3 server.py
  python3 server.py --port 8080 --script ./runner/pytest_history_oev.sh
"""

import argparse
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

APP_DIR = os.path.dirname(os.path.abspath(__file__))

CONFIG_PATH = os.path.join(APP_DIR, "config.json")
CONFIG_LOCAL_PATH = os.path.join(APP_DIR, "config.local.json")
# Lo propio de cada equipo: va en config.local.json, que git ignora. El resto, en config.json, es de todos.
CONFIG_LOCAL_KEYS = ("RUTAS_DEFECTO", "REPORT_PREFS", "ACTUALIZAR_AL_TERMINAR")
_config_lock = threading.Lock()


def _read_json_file(path):
    """Objeto JSON de un archivo ({} si no existe). Lanza ValueError si no es válido."""
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    except ValueError as e:
        raise ValueError(f"{os.path.basename(path)} no es un JSON válido: {e}") from e
    if not isinstance(data, dict):
        raise ValueError(f"{os.path.basename(path)} debe contener un objeto JSON")
    return data


def _write_json_file(path, data):
    fd, tmp_path = tempfile.mkstemp(prefix=".qa_cfg_", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise


def read_config():
    """config.json con lo de config.local.json encima."""
    with _config_lock:
        shared = _read_json_file(CONFIG_PATH)
        if not shared:
            raise ValueError("No se encontró config.json o está vacío")
        return {**shared, **_read_json_file(CONFIG_LOCAL_PATH)}


def write_config(cfg):
    """
    Reparte la configuración completa entre config.local.json (CONFIG_LOCAL_KEYS) y config.json. Solo escribe
    el archivo que cambia: guardar la ruta o las preferencias no toca el que está en git.
    """
    if not isinstance(cfg, dict) or not any(k not in CONFIG_LOCAL_KEYS for k in cfg):
        raise ValueError("Configuración incompleta: no se guardó nada")
    shared = {k: v for k, v in cfg.items() if k not in CONFIG_LOCAL_KEYS}
    with _config_lock:
        prev_local = _read_json_file(CONFIG_LOCAL_PATH)
        local = {**prev_local, **{k: cfg[k] for k in CONFIG_LOCAL_KEYS if k in cfg}}
        # Primero el local: si falla, config.json conserva las claves que aún tuviera de antes
        if local != prev_local:
            _write_json_file(CONFIG_LOCAL_PATH, local)
        if shared != _read_json_file(CONFIG_PATH):
            _write_json_file(CONFIG_PATH, shared)


def _strip_outer_quotes(raw):
    s = str(raw or "").strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in ("'", '"'):
        return s[1:-1].strip()
    return s


def resolve_dir_path(raw_path):
    cleaned = _strip_outer_quotes(raw_path)
    if not cleaned:
        return ""
    expanded = os.path.expanduser(cleaned)
    if os.path.isabs(expanded):
        return os.path.abspath(expanded)

    candidates = [
        os.path.abspath(os.path.join(APP_DIR, expanded)),
        os.path.abspath(os.path.join(APP_DIR, "..", expanded)),
        os.path.abspath(expanded),
    ]

    for cand in candidates:
        if os.path.isdir(cand):
            return cand
    return candidates[-1]


def _normalize_rel_path(raw):
    s = _strip_outer_quotes(raw).replace("\\", "/")
    while s.startswith("./"):
        s = s[2:]
    return s.lstrip("/")


def read_git_commits(raw_path, branch=""):
    """Obtiene rama y lista cronológica (--reverse --first-parent) de commits desde .git."""
    resolved = resolve_dir_path(raw_path)
    if not resolved or not os.path.isdir(resolved):
        return {
            "ok": False,
            "isGitRepo": False,
            "error": f"La carpeta no existe: {raw_path}",
            "commits": [],
            "branch": "",
            "currentBranch": "",
            "branches": [],
        }

    if not shutil.which("git"):
        return {
            "ok": True,
            "isGitRepo": False,
            "error": "git no está instalado.",
            "commits": [],
            "branch": "",
            "currentBranch": "",
            "branches": [],
        }

    try:
        top_proc = subprocess.run(
            ["git", "-C", resolved, "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
        )
        if top_proc.returncode != 0:
            return {
                "ok": True,
                "isGitRepo": False,
                "repoRoot": "",
                "branch": "",
                "currentBranch": "",
                "branches": [],
                "commits": [],
            }
        repo_root = top_proc.stdout.strip()

        cur_proc = subprocess.run(
            ["git", "-C", repo_root, "symbolic-ref", "-q", "--short", "HEAD"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
        current_branch = cur_proc.stdout.strip() if cur_proc.returncode == 0 else ""

        br_proc = subprocess.run(
            ["git", "-C", repo_root, "for-each-ref", "--format=%(refname:short)", "refs/heads"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=10,
        )
        branches = [b.strip() for b in br_proc.stdout.splitlines() if b.strip()] if br_proc.returncode == 0 else []

        req_branch = _strip_outer_quotes(branch)
        candidates = []
        if req_branch:
            candidates.append(req_branch)
        for preferred in ("main", "master"):
            if preferred in branches:
                candidates.append(preferred)
        if current_branch:
            candidates.append(current_branch)
        candidates.extend(branches)
        candidates.append("HEAD")

        target_ref = ""
        seen = set()
        for cand in candidates:
            if not cand or cand in seen:
                continue
            seen.add(cand)
            chk = subprocess.run(
                ["git", "-C", repo_root, "rev-parse", "--verify", "-q", f"{cand}^{{commit}}"],
                capture_output=True,
                text=True,
                timeout=10,
            )
            if chk.returncode == 0:
                target_ref = cand
                break

        if not target_ref:
            return {
                "ok": True,
                "isGitRepo": True,
                "repoRoot": repo_root,
                "branch": current_branch or req_branch,
                "currentBranch": current_branch,
                "branches": branches,
                "commits": [],
            }

        log_proc = subprocess.run(
            [
                "git", "-C", repo_root, "log",
                "--reverse", "--first-parent",
                "--format=%H%x1f%cI%x1f%an%x1f%s",
                target_ref,
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
        commits = []
        if log_proc.returncode == 0:
            for line in log_proc.stdout.splitlines():
                if not line.strip():
                    continue
                parts = line.split("\x1f", 3)
                if not parts[0].strip():
                    continue
                sha = parts[0].strip()
                fecha_iso = parts[1].strip() if len(parts) > 1 else ""
                autor = parts[2].strip() if len(parts) > 2 else ""
                asunto = parts[3].strip() if len(parts) > 3 else ""
                commits.append({
                    "hash": sha,
                    "shortHash": sha[:7],
                    "fecha": fecha_iso[:19].replace("T", " ") if fecha_iso else "",
                    "autor": autor,
                    "asunto": asunto,
                })

        return {
            "ok": True,
            "isGitRepo": True,
            "repoRoot": repo_root,
            "branch": target_ref,
            "currentBranch": current_branch,
            "branches": branches,
            "commits": commits,
        }
    except Exception as e:
        return {
            "ok": True,
            "isGitRepo": False,
            "error": str(e),
            "repoRoot": "",
            "branch": "",
            "currentBranch": "",
            "branches": [],
            "commits": [],
        }


def pick_directory_native(initial_dir=""):
    """Abre un selector nativo de carpetas. Devuelve (available, path, cancelled)."""
    init_dir = _strip_outer_quotes(initial_dir)
    if init_dir:
        init_dir = os.path.abspath(os.path.expanduser(init_dir))
    if not init_dir or not os.path.isdir(init_dir):
        init_dir = os.path.expanduser("~")

    # 1) Linux: zenity / kdialog
    if sys.platform.startswith("linux") and (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        if shutil.which("zenity"):
            try:
                cmd = [
                    "zenity", "--file-selection", "--directory",
                    "--title=Seleccionar carpeta del proyecto",
                    f"--filename={init_dir.rstrip(os.sep) + os.sep}",
                ]
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
                if proc.returncode == 0:
                    return True, proc.stdout.strip(), False
                if proc.returncode == 1:
                    return True, "", True
            except Exception:
                pass
        if shutil.which("kdialog"):
            try:
                cmd = ["kdialog", "--getexistingdirectory", init_dir, "--title", "Seleccionar carpeta del proyecto"]
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
                if proc.returncode == 0:
                    return True, proc.stdout.strip(), False
                if proc.returncode == 1:
                    return True, "", True
            except Exception:
                pass

    # 2) macOS: osascript
    if sys.platform == "darwin":
        try:
            script = 'POSIX path of (choose folder with prompt "Seleccionar carpeta del proyecto")'
            proc = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=300)
            if proc.returncode == 0:
                return True, proc.stdout.strip().rstrip("/"), False
            if proc.returncode == 1:
                return True, "", True
        except Exception:
            pass

    # 3) Respaldo multiplataforma: tkinter en subproceso (seguro con hilos)
    tk_code = (
        "import sys, tkinter as tk\n"
        "from tkinter import filedialog\n"
        "root = tk.Tk()\n"
        "root.withdraw()\n"
        "try:\n"
        "    root.attributes('-topmost', True)\n"
        "except Exception:\n"
        "    pass\n"
        "p = filedialog.askdirectory(initialdir=sys.argv[1] or None, title='Seleccionar carpeta del proyecto')\n"
        "root.destroy()\n"
        "print('SELECTED:' + p if p else 'CANCELLED')\n"
    )
    try:
        proc = subprocess.run(
            [sys.executable, "-c", tk_code, init_dir],
            capture_output=True,
            text=True,
            timeout=300,
        )
        if proc.returncode == 0:
            for line in reversed(proc.stdout.splitlines()):
                if line.startswith("SELECTED:"):
                    return True, line[len("SELECTED:"):].strip(), False
                if line.strip() == "CANCELLED":
                    return True, "", True
    except Exception:
        pass

    return False, "", False


PROGRESS_RE = re.compile(r"^>> Progreso: (\d+)/(\d+)\s*$")


class RunnerManager:
    def __init__(self, script_path):
        self.script_path = script_path
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.proc = None
        self.running = False
        self.run_id = 0
        self.command_str = ""
        self.logs = []
        self.exit_code = None
        # Corridas anteriores recientes: run_id → {logs, exit_code, meta, command}, para que la
        # consola termine de leer (o reproduzca) una corrida aunque la cola ya haya lanzado la siguiente.
        self.history = {}
        # Cola de corridas: al terminar una, se lanza la siguiente salvo que el usuario la detuviera.
        self.current_meta = {}
        self.progress = None   # {"done": n, "total": m} según ">> Progreso: n/m" del script
        self.queue = []
        self.queue_seq = 0
        self.queue_paused = False
        self.stop_requested = False

    def status(self):
        with self.lock:
            return {
                "ok": True,
                "running": self.running,
                "runId": self.run_id,
                "exitCode": self.exit_code,
                "command": self.command_str,
                "current": dict(self.current_meta) if self.running else None,
                "progress": dict(self.progress) if self.running and self.progress else None,
                "runs": self._recent_runs_locked(),
                "queue": [self._queue_view(item) for item in self.queue],
                "queuePaused": self.queue_paused,
                "scriptFound": os.path.isfile(self.script_path),
                "scriptPath": self.script_path,
                "logCount": len(self.logs),
            }

    def start(self, payload):
        built = self._build_run(payload)
        if not built[0]:
            return built
        _, argv, env = built
        with self.lock:
            if self.running:
                return False, "Ya hay una ejecución en curso."
            return self._launch_locked(argv, env, self._meta_of(payload), "No se pudo iniciar el proceso")

    def command_for(self, payload):
        """(True, comando) tal como se lanzaría el payload, o (False, mensaje). No ejecuta nada."""
        built = self._build_run(payload)
        if not built[0]:
            return built
        return True, " ".join(shlex.quote(a) for a in built[1])

    def enqueue(self, payload):
        """Añade una corrida a la cola; si no hay nada en curso ni la cola está en pausa, la lanza."""
        built = self._build_run(payload)
        if not built[0]:
            return built
        _, argv, _env = built
        with self.lock:
            self.queue_seq += 1
            item = {
                "id": self.queue_seq,
                "payload": payload,
                "meta": self._meta_of(payload),
                "command": " ".join(shlex.quote(a) for a in argv),
            }
            self.queue.append(item)
            started = None
            if not self.running and not self.queue_paused:
                started = self._start_next_locked()
            return True, {"queued": self._queue_view(item), "started": started}

    def dequeue(self, item_id):
        with self.lock:
            before = len(self.queue)
            self.queue = [i for i in self.queue if i["id"] != item_id]
            if not self.queue:
                self.queue_paused = False
            return before != len(self.queue)

    def clear_queue(self):
        with self.lock:
            n = len(self.queue)
            self.queue = []
            self.queue_paused = False
            return n

    def resume_queue(self):
        """Quita la pausa de la cola y, si no hay nada en curso, lanza la siguiente corrida."""
        with self.lock:
            self.queue_paused = False
            if self.running:
                return True, {"started": None}
            if not self.queue:
                return False, "La cola está vacía."
            started = self._start_next_locked()
            if not started:
                return False, "No se pudo iniciar ninguna corrida de la cola."
            return True, {"started": started}

    @staticmethod
    def _meta_of(payload):
        meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
        return {
            "storyKeys": [str(k) for k in meta.get("storyKeys") or []],
            "label": str(meta.get("label") or ""),
            "detail": str(meta.get("detail") or ""),
        }

    @staticmethod
    def _queue_view(item):
        return {"id": item["id"], "command": item["command"], **item["meta"]}

    def _start_next_locked(self):
        """Lanza la primera corrida válida de la cola (requiere el lock). Devuelve su info o None."""
        while self.queue:
            item = self.queue.pop(0)
            built = self._build_run(item["payload"])
            if built[0]:
                ok, info = self._launch_locked(built[1], built[2], item["meta"], "No se pudo iniciar el proceso")
                if ok:
                    return info
                err = info
            else:
                err = built[1]
            # La corrida no pudo arrancar: queda registrada como fallida y se sigue con la próxima
            self._archive_locked()
            self.run_id += 1
            self.logs = [f"[COLA] No se pudo iniciar «{item['meta'].get('label') or item['id']}»: {err}"]
            self.exit_code = 1
            self.current_meta = dict(item["meta"])
            self.command_str = item["command"]
        return None

    def _archive_locked(self):
        if self.run_id:
            self.history[self.run_id] = {
                "logs": self.logs,
                "exit_code": self.exit_code,
                "meta": dict(self.current_meta),
                "command": self.command_str,
            }
            for old in sorted(self.history)[:-10]:
                del self.history[old]

    def _recent_runs_locked(self):
        runs = [
            {"runId": rid, "running": False, "exitCode": h["exit_code"], "command": h["command"], "meta": h["meta"]}
            for rid, h in sorted(self.history.items())
        ]
        if self.run_id:
            runs.append({
                "runId": self.run_id, "running": self.running, "exitCode": self.exit_code,
                "command": self.command_str, "meta": dict(self.current_meta),
            })
        return runs

    def _launch_locked(self, argv, env, meta, error_prefix):
        """Lanza el proceso (requiere el lock y que no haya otro en curso)."""
        self._archive_locked()
        self.run_id += 1
        self.running = True
        self.stop_requested = False
        self.exit_code = None
        self.logs = []
        self.progress = None
        self.current_meta = dict(meta or {})
        self.command_str = " ".join(shlex.quote(a) for a in argv)

        try:
            self.proc = subprocess.Popen(
                argv,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
                env=env,
                start_new_session=True,
            )
        except Exception as e:
            self.running = False
            self.proc = None
            self.exit_code = 1
            self.cond.notify_all()
            return False, f"{error_prefix}: {e}"

        t = threading.Thread(target=self._reader_loop, args=(self.proc, self.run_id), daemon=True)
        t.start()
        self.cond.notify_all()
        return True, {"runId": self.run_id, "command": self.command_str}

    def run_view(self, run_id):
        """(logs, running, exit_code) de una corrida, aunque ya no sea la actual."""
        if run_id == self.run_id:
            return self.logs, self.running, self.exit_code
        h = self.history.get(run_id) or {}
        return h.get("logs", []), False, h.get("exit_code")

    def _build_run(self, payload):
        """Valida el payload y arma (True, argv, env) o (False, mensaje).

        Todo lo que decide la corrida va en argv: es el comando que se muestra y se copia, y
        pegado en una terminal debe hacer lo mismo que aquí. No añadir nada a env."""
        if not os.path.isfile(self.script_path):
            return False, f"No se encontró el script en: {self.script_path}"

        repo = str(payload.get("repo") or "").strip()
        if not repo:
            return False, "Falta la ruta del proyecto (repo). Conecta un proyecto primero."
        if not os.path.isdir(repo):
            return False, f"La ruta del proyecto no existe: {repo}"

        argv = ["bash", self.script_path, "--repo", repo]
        env = os.environ.copy()

        us = str(payload.get("us") or "").strip()
        csv_rel = _normalize_rel_path(payload.get("csv") or "")
        py_rel = _normalize_rel_path(payload.get("py") or "")
        tests = str(payload.get("tests") or "").strip()
        commits = str(payload.get("commits") or "").strip()
        replace = bool(payload.get("replace", False))
        extra = str(payload.get("extra") or "").strip()

        branch = str(payload.get("branch") or "").strip()
        fuente = str(payload.get("fuente") or "").strip()
        venv = str(payload.get("venv") or "").strip()
        execs = payload.get("execs")
        timeout = payload.get("timeout")

        if branch:
            argv += ["--rama", branch]
        if execs is not None and str(execs).isdigit() and int(execs) >= 1:
            argv += ["--ejecuciones", str(int(execs))]
        if fuente in ("worktree", "rama"):
            argv += ["--fuente", fuente]
        if venv:
            argv += ["--venv", venv]
        if timeout is not None and str(timeout).isdigit():
            argv += ["--timeout", str(int(timeout))]
        if us:
            argv += ["--us", us]
        if csv_rel:
            argv += ["--csv", csv_rel]
        if py_rel:
            argv += ["--py", py_rel]
        if tests:
            argv += ["--test", tests]
        if commits:
            argv += ["--commit", commits]
        if replace:
            argv.append("--reemplazar")

        if extra:
            try:
                extra_parts = shlex.split(extra)
            except ValueError as e:
                return False, f"Error en argumentos extra: {e}"
            if extra_parts:
                argv.append("--")
                argv += extra_parts

        return True, argv, env

    def _reader_loop(self, proc, run_id):
        try:
            assert proc.stdout is not None
            for line in proc.stdout:
                with self.lock:
                    if run_id != self.run_id:
                        break
                    text = line.rstrip("\r\n")
                    self.logs.append(text)
                    m = PROGRESS_RE.match(text)
                    if m:
                        self.progress = {"done": int(m.group(1)), "total": int(m.group(2))}
                    self.cond.notify_all()
        finally:
            rc = proc.wait()
            with self.lock:
                if run_id == self.run_id:
                    self.exit_code = rc
                    self.running = False
                    self.proc = None
                    if self.queue:
                        # Detener con ⏹ pausa la cola; cualquier otro final da paso a la siguiente
                        if self.stop_requested:
                            self.queue_paused = True
                        elif not self.queue_paused:
                            self._start_next_locked()
                    self.cond.notify_all()

    def stop(self):
        with self.lock:
            if not self.running or not self.proc:
                return False, "No hay ninguna ejecución activa."
            self.stop_requested = True
            pid = self.proc.pid
        try:
            os.killpg(pid, signal.SIGINT)
            return True, "Señal de detención enviada (esperando restauración de git...)."
        except ProcessLookupError:
            return False, "El proceso ya había finalizado."
        except Exception as e:
            return False, str(e)


XLSX_SCRIPT = os.path.join(APP_DIR, "features", "report", "libro_xlsx.py")
XLSX_TIMEOUT_S = 300


def build_xlsx(payload):
    """Libro de Excel del proyecto (features/report/libro_xlsx.py). Va en un proceso aparte: usa mucha memoria y así se libera al terminar."""
    stories = payload.get("historias") if isinstance(payload, dict) else None
    if not isinstance(stories, list) or not stories:
        raise ValueError("No hay historias para exportar")
    for h in stories:
        path = str(h.get("csv") or "")
        if path and not (path.lower().endswith(".csv") and os.path.isfile(path)):
            raise ValueError(f"No se encuentra el .csv de {h.get('id') or 'una historia'}: {path}")
    with tempfile.TemporaryDirectory(prefix="qa_xlsx_") as tmp:
        out = os.path.join(tmp, "libro.xlsx")
        res = subprocess.run(
            [sys.executable, "-B", XLSX_SCRIPT, out],
            input=json.dumps(payload).encode("utf-8"), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=XLSX_TIMEOUT_S,
        )
        if res.returncode != 0:
            lines = res.stderr.decode("utf-8", "replace").strip().splitlines()
            raise ValueError(lines[-1] if lines else "No se pudo generar el libro")
        with open(out, "rb") as f:
            return f.read()


def make_handler(runner: RunnerManager):
    class Handler(SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=APP_DIR, **kwargs)

        def end_headers(self):
            self.send_header("Cache-Control", "no-store")
            super().end_headers()

        def _send_json(self, data, status=HTTPStatus.OK):
            body = json.dumps(data, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json_body(self):
            length = int(self.headers.get("Content-Length", "0") or 0)
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self):
            parsed = urlparse(self.path)
            qs = parse_qs(parsed.query)

            if parsed.path == "/api/config":
                try:
                    return self._send_json({"ok": True, "config": read_config()})
                except (OSError, ValueError) as e:
                    return self._send_json({"ok": False, "error": str(e)}, HTTPStatus.INTERNAL_SERVER_ERROR)

            if parsed.path == "/api/runner/status":
                return self._send_json(runner.status())

            if parsed.path == "/api/git/commits":
                raw = (qs.get("path") or [""])[0]
                branch = (qs.get("branch") or [""])[0].strip()
                res = read_git_commits(raw, branch)
                status = HTTPStatus.OK if res.get("ok") else HTTPStatus.NOT_FOUND
                return self._send_json(res, status)

            if parsed.path == "/api/fs/info":
                raw = (qs.get("path") or [""])[0]
                resolved = resolve_dir_path(raw)
                if not resolved or not os.path.isdir(resolved):
                    return self._send_json(
                        {"ok": False, "error": f"La carpeta no existe: {raw}"},
                        HTTPStatus.NOT_FOUND,
                    )
                return self._send_json({
                    "ok": True,
                    "path": resolved,
                    "name": os.path.basename(os.path.normpath(resolved)) or resolved,
                })

            if parsed.path == "/api/fs/list":
                raw = (qs.get("path") or [""])[0]
                resolved = os.path.abspath(os.path.expanduser(_strip_outer_quotes(raw)))
                if not os.path.isdir(resolved):
                    return self._send_json({"ok": False, "error": "Carpeta no encontrada"}, HTTPStatus.NOT_FOUND)
                entries = []
                try:
                    with os.scandir(resolved) as it:
                        for entry in sorted(it, key=lambda e: e.name.lower()):
                            try:
                                item = {"name": entry.name, "path": entry.path}
                                if entry.is_dir():
                                    item.update(kind="directory", link=entry.is_symlink())
                                elif entry.is_file():
                                    # El mapa del repositorio compara tamaño y fecha para releer solo lo que cambió
                                    st = entry.stat()
                                    item.update(kind="file", size=st.st_size, mtime=int(st.st_mtime * 1000))
                                else:
                                    continue
                                entries.append(item)
                            except OSError:
                                continue
                except PermissionError:
                    return self._send_json({"ok": False, "error": "Sin permiso de lectura"}, HTTPStatus.FORBIDDEN)
                return self._send_json({"ok": True, "path": resolved, "entries": entries})

            if parsed.path == "/api/fs/stat":
                raw = (qs.get("path") or [""])[0]
                kind = (qs.get("kind") or [""])[0]
                resolved = os.path.abspath(os.path.expanduser(_strip_outer_quotes(raw)))
                exists = (
                    os.path.isdir(resolved) if kind == "directory"
                    else os.path.isfile(resolved) if kind == "file"
                    else os.path.exists(resolved)
                )
                return self._send_json({
                    "ok": True,
                    "exists": exists,
                    "path": resolved,
                    "name": os.path.basename(os.path.normpath(resolved)) or resolved,
                    "kind": "directory" if os.path.isdir(resolved) else ("file" if os.path.isfile(resolved) else None),
                })

            if parsed.path == "/api/fs/read":
                raw = (qs.get("path") or [""])[0]
                resolved = os.path.abspath(os.path.expanduser(_strip_outer_quotes(raw)))
                if not os.path.isfile(resolved):
                    return self._send_json({"ok": False, "error": "Archivo no encontrado"}, HTTPStatus.NOT_FOUND)
                try:
                    with open(resolved, "r", encoding="utf-8", errors="replace") as f:
                        content = f.read()
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return self._send_json({
                    "ok": True,
                    "path": resolved,
                    "name": os.path.basename(resolved),
                    "content": content,
                })

            # Los bytes tal cual: el mapa del repositorio enseña también imágenes
            if parsed.path == "/api/fs/raw":
                raw = (qs.get("path") or [""])[0]
                resolved = os.path.abspath(os.path.expanduser(_strip_outer_quotes(raw)))
                if not os.path.isfile(resolved):
                    return self._send_json({"ok": False, "error": "Archivo no encontrado"}, HTTPStatus.NOT_FOUND)
                try:
                    with open(resolved, "rb") as f:
                        body = f.read()
                except OSError as e:
                    return self._send_json({"ok": False, "error": str(e)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                # Un .svg solo se pinta en un <img> si declara su tipo; el resto se abre como descarga
                es_svg = resolved.lower().endswith(".svg")
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "image/svg+xml" if es_svg else "application/octet-stream")
                self.send_header("Content-Disposition", "attachment")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if parsed.path == "/api/runner/stream":
                idx = int(qs.get("from", ["0"])[0])
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Connection", "keep-alive")
                self.end_headers()

                try:
                    with runner.lock:
                        cur_run = runner.run_id
                    try:
                        cur_run = int(qs.get("run", [cur_run])[0])
                    except (TypeError, ValueError):
                        pass
                    while True:
                        with runner.cond:
                            logs, still_running, rc = runner.run_view(cur_run)
                            if idx >= len(logs) and still_running:
                                runner.cond.wait(timeout=1.0)
                                logs, still_running, rc = runner.run_view(cur_run)
                            batch = logs[idx:]
                            idx += len(batch)

                        for line in batch:
                            msg = f"event: log\ndata: {json.dumps(line, ensure_ascii=False)}\n\n"
                            self.wfile.write(msg.encode("utf-8"))
                        if not batch and still_running:
                            self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()

                        if not still_running:
                            done = f"event: done\ndata: {json.dumps({'exitCode': rc})}\n\n"
                            self.wfile.write(done.encode("utf-8"))
                            self.wfile.flush()
                            break
                except (BrokenPipeError, ConnectionResetError):
                    pass
                return

            return super().do_GET()

        def do_POST(self):
            parsed = urlparse(self.path)

            if parsed.path == "/api/fs/pick-dir":
                try:
                    payload = self._read_json_body()
                except json.JSONDecodeError:
                    payload = {}
                avail, path, cancelled = pick_directory_native(payload.get("initialDir", ""))
                if not avail:
                    return self._send_json({"ok": False, "unavailable": True, "error": "Selector nativo no disponible"})
                return self._send_json({"ok": True, "path": path, "cancelled": cancelled})

            if parsed.path == "/api/fs/write":
                try:
                    payload = self._read_json_body()
                except json.JSONDecodeError:
                    return self._send_json({"ok": False, "error": "JSON inválido"}, HTTPStatus.BAD_REQUEST)
                raw_path = _strip_outer_quotes(payload.get("path", ""))
                content = payload.get("content", "")
                if not raw_path:
                    return self._send_json({"ok": False, "error": "Falta la ruta del archivo"}, HTTPStatus.BAD_REQUEST)
                resolved = os.path.abspath(os.path.expanduser(raw_path))
                parent = os.path.dirname(resolved)
                try:
                    os.makedirs(parent, exist_ok=True)
                    fd, tmp_path = tempfile.mkstemp(prefix=".qa_write_", dir=parent)
                    try:
                        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
                            f.write(content)
                        os.replace(tmp_path, resolved)
                    except Exception:
                        if os.path.exists(tmp_path):
                            os.unlink(tmp_path)
                        raise
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return self._send_json({"ok": True, "path": resolved})

            if parsed.path == "/api/fs/delete":
                try:
                    payload = self._read_json_body()
                except json.JSONDecodeError:
                    return self._send_json({"ok": False, "error": "JSON inválido"}, HTTPStatus.BAD_REQUEST)
                raw_path = _strip_outer_quotes(payload.get("path", ""))
                if not raw_path:
                    return self._send_json({"ok": False, "error": "Falta la ruta del archivo"}, HTTPStatus.BAD_REQUEST)
                resolved = os.path.abspath(os.path.expanduser(raw_path))
                if not os.path.exists(resolved):
                    return self._send_json({"ok": True, "deleted": False, "path": resolved})
                if not os.path.isfile(resolved):
                    return self._send_json({"ok": False, "error": "Solo se permite eliminar archivos"}, HTTPStatus.BAD_REQUEST)
                try:
                    os.unlink(resolved)
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return self._send_json({"ok": True, "deleted": True, "path": resolved})

            if parsed.path == "/api/report/xlsx":
                try:
                    payload = self._read_json_body()
                except json.JSONDecodeError:
                    return self._send_json({"ok": False, "error": "JSON inválido"}, HTTPStatus.BAD_REQUEST)
                try:
                    body = build_xlsx(payload)
                except (ValueError, OSError, subprocess.TimeoutExpired) as e:
                    return self._send_json({"ok": False, "error": str(e)}, HTTPStatus.UNPROCESSABLE_ENTITY)
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return

            if parsed.path == "/api/config":
                try:
                    cfg_data = self._read_json_body()
                except json.JSONDecodeError:
                    return self._send_json({"ok": False, "error": "JSON inválido"}, HTTPStatus.BAD_REQUEST)
                try:
                    write_config(cfg_data)
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return self._send_json({"ok": True})

            if parsed.path == "/api/runner/run":
                try:
                    payload = self._read_json_body()
                except json.JSONDecodeError:
                    return self._send_json({"ok": False, "error": "JSON inválido"}, HTTPStatus.BAD_REQUEST)

                ok, info = runner.start(payload)
                if not ok:
                    status = HTTPStatus.CONFLICT if "en curso" in str(info) else HTTPStatus.BAD_REQUEST
                    return self._send_json({"ok": False, "error": info}, status)
                return self._send_json({"ok": True, **info})

            if parsed.path == "/api/runner/command":
                try:
                    payload = self._read_json_body()
                except json.JSONDecodeError:
                    return self._send_json({"ok": False, "error": "JSON inválido"}, HTTPStatus.BAD_REQUEST)
                ok, info = runner.command_for(payload)
                if not ok:
                    return self._send_json({"ok": False, "error": info}, HTTPStatus.BAD_REQUEST)
                return self._send_json({"ok": True, "command": info})

            if parsed.path == "/api/runner/queue":
                try:
                    payload = self._read_json_body()
                except json.JSONDecodeError:
                    return self._send_json({"ok": False, "error": "JSON inválido"}, HTTPStatus.BAD_REQUEST)
                action = str(payload.get("action") or "add")
                if action == "add":
                    ok, info = runner.enqueue(payload.get("payload") or {})
                    if not ok:
                        return self._send_json({"ok": False, "error": info}, HTTPStatus.BAD_REQUEST)
                    return self._send_json({"ok": True, **info})
                if action == "remove":
                    removed = runner.dequeue(int(payload.get("id") or 0))
                    return self._send_json({"ok": True, "removed": removed})
                if action == "clear":
                    return self._send_json({"ok": True, "removed": runner.clear_queue()})
                if action == "resume":
                    ok, info = runner.resume_queue()
                    if not ok:
                        return self._send_json({"ok": False, "error": info}, HTTPStatus.BAD_REQUEST)
                    return self._send_json({"ok": True, **info})
                return self._send_json({"ok": False, "error": f"Acción desconocida: {action}"}, HTTPStatus.BAD_REQUEST)

            if parsed.path == "/api/runner/stop":
                ok, msg = runner.stop()
                return self._send_json({"ok": ok, "message": msg}, HTTPStatus.OK if ok else HTTPStatus.BAD_REQUEST)

            self.send_error(HTTPStatus.NOT_FOUND)

    return Handler

def load_runner_cfg():
    """Configuración de la feature runner: features/runner/config.json."""
    cfg_path = os.path.join(APP_DIR, "features", "runner", "config.json")
    if not os.path.isfile(cfg_path):
        return {}
    try:
        with open(cfg_path, "r", encoding="utf-8") as f:
            return json.load(f) or {}
    except Exception:
        return {}


def main():
    rcfg = load_runner_cfg()
    default_script = rcfg.get("script") or os.path.join("features", "runner", "pytest_history_oev.sh")
    if not os.path.isabs(default_script):
        default_script = os.path.join(APP_DIR, default_script)

    parser = argparse.ArgumentParser(description="Servidor local QA Métricas + Runner")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--script", default=default_script, help="Ruta a pytest_history_oev.sh (en features/runner/)")
    args = parser.parse_args()

    script_path = os.path.abspath(args.script)
    runner = RunnerManager(script_path=script_path)
    server = ThreadingHTTPServer((args.host, args.port), make_handler(runner))

    print(f"QA Métricas disponible en: http://{args.host}:{args.port}/index.html")
    print(f"Script runner configurado: {script_path} ({'OK' if os.path.isfile(script_path) else 'NO ENCONTRADO'})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor detenido.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
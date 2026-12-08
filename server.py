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


def _extract_script_default_repo(script_path):
    if not script_path or not os.path.isfile(script_path):
        return ""
    try:
        with open(script_path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                m = re.match(r'^\s*REPO="\$\{REPO:-([^}]+)\}"', line)
                if m:
                    return m.group(1).strip()
    except Exception:
        pass
    return ""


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
        if current_branch:
            candidates.append(current_branch)
        for fallback in ("main", "master"):
            if fallback in branches:
                candidates.append(fallback)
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


class RunnerManager:
    def __init__(self, script_path, recover_script_path=""):
        self.script_path = script_path
        self.recover_script_path = recover_script_path
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.proc = None
        self.running = False
        self.run_id = 0
        self.command_str = ""
        self.logs = []
        self.exit_code = None

    def status(self):
        with self.lock:
            return {
                "ok": True,
                "running": self.running,
                "runId": self.run_id,
                "exitCode": self.exit_code,
                "command": self.command_str,
                "scriptFound": os.path.isfile(self.script_path),
                "scriptPath": self.script_path,
                "recoverScriptFound": bool(self.recover_script_path and os.path.isfile(self.recover_script_path)),
                "recoverScriptPath": self.recover_script_path,
                "logCount": len(self.logs),
            }

    def start_recover(self, payload):
        if not self.recover_script_path or not os.path.isfile(self.recover_script_path):
            return False, f"No se encontró el script de recuperación en: {self.recover_script_path}"

        repo = str(payload.get("repo") or "").strip()
        if not repo:
            return False, "Falta la ruta del proyecto (repo). Conecta un proyecto primero."
        if not os.path.isdir(repo):
            return False, f"La ruta del proyecto no existe: {repo}"

        argv = ["bash", self.recover_script_path]
        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        env["REPO"] = repo

        branch = str(payload.get("branch") or "").strip()
        csv_rel = _normalize_rel_path(payload.get("csv") or "")
        if branch:
            env["RAMA"] = branch
        if csv_rel:
            argv += ["--csv", csv_rel]
        if payload.get("force"):
            argv.append("--forzar")
        if payload.get("restoreCsv"):
            argv.append("--restaurar-csv")

        with self.lock:
            if self.running:
                return False, "Ya hay una ejecución en curso."

            self.run_id += 1
            self.running = True
            self.exit_code = None
            self.logs = []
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
                return False, f"No se pudo iniciar el proceso de recuperación: {e}"

            t = threading.Thread(target=self._reader_loop, args=(self.proc, self.run_id), daemon=True)
            t.start()
            self.cond.notify_all()
            return True, {"runId": self.run_id, "command": self.command_str}

    def start(self, payload):
        if not os.path.isfile(self.script_path):
            return False, f"No se encontró el script en: {self.script_path}"

        repo = str(payload.get("repo") or "").strip()
        if not repo:
            return False, "Falta la ruta del proyecto (repo). Conecta un proyecto primero."
        if not os.path.isdir(repo):
            return False, f"La ruta del proyecto no existe: {repo}"

        argv = ["bash", self.script_path]
        env = os.environ.copy()
        env["PYTHONUNBUFFERED"] = "1"
        env["REPO"] = repo

        us = str(payload.get("us") or "").strip()
        csv_rel = _normalize_rel_path(payload.get("csv") or "")
        py_rel = _normalize_rel_path(payload.get("py") or "")
        tests = str(payload.get("tests") or "").strip()
        commits = str(payload.get("commits") or "").strip()
        replace = bool(payload.get("replace", False))
        extra = str(payload.get("extra") or "").strip()
        strict_test = str(payload.get("strictTest") or "").strip()

        branch = str(payload.get("branch") or "").strip()
        fuente = str(payload.get("fuente") or "").strip()
        venv = str(payload.get("venv") or "").strip()
        execs = payload.get("execs")
        timeout = payload.get("timeout")

        if strict_test:
            if not csv_rel:
                return False, "Modo detallado estricto requiere un CSV objetivo (--csv)."
            tests = strict_test

        if us:
            argv += ["--us", us]
        if csv_rel:
            argv += ["--csv", csv_rel]
        if py_rel:
            argv += ["--py", py_rel]
        if tests:
            argv += ["--test", tests]
        if strict_test:
            argv.append("--estricto")
            env["SOLO_TEST_ESTRICTO"] = strict_test
        if commits:
            argv += ["--commit", commits]
        if replace:
            argv.append("--reemplazar")

        if branch:
            env["RAMA"] = branch
        if fuente in ("worktree", "rama"):
            env["FUENTE"] = fuente
        if venv:
            env["VENV"] = venv
        if execs is not None and str(execs).isdigit() and int(execs) >= 1:
            env["EJECUCIONES"] = str(int(execs))
        if timeout is not None and str(timeout).isdigit():
            env["TIMEOUT"] = str(int(timeout))

        if extra:
            try:
                extra_parts = shlex.split(extra)
            except ValueError as e:
                return False, f"Error en argumentos extra: {e}"
            if extra_parts:
                argv.append("--")
                argv += extra_parts

        with self.lock:
            if self.running:
                return False, "Ya hay una ejecución en curso."

            self.run_id += 1
            self.running = True
            self.exit_code = None
            self.logs = []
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
                return False, f"No se pudo iniciar el proceso: {e}"

            t = threading.Thread(target=self._reader_loop, args=(self.proc, self.run_id), daemon=True)
            t.start()
            self.cond.notify_all()
            return True, {"runId": self.run_id, "command": self.command_str}

    def _reader_loop(self, proc, run_id):
        try:
            assert proc.stdout is not None
            for line in proc.stdout:
                with self.lock:
                    if run_id != self.run_id:
                        break
                    self.logs.append(line.rstrip("\r\n"))
                    self.cond.notify_all()
        finally:
            rc = proc.wait()
            with self.lock:
                if run_id == self.run_id:
                    self.exit_code = rc
                    self.running = False
                    self.proc = None
                    self.cond.notify_all()

    def stop(self):
        with self.lock:
            if not self.running or not self.proc:
                return False, "No hay ninguna ejecución activa."
            pid = self.proc.pid
        try:
            os.killpg(pid, signal.SIGINT)
            return True, "Señal de detención enviada (esperando restauración de git...)."
        except ProcessLookupError:
            return False, "El proceso ya había finalizado."
        except Exception as e:
            return False, str(e)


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
                                if entry.is_dir():
                                    kind = "directory"
                                elif entry.is_file():
                                    kind = "file"
                                else:
                                    continue
                                entries.append({"name": entry.name, "kind": kind, "path": entry.path})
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
                    while True:
                        with runner.cond:
                            while idx >= len(runner.logs) and runner.running and runner.run_id == cur_run:
                                runner.cond.wait(timeout=1.0)
                                if idx >= len(runner.logs) and runner.running:
                                    break
                            batch = runner.logs[idx:]
                            idx += len(batch)
                            still_running = runner.running and runner.run_id == cur_run
                            rc = runner.exit_code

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

            if parsed.path == "/api/config":
                try:
                    cfg_data = self._read_json_body()
                except json.JSONDecodeError:
                    return self._send_json({"ok": False, "error": "JSON inválido"}, HTTPStatus.BAD_REQUEST)
                cfg_path = os.path.join(APP_DIR, "config.json")
                try:
                    fd, tmp_path = tempfile.mkstemp(prefix=".qa_cfg_", dir=APP_DIR)
                    try:
                        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
                            f.write(json.dumps(cfg_data, indent=2, ensure_ascii=False) + "\n")
                        os.replace(tmp_path, cfg_path)
                    except Exception:
                        if os.path.exists(tmp_path):
                            os.unlink(tmp_path)
                        raise
                except Exception as e:
                    return self._send_json({"ok": False, "error": str(e)}, HTTPStatus.INTERNAL_SERVER_ERROR)
                return self._send_json({"ok": True, "path": cfg_path})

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

            if parsed.path == "/api/runner/recover":
                try:
                    payload = self._read_json_body()
                except json.JSONDecodeError:
                    payload = {}

                ok, info = runner.start_recover(payload)
                if not ok:
                    status = HTTPStatus.CONFLICT if "en curso" in str(info) else HTTPStatus.BAD_REQUEST
                    return self._send_json({"ok": False, "error": info}, status)
                return self._send_json({"ok": True, **info})

            if parsed.path == "/api/runner/stop":
                ok, msg = runner.stop()
                return self._send_json({"ok": ok, "message": msg}, HTTPStatus.OK if ok else HTTPStatus.BAD_REQUEST)

            self.send_error(HTTPStatus.NOT_FOUND)

    return Handler

def load_runner_cfg():
    """Configuración de la feature runner: features/runner/config.json.

    Es la configuración propia de la feature; la de la aplicación vive en
    config.json (raíz) y no tiene bloque RUNNER.
    """
    candidates = (
        os.path.join("features", "runner", "config.json"),
        os.path.join("runner", "config.json"),
        "config.json",
    )
    for rel in candidates:
        cfg_path = os.path.join(APP_DIR, rel)
        if not os.path.isfile(cfg_path):
            continue
        try:
            with open(cfg_path, "r", encoding="utf-8") as f:
                data = json.load(f)
            if rel != "config.json":
                return data or {}
            return data.get("RUNNER", {}) or {}
        except Exception:
            pass
    return {}


def main():
    rcfg = load_runner_cfg()
    default_script = rcfg.get("script") or os.path.join("features", "runner", "pytest_history_oev.sh")
    if not os.path.isabs(default_script):
        default_script = os.path.join(APP_DIR, default_script)

    default_recover = rcfg.get("recoverScript") or os.path.join("features", "runner", "recover_pytest_history.sh")
    if not os.path.isabs(default_recover):
        default_recover = os.path.join(APP_DIR, default_recover)

    parser = argparse.ArgumentParser(description="Servidor local QA Métricas + Runner")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--script", default=default_script, help="Ruta a pytest_history_oev.sh (en features/runner/)")
    parser.add_argument("--recover-script", default=default_recover, help="Ruta a recover_pytest_history.sh (en features/runner/)")
    args = parser.parse_args()

    script_path = os.path.abspath(args.script)
    recover_script_path = os.path.abspath(args.recover_script)
    runner = RunnerManager(
        script_path=script_path,
        recover_script_path=recover_script_path,
    )
    server = ThreadingHTTPServer((args.host, args.port), make_handler(runner))

    print(f"QA Métricas disponible en: http://{args.host}:{args.port}/index.html")
    print(f"Script runner configurado: {script_path} ({'OK' if os.path.isfile(script_path) else 'NO ENCONTRADO'})")
    print(f"Script recuperación:       {recover_script_path} ({'OK' if os.path.isfile(recover_script_path) else 'NO ENCONTRADO'})")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServidor detenido.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
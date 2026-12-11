#!/usr/bin/env bash
# =============================================================================
# recover_pytest_history.sh — Recuperación tras interrupción brusca de
# pytest_history_oev.sh (HEAD desacoplado, archivos temporales o stash sin aplicar).
#
# Opciones:
#   --repo <ruta>       : ruta al repositorio git (por defecto $REPO).
#   --rama <rama>       : forzar la rama destino en lugar de autodetectarla.
#   --restaurar-csv     : sobrescribir docs/tests/*.csv desde el último respaldo.
#   --forzar            : ejecutar limpieza aunque HEAD ya esté en una rama y no
#                         exista estado/stash pendiente.
#   --solo-ver          : solo diagnosticar sin modificar nada en el repo.
# =============================================================================
set -uo pipefail

REPO="${REPO:-}"
RAMA_FALLBACK="${RAMA:-main}"
DIRECTORIO_SRC="${DIRECTORIO_SRC:-docs/tests}"

RAMA_FORZADA=""
CSV_OBJETIVO=""
CSV_DEST_REL=""
RESTAURAR_CSV=0
FORZAR=0
SOLO_VER=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) [[ $# -ge 2 ]] || { echo "Falta el valor para --repo" >&2; exit 1; }; REPO="$2"; shift 2 ;;
    --rama) [[ $# -ge 2 ]] || { echo "Falta el valor para --rama" >&2; exit 1; }; RAMA_FORZADA="$2"; shift 2 ;;
    --csv) [[ $# -ge 2 ]] || { echo "Falta el valor para --csv" >&2; exit 1; }; CSV_OBJETIVO="$2"; shift 2 ;;
    --restaurar-csv) RESTAURAR_CSV=1; shift ;;
    --forzar) FORZAR=1; shift ;;
    --solo-ver|--dry-run) SOLO_VER=1; shift ;;
    -h|--help) sed -n '2,/^set -uo pipefail/{/^set -uo pipefail/d; p}' "$0"; exit 0 ;;
    *) echo "Argumento desconocido: $1" >&2; exit 1 ;;
  esac
done

command -v git >/dev/null || { echo "ERROR: git no está instalado." >&2; exit 1; }
if [[ -z "$REPO" ]]; then
  echo "ERROR: Debes indicar la ruta del repositorio mediante --repo <ruta> o la variable REPO." >&2
  exit 1
fi
cd "$REPO" 2>/dev/null || { echo "ERROR: no existe el repositorio: $REPO" >&2; exit 1; }
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "ERROR: no es un repositorio git: $REPO" >&2; exit 1; }
cd "$(git rev-parse --show-toplevel)" || exit 1
REPO="$PWD"
GIT_DIR="$(git rev-parse --git-dir)"
STATE_FILE="$GIT_DIR/pytest_history_oev.state"

# 1) Leer archivo de estado si fue generado por pytest_history_oev.sh
STATE_FOUND=0
STATE_PID=""
ORIG_REF=""
STASHED=""
STASH_MSG=""
SALIDA=""
VENV_REL=""
WORKTREE=""
WORKTREE_ROOT=""

if [[ -f "$STATE_FILE" ]]; then
  STATE_FOUND=1
  while IFS='=' read -r k v; do
    case "$k" in
      PID)            STATE_PID="$v" ;;
      ORIG_REF)       ORIG_REF="$v" ;;
      RAMA)           [[ -n "$v" ]] && RAMA_FALLBACK="$v" ;;
      WORKTREE)       WORKTREE="$v" ;;
      WORKTREE_ROOT)  WORKTREE_ROOT="$v" ;;
      STASHED)        STASHED="$v" ;;
      STASH_MSG)      STASH_MSG="$v" ;;
      SALIDA)         SALIDA="$v" ;;
      VENV_REL)       VENV_REL="$v" ;;
      DIRECTORIO_SRC) [[ -n "$v" ]] && DIRECTORIO_SRC="$v" ;;
      CSV_DEST_REL)   [[ -n "$v" ]] && CSV_DEST_REL="$v" ;;
    esac
  done < "$STATE_FILE"
fi

if [[ -n "$CSV_OBJETIVO" ]]; then
  CSV_OBJETIVO="${CSV_OBJETIVO//\\//}"
  while [[ "$CSV_OBJETIVO" == ./* ]]; do CSV_OBJETIVO="${CSV_OBJETIVO#./}"; done
  CSV_OBJETIVO="${CSV_OBJETIVO#/}"
  if [[ "$CSV_OBJETIVO" == */* ]]; then
    CSV_DEST_REL="$CSV_OBJETIVO"
    DIRECTORIO_SRC="${CSV_OBJETIVO%/*}"
  else
    CSV_DEST_REL="$DIRECTORIO_SRC/$CSV_OBJETIVO"
  fi
fi

# Evitar interferir con una corrida activa de pytest_history_oev.sh
# (valida el ejecutable real y sus argumentos para no confundirse con server.py, editores o PIDs reutilizados)
detectar_runner_activo() {  # detectar_runner_activo STATE_PID RECOVER_PID
  python3 - "$1" "$2" <<'PY'
import os, shlex, subprocess, sys

state_pid_raw = sys.argv[1].strip()
recover_pid = int(sys.argv[2]) if sys.argv[2].isdigit() else -1
ignore_pids = {os.getpid(), os.getppid(), recover_pid}

SHELLS = {"bash", "sh", "dash", "zsh"}
SCRIPT_NAME = "pytest_history_oev.sh"

def es_ejecucion_runner(argv):
    if not argv:
        return False
    b0 = os.path.basename(argv[0].lstrip("-"))
    if b0 == SCRIPT_NAME:
        return True
    idx = 0
    if b0 == "env":
        idx = 1
        while idx < len(argv) and (argv[idx].startswith("-") or "=" in argv[idx]):
            idx += 1
        if idx >= len(argv):
            return False
        b0 = os.path.basename(argv[idx].lstrip("-"))
    if b0 not in SHELLS:
        return False

    i = idx + 1
    while i < len(argv):
        arg = argv[i]
        if arg == "--":
            i += 1
            break
        if arg == "-c":
            return False
        if arg in ("-o", "+o"):
            i += 2
            continue
        if arg.startswith("-") or arg.startswith("+"):
            i += 1
            continue
        break
    return i < len(argv) and os.path.basename(argv[i]) == SCRIPT_NAME

def leer_argv_proc(pid):
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as f:
            raw = f.read()
        if not raw:
            return []
        return [part.decode("utf-8", "replace") for part in raw.split(b"\0") if part]
    except OSError:
        return []

def listar_procesos():
    if os.path.isdir("/proc"):
        out = []
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            pid = int(entry)
            if pid in ignore_pids:
                continue
            argv = leer_argv_proc(pid)
            if argv:
                out.append((pid, argv))
        return out

    # Respaldo POSIX si /proc no está disponible
    out = []
    try:
        ps_out = subprocess.check_output(["ps", "-eo", "pid=,args="], text=True, stderr=subprocess.DEVNULL)
        for line in ps_out.splitlines():
            parts = line.strip().split(None, 1)
            if len(parts) != 2 or not parts[0].isdigit():
                continue
            pid = int(parts[0])
            if pid in ignore_pids:
                continue
            try:
                argv = shlex.split(parts[1])
            except ValueError:
                argv = parts[1].split()
            out.append((pid, argv))
    except Exception:
        pass
    return out

# 1) Validar primero el PID registrado en el archivo de estado
if state_pid_raw.isdigit():
    spid = int(state_pid_raw)
    if spid not in ignore_pids:
        if os.path.isdir("/proc"):
            argv = leer_argv_proc(spid)
            if es_ejecucion_runner(argv):
                print(spid)
                sys.exit(0)
        else:
            for pid, argv in listar_procesos():
                if pid == spid and es_ejecucion_runner(argv):
                    print(pid)
                    sys.exit(0)

# 2) Respaldo: detectar corrida activa aunque aún no haya escrito STATE_FILE
for pid, argv in listar_procesos():
    if es_ejecucion_runner(argv):
        print(pid)
        sys.exit(0)
PY
}

ACTIVE_RUNNER_PID="$(detectar_runner_activo "$STATE_PID" "$$")"
if [[ -n "$ACTIVE_RUNNER_PID" ]]; then
  echo "ERROR: hay una ejecución activa de pytest_history_oev.sh (PID $ACTIVE_RUNNER_PID)." >&2
  echo "Detén primero esa ejecución antes de recuperar el repositorio." >&2
  exit 1
fi

# Detectar entorno virtual dentro del repo para protegerlo ante git clean
if [[ -z "$VENV_REL" ]]; then
  for cand in ".venv" "venv" "env"; do
    if [[ -d "$cand" ]]; then
      VENV_REL="$cand"
      break
    fi
  done
fi

# 2) Buscar stash pendiente generado por pytest_history_oev.sh
STASH_REF=""
STASH_SUBJ=""
while IFS='|' read -r s_ref s_subj; do
  [[ -z "$s_ref" ]] && continue
  if [[ -n "$STASH_MSG" ]]; then
    if [[ "$s_subj" == *"$STASH_MSG"* ]]; then
      STASH_REF="$s_ref"
      STASH_SUBJ="$s_subj"
      break
    fi
  elif [[ "$s_subj" == *"pytest_history_oev_"* ]]; then
    STASH_REF="$s_ref"
    STASH_SUBJ="$s_subj"
    break
  fi
done < <(git stash list --format='%gd|%gs')

# 2b) Detectar worktrees temporales huérfanos de pytest_history_oev.sh
ORPHAN_WORKTREES=()
declare -A _WT_SEEN=()
if [[ -n "$WORKTREE" ]]; then
  _WT_SEEN["$WORKTREE"]=1
  ORPHAN_WORKTREES+=("$WORKTREE")
fi
while IFS= read -r wt_line; do
  if [[ "$wt_line" == worktree\ * ]]; then
    wt_path="${wt_line#worktree }"
    if [[ "$wt_path" == *pytest_history_oev_wt.* && -z "${_WT_SEEN[$wt_path]:-}" ]]; then
      _WT_SEEN["$wt_path"]=1
      ORPHAN_WORKTREES+=("$wt_path")
    fi
  fi
done < <(git worktree list --porcelain 2>/dev/null)

SENAL_WORKTREE=0
if (( ${#ORPHAN_WORKTREES[@]} > 0 )) || [[ -n "$WORKTREE_ROOT" && -d "$WORKTREE_ROOT" ]]; then
  SENAL_WORKTREE=1
fi

# 3) Determinar estado actual de HEAD, señales reales de interrupción y rama original
CUR_BRANCH="$(git symbolic-ref -q --short HEAD || true)"
CUR_SHA="$(git rev-parse --short HEAD 2>/dev/null || echo 'desconocido')"

SENAL_INTERRUPCION=0
if [[ -z "$CUR_BRANCH" ]] || [[ -n "$STASH_REF" ]] || (( STATE_FOUND == 1 && SENAL_WORKTREE == 0 )); then
  SENAL_INTERRUPCION=1
fi

if [[ -n "$RAMA_FORZADA" ]]; then
  ORIG_REF="$RAMA_FORZADA"
elif (( SENAL_INTERRUPCION == 0 )); then
  # Sin señales de interrupción: mantener la rama actual y no inferir otra por reflog
  ORIG_REF="$CUR_BRANCH"
fi

# 3a) Si hay stash del script, el mensaje "On <rama>: pytest_history_oev_..." da la rama exacta
if [[ -z "$ORIG_REF" && -n "$STASH_SUBJ" ]]; then
  if [[ "$STASH_SUBJ" =~ ^(WIP\ on\ |On\ )([^:]+):\  ]]; then
    cand_branch="${BASH_REMATCH[2]}"
    if [[ "$cand_branch" != "(no branch)" ]] && git show-ref --verify --quiet "refs/heads/$cand_branch"; then
      ORIG_REF="$cand_branch"
    fi
  fi
fi

# 3b) Si aún no se conoce (solo cuando hubo señal real de interrupción), inspeccionar reflog
if [[ -z "$ORIG_REF" ]]; then
  ORIG_REF="$(python3 - "$RAMA_FALLBACK" <<'PY'
import re, subprocess, sys

rama_fb = sys.argv[1].strip()
branches = set(
    subprocess.check_output(
        ["git", "for-each-ref", "--format=%(refname:short)", "refs/heads"],
        text=True,
    ).splitlines()
)
reflog = subprocess.check_output(
    ["git", "reflog", "-n", "60", "--format=%ct|%gs"],
    text=True,
).splitlines()

entries = []
for ln in reflog:
    if "|" not in ln:
        continue
    ts_s, msg = ln.split("|", 1)
    m = re.match(r"^checkout: moving from (.+) to (.+)$", msg.strip())
    if m:
        entries.append((int(ts_s), m.group(1).strip(), m.group(2).strip()))

# Buscar la transición más reciente desde una rama local hacia un commit desacoplado
for idx, (ts, src, dst) in enumerate(entries):
    if src in branches and dst not in branches:
        if idx + 1 < len(entries):
            prev_ts, prev_src, prev_dst = entries[idx + 1]
            if prev_dst == src and prev_src in branches and prev_src != src and abs(ts - prev_ts) <= 600:
                print(prev_src)
                sys.exit(0)
        print(src)
        sys.exit(0)

# Caso alternativo: interrumpido tras hacer checkout a RAMA pero antes de desacoplar HEAD
if entries:
    _, src, dst = entries[0]
    if dst == rama_fb and src in branches and src != dst:
        print(src)
        sys.exit(0)

if rama_fb in branches:
    print(rama_fb)
PY
)"
fi

if [[ -z "$ORIG_REF" ]]; then
  ORIG_REF="$RAMA_FALLBACK"
fi

# 4) Ubicar respaldo más reciente en $HOME/pytest_history_oev_*
if [[ -z "$SALIDA" ]]; then
  latest_out="$(ls -1dt "$HOME"/pytest_history_oev_* 2>/dev/null | head -1 || true)"
  [[ -n "$latest_out" && -d "$latest_out" ]] && SALIDA="$latest_out"
fi

echo ">> Repo: $REPO"
echo ">> Estado actual: ${CUR_BRANCH:-HEAD desacoplado} ($CUR_SHA)"
echo ">> Rama destino detectada: $ORIG_REF"
(( SENAL_WORKTREE == 1 )) && echo ">> Worktrees temporales huérfanos: ${ORPHAN_WORKTREES[*]:-$WORKTREE_ROOT}"
[[ -n "$STASH_REF" ]] && echo ">> Stash encontrado: $STASH_REF ($STASH_SUBJ)" || echo ">> Stash del runner: ninguno"
[[ -n "$SALIDA" ]] && echo ">> Último respaldo detectado: $SALIDA"

# Validar que la rama destino exista
if ! git rev-parse --verify -q "${ORIG_REF}^{commit}" >/dev/null 2>&1; then
  echo "ERROR: la referencia destino '$ORIG_REF' no existe en el repositorio." >&2
  echo "Indica la rama manualmente con: --rama <nombre-de-rama>" >&2
  exit 1
fi

# Proteger contra ejecución accidental si el repo no muestra señales reales de interrupción
NECESITA_RECUPERACION=$SENAL_INTERRUPCION

if (( NECESITA_RECUPERACION == 0 && SENAL_WORKTREE == 0 && FORZAR == 0 && RESTAURAR_CSV == 0 )); then
  echo ">> El repositorio ya está en '$CUR_BRANCH' sin estado pendiente ni stash de pytest_history_oev.sh."
  echo ">> No se realizaron cambios (usa --forzar si deseas limpiar igualmente)."
  exit 0
fi

if (( SOLO_VER == 1 )); then
  echo ">> Modo --solo-ver: no se aplicaron cambios."
  exit 0
fi

# 5) Limpieza de worktrees huérfanos y recuperación git solo si hubo interrupción real o --forzar
#    (evita borrar trabajo local al usar únicamente --restaurar-csv o al limpiar un worktree temporal)
if (( SENAL_WORKTREE == 1 )); then
  echo ">> Eliminando worktree(s) temporal(es) huérfano(s)..."
  for wt in "${ORPHAN_WORKTREES[@]}"; do
    git worktree remove --force "$wt" >/dev/null 2>&1 || true
    [[ -e "$wt" ]] && rm -rf -- "$wt"
    wt_parent="$(dirname "$wt")"
    if [[ "$(basename "$wt")" == "repo" && "$(basename "$wt_parent")" == pytest_history_oev_wt.* ]]; then
      rm -rf -- "$wt_parent"
    fi
  done
  if [[ -n "$WORKTREE_ROOT" && -d "$WORKTREE_ROOT" ]]; then
    rm -rf -- "$WORKTREE_ROOT"
  fi
  git worktree prune >/dev/null 2>&1 || true
fi

STASH_OK=1
if (( NECESITA_RECUPERACION == 1 || FORZAR == 1 )); then
  if [[ -f "$GIT_DIR/index.lock" ]]; then
    if pgrep -x git >/dev/null 2>&1; then
      echo "ERROR: existe $GIT_DIR/index.lock y hay un proceso git activo." >&2
      exit 1
    fi
    rm -f "$GIT_DIR/index.lock"
    echo ">> Lock obsoleto eliminado: $GIT_DIR/index.lock"
  fi

  limpiar_arbol() {
    git reset --hard -q
    local -a clean_args=(-fdq -e "/.venv" -e "/venv" -e "/env")
    [[ -n "${VENV_REL:-}" ]] && clean_args+=(-e "/$VENV_REL")
    git clean "${clean_args[@]}"
    find . \( -name .git -o -name venv -o -name .venv -o -name env -o -name node_modules \) -prune \
         -o -type d -name __pycache__ -print0 | xargs -0 -r rm -rf 2>/dev/null
  }

  echo ">> Limpiando archivos temporales del commit interrumpido..."
  limpiar_arbol

  echo ">> Cambiando a '$ORIG_REF'..."
  if ! git checkout -q "$ORIG_REF"; then
    echo "ERROR: no se pudo cambiar a '$ORIG_REF'." >&2
    exit 1
  fi

  if [[ -n "$STASH_REF" ]]; then
    echo ">> Recuperando stash $STASH_REF..."
    if git stash pop -q "$STASH_REF"; then
      echo ">> Stash recuperado correctamente."
    else
      STASH_OK=0
      echo "!! No se pudo aplicar automáticamente $STASH_REF (posible conflicto)." >&2
      echo "!! El stash se conservó intacto. Revisa 'git status' y 'git stash list'." >&2
    fi
  fi
elif (( SENAL_WORKTREE == 0 )); then
  echo ">> Sin interrupción git pendiente; se omite limpieza del repositorio y solo se restauran CSVs."
fi

# 6) Respaldo de CSVs: restaurar solo faltantes (o todos con --restaurar-csv)
if [[ -n "$SALIDA" && -n "$CSV_DEST_REL" && -f "$SALIDA/respaldo_original/$CSV_DEST_REL" ]]; then
  if (( RESTAURAR_CSV == 1 )) || [[ ! -f "$CSV_DEST_REL" ]]; then
    mkdir -p "$(dirname "$CSV_DEST_REL")"
    cp -a "$SALIDA/respaldo_original/$CSV_DEST_REL" "$CSV_DEST_REL"
    echo ">> CSV restaurado desde respaldo: $CSV_DEST_REL"
  fi
fi
if [[ -n "$SALIDA" && -d "$SALIDA/respaldo_original/$DIRECTORIO_SRC" ]]; then
  shopt -s nullglob
  for csv_bak in "$SALIDA/respaldo_original/$DIRECTORIO_SRC/"*.csv; do
    bn="$(basename "$csv_bak")"
    if (( RESTAURAR_CSV == 1 )) || [[ ! -f "$DIRECTORIO_SRC/$bn" ]]; then
      mkdir -p "$DIRECTORIO_SRC"
      cp -a "$csv_bak" "$DIRECTORIO_SRC/$bn"
      echo ">> CSV restaurado desde respaldo: $DIRECTORIO_SRC/$bn"
    fi
  done
  shopt -u nullglob
fi

if (( STASH_OK == 1 && (NECESITA_RECUPERACION == 1 || SENAL_WORKTREE == 1 || FORZAR == 1) )); then
  rm -f "$STATE_FILE"
fi

echo
echo ">> Repositorio recuperado:"
echo "   Rama actual: $(git symbolic-ref -q --short HEAD || git rev-parse --short HEAD)"
echo "   Último commit: $(git log -1 --oneline)"
git status -sb
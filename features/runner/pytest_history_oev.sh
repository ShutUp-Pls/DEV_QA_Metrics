#!/usr/bin/env bash
# =============================================================================
# pytest_history_oev.sh  -  Historial de rendimiento de pytest por versión git
#
# Ejecuta pytest sobre commits de la rama y actualiza los CSV generados por tu
# conftest.py (en docs/tests/) de forma granular por (commit, test), manteniendo
# siempre el orden cronológico de la rama sin importar en qué orden o momento
# actualices los commits o tests.
#
# Opciones:
#   --us <historia>        : filtra por marker (-m <historia>) y ayuda a ubicar el CSV.
#   --test <sel[,sel...]>  : ejecuta solo el/los test(s) indicado(s) (nombre,
#     (alias --tests)        Clase::metodo, archivo.py::test, archivo.py o patrón -k).
#                            Puede repetirse o recibir lista separada por coma.
#                            Actualiza solo esos (commit, test) sin tocar el resto.
#   --commit <ref[,ref..]> : ejecuta solo el/los commit(s) o rangos git (ej. A^..B,
#     (alias --commits)      HEAD~5..HEAD). Puede repetirse o separarse por coma.
#   --reemplazar           : fuerza la re-ejecución del alcance elegido:
#                            - sin --test ni --commit: rehace el CSV completo.
#                            - con --test (sin --commit): re-ejecuta esos tests en
#                              toda la rama reemplazando solo sus filas.
#                            - con --commit (sin --test): reemplaza todas las filas
#                              previas de esos commits (limpia tests obsoletos).
#   --csv <archivo.csv>    : indica manualmente el CSV objetivo en docs/tests/.
#   --listar               : solo muestra qué rutas fijas se conservarán.
#   -- <args>              : argumentos extra para pytest.
#
# Comportamiento por defecto (sin --commit ni --reemplazar):
#   Detecta y ejecuta únicamente los commits de la rama que faltan en el CSV
#   (para los tests indicados en --test, o commits sin registrar si no hay --test),
#   insertándolos en orden cronológico.
#
# Ejemplos:
#   ./pytest_history_oev.sh --us us01                                        # rellena commits faltantes
#   ./pytest_history_oev.sh --us us01 --reemplazar                           # rehace 'us01' desde commit 1
#   ./pytest_history_oev.sh --us us01 --commit a1b2 --test test_a            # 1 test en 1 commit
#   ./pytest_history_oev.sh --us us01 --commit a1b2,c3d4 --test test_a       # 1 test en varios commits
#   ./pytest_history_oev.sh --us us01 --commit a1b2^..e5f6 --test test_a     # 1 test en un rango
#   ./pytest_history_oev.sh --us us01 --test test_a                          # 1 test donde falte en la rama
#   ./pytest_history_oev.sh --us us01 --test test_a --reemplazar             # 1 test en toda la rama
#   ./pytest_history_oev.sh --us us01 --commit a1b2 --test test_a,test_b     # varios tests en 1 commit
#   ./pytest_history_oev.sh --us us01 --commit a1b2,c3d4 --test test_a,test_b
# =============================================================================
set -uo pipefail

# ============================ CONFIGURACIÓN ==================================
REPO="${REPO:-}"                           # Obligatorio: ruta al repo git (--repo o REPO)
RAMA="${RAMA:-main}"
EJECUCIONES="${EJECUCIONES:-5}"            # veces que se ejecuta pytest por versión
VENV="${VENV:-}"                           # ej: "$REPO/venv" (vacío = python3 del sistema)
SALIDA="${SALIDA:-$HOME/pytest_history_oev_$(date +%Y%m%d_%H%M%S)}"
WORKTREE_BASE="${WORKTREE_BASE:-}"         # vacío = /dev/shm si hay espacio, si no /tmp
TIMEOUT="${TIMEOUT:-0}"                    # segundos máx. por ejecución (0 = sin límite)
SOLO_PRIMER_PADRE="${SOLO_PRIMER_PADRE:-1}" # 1 = línea principal; 0 = todos los commits

# De dónde se toman los archivos fijos (tests, conftest, pytest.ini...):
#   worktree = tu carpeta tal como está ahora (incluye cambios sin commitear)
#   rama     = el último commit de $RAMA
FUENTE="${FUENTE:-worktree}"

# Al terminar, dejar los CSV actualizados en la carpeta origen (el original queda
# respaldado en $SALIDA/respaldo_original). 1 = sí, 0 = no
INSTALAR_CSV="${INSTALAR_CSV:-1}"

# Tu conftest.py recorta el CSV a MAX_RESULTADOS filas (1000). Para no perder
# historial durante esta corrida, se sube ese valor SOLO en la copia temporal.
MAX_RESULTADOS_TEMPORAL="${MAX_RESULTADOS_TEMPORAL:-1000000}"

# Detección de columnas en los CSV (vacío = autodetección por nombre/contenido)
COL_COMMIT="${COL_COMMIT:-}"
COL_TEST="${COL_TEST:-}"

# Rutas FIJAS: se restauran desde la copia en cada versión.
# Además se detectan automáticamente: tests.py, test_*.py, *_tests.py,
# conftest.py y carpetas "tests" (según tu python_files).
ARCHIVOS_FIJOS=("pytest.ini")

# Directorio base de los tests para buscar los CSV dinámicos
DIRECTORIO_SRC="${DIRECTORIO_SRC:-docs/tests}"

PYTEST_BASE=(python3 -m pytest)
PYTEST_ARGS=(-q --tb=no -p no:cacheprovider --continue-on-collection-errors)
# =============================================================================

LISTAR=0
REEMPLAZAR=0
HISTORIA=""
CSV_OBJETIVO=""
PY_OBJETIVO=""
COMMITS_OBJETIVO_RAW=()
TESTS_OBJETIVO_RAW=()
EXTRA=()
MODO_ESTRICTO=0
SOLO_TEST_ESTRICTO="${SOLO_TEST_ESTRICTO:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --listar) LISTAR=1; shift ;;
    --reemplazar) REEMPLAZAR=1; shift ;;
    --estricto) MODO_ESTRICTO=1; shift ;;
    --us) [[ $# -ge 2 ]] || { echo "Falta el valor para --us" >&2; exit 1; }; HISTORIA="$2"; shift 2 ;;
    --commit|--commits) [[ $# -ge 2 ]] || { echo "Falta el valor para $1" >&2; exit 1; }; COMMITS_OBJETIVO_RAW+=("$2"); shift 2 ;;
    --test|--tests) [[ $# -ge 2 ]] || { echo "Falta el valor para $1" >&2; exit 1; }; TESTS_OBJETIVO_RAW+=("$2"); shift 2 ;;
    --csv) [[ $# -ge 2 ]] || { echo "Falta el valor para --csv" >&2; exit 1; }; CSV_OBJETIVO="$2"; shift 2 ;;
    --py) [[ $# -ge 2 ]] || { echo "Falta el valor para --py" >&2; exit 1; }; PY_OBJETIVO="$2"; shift 2 ;;
    --ejecuciones) [[ $# -ge 2 ]] || { echo "Falta el valor para --ejecuciones" >&2; exit 1; }; EJECUCIONES="$2"; shift 2 ;;
    --rama) [[ $# -ge 2 ]] || { echo "Falta el valor para --rama" >&2; exit 1; }; RAMA="$2"; shift 2 ;;
    --repo) [[ $# -ge 2 ]] || { echo "Falta el valor para --repo" >&2; exit 1; }; REPO="$2"; shift 2 ;;
    --fuente) [[ $# -ge 2 ]] || { echo "Falta el valor para --fuente" >&2; exit 1; }; FUENTE="$2"; shift 2 ;;
    --venv) [[ $# -ge 2 ]] || { echo "Falta el valor para --venv" >&2; exit 1; }; VENV="$2"; shift 2 ;;
    --timeout) [[ $# -ge 2 ]] || { echo "Falta el valor para --timeout" >&2; exit 1; }; TIMEOUT="$2"; shift 2 ;;
    --) shift; EXTRA=("$@"); break ;;
    -h|--help) sed -n '2,/^set -uo pipefail/{/^set -uo pipefail/d; p}' "$0"; exit 0 ;;
    *) echo "Argumento desconocido: $1" >&2; exit 1 ;;
  esac
done

[[ "$FUENTE" == "worktree" || "$FUENTE" == "rama" ]] || { echo "FUENTE debe ser 'worktree' o 'rama'" >&2; exit 1; }
[[ "$TIMEOUT" =~ ^[0-9]+$ ]] || { echo "TIMEOUT debe ser entero >= 0" >&2; exit 1; }

if [[ -n "$SOLO_TEST_ESTRICTO" ]]; then
  MODO_ESTRICTO=1
  if (( ${#TESTS_OBJETIVO_RAW[@]} == 0 )); then
    TESTS_OBJETIVO_RAW+=("$SOLO_TEST_ESTRICTO")
  fi
fi

if (( MODO_ESTRICTO == 1 && ${#TESTS_OBJETIVO_RAW[@]} == 0 )); then
  echo "ERROR: --estricto requiere indicar al menos un test con --test." >&2
  exit 1
fi

# Agrega el marcador de historia de usuario a los argumentos de pytest si fue proporcionado
if [[ -n "$HISTORIA" ]]; then
  EXTRA+=("-m" "$HISTORIA")
fi

command -v git >/dev/null || { echo "git no está instalado." >&2; exit 1; }
[[ "$EJECUCIONES" =~ ^[1-9][0-9]*$ ]] || { echo "EJECUCIONES debe ser entero >= 1" >&2; exit 1; }
if [[ -z "$REPO" ]]; then
  echo "ERROR: Debes indicar la ruta del proyecto mediante --repo <ruta> o la variable REPO." >&2
  exit 1
fi

cd "$REPO" 2>/dev/null || { echo "No existe: $REPO" >&2; exit 1; }
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || { echo "No es un repo git: $REPO" >&2; exit 1; }
cd "$(git rev-parse --show-toplevel)" || exit 1
REPO="$PWD"
git rev-parse --verify -q "$RAMA^{commit}" >/dev/null || { echo "La rama '$RAMA' no existe." >&2; exit 1; }

CSV_OBJETIVO="${CSV_OBJETIVO//\\//}"
while [[ "$CSV_OBJETIVO" == ./* ]]; do CSV_OBJETIVO="${CSV_OBJETIVO#./}"; done
CSV_OBJETIVO="${CSV_OBJETIVO#/}"

PY_OBJETIVO="${PY_OBJETIVO//\\//}"
while [[ "$PY_OBJETIVO" == ./* ]]; do PY_OBJETIVO="${PY_OBJETIVO#./}"; done
PY_OBJETIVO="${PY_OBJETIVO#/}"

CSV_DEST_DIR=""
CSV_BASE_NAME=""
CSV_DEST_REL=""
if [[ -n "$CSV_OBJETIVO" ]]; then
  if [[ "$CSV_OBJETIVO" == */* ]]; then
    CSV_DEST_DIR="${CSV_OBJETIVO%/*}"
    CSV_BASE_NAME="${CSV_OBJETIVO##*/}"
    CSV_DEST_REL="$CSV_OBJETIVO"
  elif [[ -f "$CSV_OBJETIVO" && ! -f "$DIRECTORIO_SRC/$CSV_OBJETIVO" ]]; then
    CSV_DEST_DIR="."
    CSV_BASE_NAME="$CSV_OBJETIVO"
    CSV_DEST_REL="$CSV_OBJETIVO"
  else
    CSV_DEST_DIR="$DIRECTORIO_SRC"
    CSV_BASE_NAME="$CSV_OBJETIVO"
    CSV_DEST_REL="$DIRECTORIO_SRC/$CSV_OBJETIVO"
  fi
fi

case "$SALIDA/" in
  "$REPO"/*) echo "ERROR: SALIDA no puede estar dentro del repo." >&2; exit 1 ;;
esac

# --------------------------------- Funciones ---------------------------------
copiar_a() {  # copiar_a BASE_ORIGEN BASE_DESTINO RUTA_RELATIVA
  ( cd "$1" && cp -a --parents "$3" "$2/" )
}

FIJOS_TODOS=()
descubrir() {
  FIJOS_TODOS=()
  local -A visto=()
  local p
  for p in "${ARCHIVOS_FIJOS[@]}"; do visto["$p"]=1; FIJOS_TODOS+=("$p"); done
  if [[ -n "$PY_OBJETIVO" && -z "${visto[$PY_OBJETIVO]:-}" ]]; then
    visto["$PY_OBJETIVO"]=1
    FIJOS_TODOS+=("$PY_OBJETIVO")
  fi
  while IFS= read -r -d '' p; do
    p="${p#./}"
    [[ -n "${visto[$p]:-}" ]] && continue
    visto["$p"]=1; FIJOS_TODOS+=("$p")
  done < <(
    find . \( -name .git -o -name venv -o -name .venv -o -name env -o -name node_modules \
              -o -name __pycache__ -o -name site-packages -o -name staticfiles \) -prune -o \
         \( -type d -name tests -print0 -prune \) -o \
         \( -type f \( -name 'tests.py' -o -name 'test_*.py' -o -name '*_tests.py' \
                       -o -name 'conftest.py' \) -print0 \)
  )
}

FIJOS_OK=()
tomar_snapshot() {  # tomar_snapshot [DIR_BASE]
  local src_dir="${1:-$PWD}"
  local prev_pwd="$PWD"
  cd "$src_dir" || return 1
  descubrir
  FIJOS_OK=()
  local p
  for p in "${FIJOS_TODOS[@]}"; do
    if [[ -e "$p" ]]; then
      copiar_a "$PWD" "$SNAP" "$p"
      FIJOS_OK+=("$p")
    else
      echo "!! Aviso: no existe '$p' en la fuente '$FUENTE', se omite." >&2
    fi
  done
  cd "$prev_pwd" || return 1
}

restaurar_fijos() {
  (( ${#FIJOS_OK[@]} == 0 )) && return 0
  rm -rf -- "${FIJOS_OK[@]}"
  ( cd "$SNAP" && cp -a --parents "${FIJOS_OK[@]}" "$WORKTREE/" )
}

IGNORED_KEPT=()
copiar_ignorados_config() {
  IGNORED_KEPT=()
  local p size
  while IFS= read -r -d '' p; do
    case "$p" in
      .venv/*|venv/*|env/*|node_modules/*|__pycache__/*|*/__pycache__/*|.pytest_cache/*|.mypy_cache/*|.tox/*|.ruff_cache/*|staticfiles/*|*/site-packages/*|dist/*|build/*|.git/*|.idea/*|.vscode/*|htmlcov/*)
        continue ;;
      *.pyc|*.pyo|*.csv|*.log|*.sqlite3|*.sqlite|*.db)
        continue ;;
    esac
    [[ -n "${VENV_REL:-}" && ( "$p" == "$VENV_REL" || "$p" == "$VENV_REL/"* ) ]] && continue
    [[ -f "$REPO/$p" ]] || continue
    case "${p##*/}" in
      .env|.env.*|local_settings.py|settings_local.py|*.ini|*.cfg|*.toml|*.yaml|*.yml|*.json|*.pem|*.key)
        size="$(wc -c < "$REPO/$p" 2>/dev/null || echo 9999999)"
        (( size <= 2097152 )) || continue
        if [[ ! -e "$WORKTREE/$p" ]]; then
          copiar_a "$REPO" "$WORKTREE" "$p"
          IGNORED_KEPT+=("$p")
        fi
        ;;
    esac
  done < <(git -C "$REPO" ls-files --others --ignored --exclude-standard -z 2>/dev/null)
}

crear_worktree() {  # crear_worktree REF_INICIAL
  local init_ref="$1"
  local wt_base=""
  if [[ -n "$WORKTREE_BASE" ]]; then
    mkdir -p "$WORKTREE_BASE" || { echo "ERROR: no se pudo crear WORKTREE_BASE='$WORKTREE_BASE'." >&2; exit 1; }
    wt_base="$WORKTREE_BASE"
  elif [[ -d /dev/shm && -w /dev/shm ]]; then
    local avail_mb need_mb
    avail_mb="$(df -Pm /dev/shm 2>/dev/null | awk 'NR==2 {print $4}')"
    need_mb="$(git -C "$REPO" ls-tree -r -l "$init_ref" 2>/dev/null | awk '{s+=$4} END {print int(s/1048576)+128}')"
    if [[ "$avail_mb" =~ ^[0-9]+$ && "$need_mb" =~ ^[0-9]+$ ]] && (( avail_mb >= need_mb )); then
      wt_base="/dev/shm"
    fi
  fi
  [[ -z "$wt_base" ]] && wt_base="${TMPDIR:-/tmp}"

  WORKTREE_ROOT="$(mktemp -d "${wt_base%/}/pytest_history_oev_wt.XXXXXX")" || {
    echo "ERROR: no se pudo crear directorio temporal en $wt_base." >&2
    exit 1
  }
  WORKTREE="$WORKTREE_ROOT/repo"
  STARTED=1

  if ! git -C "$REPO" worktree add -q --detach "$WORKTREE" "$init_ref"; then
    rm -rf -- "$WORKTREE_ROOT"
    WORKTREE_ROOT=""
    WORKTREE=""
    if [[ "$wt_base" == "/dev/shm" ]]; then
      wt_base="${TMPDIR:-/tmp}"
      WORKTREE_ROOT="$(mktemp -d "${wt_base%/}/pytest_history_oev_wt.XXXXXX")" || exit 1
      WORKTREE="$WORKTREE_ROOT/repo"
      git -C "$REPO" worktree add -q --detach "$WORKTREE" "$init_ref" || {
        echo "ERROR: no se pudo crear git worktree temporal para '$init_ref'." >&2
        exit 1
      }
    else
      echo "ERROR: no se pudo crear git worktree temporal para '$init_ref'." >&2
      exit 1
    fi
  fi

  CURRENT_WT_SHA="$(git -C "$WORKTREE" rev-parse HEAD)"
  cat > "$STATE_FILE" <<EOF
PID=$$
ORIG_REF=$ORIG_REF
RAMA=$RAMA
WORKTREE=$WORKTREE
WORKTREE_ROOT=$WORKTREE_ROOT
STASHED=0
STASH_MSG=
SALIDA=$SALIDA
VENV_REL=$VENV_REL
DIRECTORIO_SRC=$DIRECTORIO_SRC
CSV_DEST_REL=$CSV_DEST_REL
EOF
  copiar_ignorados_config
  echo ">> Worktree temporal creado en: $WORKTREE"
}

limpiar_arbol() {
  git reset --hard -q
  local -a clean_args=(-fdq)
  local p
  for p in "${IGNORED_KEPT[@]}"; do
    clean_args+=(-e "/$p")
  done
  git clean "${clean_args[@]}"
}

buscar_csv_en_dir() {  # buscar_csv_en_dir DIRECTORIO HISTORIA
  python3 - "$1" "$2" <<'PY'
import os, re, sys

directorio, historia = sys.argv[1], sys.argv[2].strip()
if not os.path.isdir(directorio):
    sys.exit(0)

archivos = sorted(f for f in os.listdir(directorio) if f.lower().endswith(".csv"))
if not archivos:
    sys.exit(0)

hist_low = historia.lower()

exactos = [os.path.join(directorio, f) for f in archivos if os.path.splitext(f)[0].lower() == hist_low]
if exactos:
    print("\n".join(exactos))
    sys.exit(0)

m = re.match(r'^([a-z]+)[-_]?0*(\d+)$', hist_low)
if m:
    pref, num = m.group(1), str(int(m.group(2)))
    patron = re.compile(rf'(^|[^a-z]){re.escape(pref)}[-_]?0*{num}([^a-z0-9]|$)', re.IGNORECASE)
else:
    partes = [re.escape(p) for p in re.split(r'[-_]+', hist_low) if p]
    if not partes:
        sys.exit(0)
    patron = re.compile(rf'(^|[^a-z0-9]){"[-_]?".join(partes)}([^a-z0-9]|$)', re.IGNORECASE)

coincidencias = [
    os.path.join(directorio, f)
    for f in archivos
    if patron.search(os.path.splitext(f)[0])
]
if coincidencias:
    print("\n".join(coincidencias))
PY
}

resolver_selectores_tests() {  # resolver_selectores_tests SNAP_DIR PLAN_JSON HISTORIA PY_OBJETIVO [RAW_SELECTORS...]
  python3 - "$@" <<'PY'
import ast, json, os, re, sys

snap_dir = sys.argv[1]
plan_path = sys.argv[2]
historia = sys.argv[3].strip().lower()
py_objetivo = sys.argv[4].strip().replace("\\", "/")
while py_objetivo.startswith("./"):
    py_objetivo = py_objetivo[2:]
py_objetivo = py_objetivo.lstrip("/")
raw_args = sys.argv[5:]

selectores = []
for raw in raw_args:
    for part in raw.split(","):
        part = part.strip()
        if part and part not in selectores:
            selectores.append(part)

if not selectores and not py_objetivo:
    with open(plan_path, "w", encoding="utf-8") as f:
        json.dump({"pytest_targets": [], "k_expr": "", "selector_groups": [], "notices": []}, f)
    sys.exit(0)

skip_dirs = {".git", "venv", ".venv", "env", "node_modules", "__pycache__", "site-packages", "staticfiles"}

def extraer_markers(decorators):
    marks = set()
    for dec in decorators:
        node = dec.func if isinstance(dec, ast.Call) else dec
        partes = []
        cur = node
        while isinstance(cur, ast.Attribute):
            partes.append(cur.attr)
            cur = cur.value
        if isinstance(cur, ast.Name):
            partes.append(cur.id)
        partes.reverse()
        if len(partes) >= 2 and partes[-2] == "mark":
            marks.add(partes[-1].lower())
    return marks

def extraer_pytestmark_modulo(tree):
    marks = set()
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign):
            for t in stmt.targets:
                if isinstance(t, ast.Name) and t.id == "pytestmark":
                    vals = stmt.value.elts if isinstance(stmt.value, (ast.List, ast.Tuple)) else [stmt.value]
                    marks |= extraer_markers(vals)
    return marks

# Indexar archivos .py en $SNAP
py_files = {}  # rel_path -> {"funcs": [...], "classes": {cls: {"marks": set, "methods": [...]}}}
for root, dirs, files in os.walk(snap_dir):
    dirs[:] = [d for d in sorted(dirs) if d not in skip_dirs]
    for fn in sorted(files):
        if not fn.endswith(".py"):
            continue
        full = os.path.join(root, fn)
        rel = os.path.relpath(full, snap_dir).replace(os.sep, "/")
        try:
            with open(full, "r", encoding="utf-8-sig", errors="replace") as f:
                tree = ast.parse(f.read(), filename=rel)
        except Exception:
            continue
        mod_marks = extraer_pytestmark_modulo(tree)
        info = {"funcs": [], "classes": {}}
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                info["funcs"].append({
                    "name": node.name,
                    "nodeid": f"{rel}::{node.name}",
                    "marks": mod_marks | extraer_markers(node.decorator_list),
                })
            elif isinstance(node, ast.ClassDef):
                c_marks = mod_marks | extraer_markers(node.decorator_list)
                methods = []
                for sub in node.body:
                    if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        methods.append({
                            "name": sub.name,
                            "nodeid": f"{rel}::{node.name}::{sub.name}",
                            "marks": c_marks | extraer_markers(sub.decorator_list),
                        })
                info["classes"][node.name] = {"marks": c_marks, "methods": methods}
        py_files[rel] = info

def expandir_archivo_para_gaps(rel, grupos):
    info = py_files.get(rel)
    if not info:
        grupos.append({"mode": "any", "candidates": [rel], "is_k_pattern": False})
        return
    todos = []
    for fn in info["funcs"]:
        if fn["name"].startswith("test_"):
            todos.append(fn)
    for cname, cinfo in info["classes"].items():
        for m in cinfo["methods"]:
            if m["name"].startswith("test_"):
                todos.append(m)
    if not todos:
        grupos.append({"mode": "any", "candidates": [rel], "is_k_pattern": False})
        return
    if historia:
        filtrados = [t for t in todos if historia in t["marks"]]
        if filtrados:
            for t in filtrados:
                grupos.append({"mode": "any", "candidates": [t["nodeid"]], "is_k_pattern": False})
        else:
            grupos.append({"mode": "any", "candidates": [t["nodeid"] for t in todos], "is_k_pattern": False})
    else:
        for t in todos:
            grupos.append({"mode": "any", "candidates": [t["nodeid"]], "is_k_pattern": False})

def expandir_clase_para_gaps(rel, cname, grupos):
    cinfo = py_files.get(rel, {}).get("classes", {}).get(cname)
    if not cinfo:
        grupos.append({"mode": "any", "candidates": [f"{rel}::{cname}"], "is_k_pattern": False})
        return
    metodos = [m for m in cinfo["methods"] if m["name"].startswith("test_")]
    if not metodos:
        grupos.append({"mode": "any", "candidates": [f"{rel}::{cname}"], "is_k_pattern": False})
        return
    if historia:
        filtrados = [m for m in metodos if historia in m["marks"]]
        if filtrados:
            for m in filtrados:
                grupos.append({"mode": "any", "candidates": [m["nodeid"]], "is_k_pattern": False})
        else:
            grupos.append({"mode": "any", "candidates": [m["nodeid"] for m in metodos], "is_k_pattern": False})
    else:
        for m in metodos:
            grupos.append({"mode": "any", "candidates": [m["nodeid"]], "is_k_pattern": False})

pytest_targets = []
k_patterns = []
selector_groups = []
notices = []

def agregar_target(t):
    if t not in pytest_targets:
        pytest_targets.append(t)

if py_objetivo:
    if py_objetivo in py_files:
        py_files = {py_objetivo: py_files[py_objetivo]}
    if not selectores:
        agregar_target(py_objetivo)
        expandir_archivo_para_gaps(py_objetivo, selector_groups)
        with open(plan_path, "w", encoding="utf-8") as f:
            json.dump({
                "pytest_targets": pytest_targets,
                "k_expr": "",
                "selector_groups": selector_groups,
                "notices": notices,
            }, f)
        sys.exit(0)

ident_re = re.compile(r'^[A-Za-z_][A-Za-z0-9_]*$')

for sel in selectores:
    m_param = re.match(r'^([^\[]+)(\[.*\])$', sel)
    base, param = (m_param.group(1).strip(), m_param.group(2)) if m_param else (sel, "")
    base_norm = base[2:] if base.startswith("./") else base

    # 1) Nodeid con ruta de archivo explícita o ruta directa en $SNAP
    if "::" in base_norm:
        file_part, item_part = base_norm.split("::", 1)
        if os.path.isfile(os.path.join(snap_dir, file_part)):
            target = f"{file_part}::{item_part}{param}"
            agregar_target(target)
            if not param and "::" not in item_part and item_part in py_files.get(file_part, {}).get("classes", {}):
                expandir_clase_para_gaps(file_part, item_part, selector_groups)
            else:
                selector_groups.append({"mode": "any", "candidates": [target], "is_k_pattern": False})
            continue

        # 2) basename.py::item o Clase::metodo
        encontrados = []
        if file_part.endswith(".py"):
            for rel, info in py_files.items():
                if os.path.basename(rel) == file_part:
                    encontrados.append((rel, item_part))
        else:
            # Clase::metodo
            for rel, info in py_files.items():
                if file_part in info["classes"]:
                    for m in info["classes"][file_part]["methods"]:
                        if m["name"] == item_part:
                            encontrados.append((rel, f"{file_part}::{item_part}"))

        if encontrados:
            cands = []
            for rel, item in encontrados:
                t = f"{rel}::{item}{param}"
                agregar_target(t)
                cands.append(t)
            selector_groups.append({"mode": "any", "candidates": cands, "is_k_pattern": False})
            continue

        # Si parece un nodeid explícito aunque no esté en $SNAP, pasarlo tal cual a pytest
        if "/" in file_part or file_part.endswith(".py"):
            target = f"{base_norm}{param}"
            agregar_target(target)
            selector_groups.append({"mode": "any", "candidates": [target], "is_k_pattern": False})
            notices.append(f"Selector '{sel}' no encontrado en el snapshot actual; se pasará directamente a pytest.")
            continue

    # 3) Ruta de archivo o directorio existente en $SNAP
    full_base = os.path.join(snap_dir, base_norm)
    if not param and os.path.exists(full_base):
        agregar_target(base_norm)
        if os.path.isfile(full_base) and base_norm.endswith(".py"):
            expandir_archivo_para_gaps(base_norm, selector_groups)
        elif os.path.isdir(full_base):
            pref = base_norm.rstrip("/") + "/"
            rels = [r for r in sorted(py_files) if r.startswith(pref)]
            for r in rels:
                expandir_archivo_para_gaps(r, selector_groups)
        continue

    # 4) Nombre de archivo .py por basename
    if not param and base_norm.endswith(".py") and "/" not in base_norm:
        matches = [r for r in sorted(py_files) if os.path.basename(r) == base_norm]
        if matches:
            for r in matches:
                agregar_target(r)
                expandir_archivo_para_gaps(r, selector_groups)
            continue

    # 5) Identificador simple: función, método o clase en los tests de $SNAP
    if ident_re.match(base_norm):
        cands_func = []
        cands_cls = []
        for rel, info in py_files.items():
            for fn in info["funcs"]:
                if fn["name"] == base_norm:
                    cands_func.append(f"{fn['nodeid']}{param}")
            for cname, cinfo in info["classes"].items():
                if not param and cname == base_norm:
                    cands_cls.append((rel, cname))
                for m in cinfo["methods"]:
                    if m["name"] == base_norm:
                        cands_func.append(f"{m['nodeid']}{param}")
        if cands_func:
            for c in cands_func:
                agregar_target(c)
            selector_groups.append({"mode": "any", "candidates": cands_func, "is_k_pattern": False})
            continue
        if cands_cls:
            for rel, cname in cands_cls:
                agregar_target(f"{rel}::{cname}")
                expandir_clase_para_gaps(rel, cname, selector_groups)
            continue
        if py_objetivo and os.path.isfile(os.path.join(snap_dir, py_objetivo)):
            target = f"{py_objetivo}::{base_norm}{param}"
            agregar_target(target)
            selector_groups.append({"mode": "any", "candidates": [target], "is_k_pattern": False})
            continue

    # 6) Respaldo: expresión/patrón para pytest -k
    k_patterns.append(sel)
    selector_groups.append({"mode": "any", "candidates": [sel], "is_k_pattern": True})
    notices.append(f"Selector '{sel}' no coincide con un nodo exacto en el snapshot; se aplicará mediante '-k'.")

# Si se mezclaron nodeids exactos con patrones -k, unificamos en -k para no excluir los patrones
if pytest_targets and k_patterns:
    extra_k = []
    for t in pytest_targets:
        if "::" in t:
            extra_k.append(t.split("::", 1)[1].replace("::", " and "))
        else:
            extra_k.append(os.path.splitext(os.path.basename(t))[0])
    todos_k = extra_k + k_patterns
    k_expr = " or ".join(f"({x})" for x in todos_k) if len(todos_k) > 1 else todos_k[0]
    pytest_targets = []
    notices.append("Se combinaron selectores exactos y patrones libres; se unificaron en '-k'.")
elif k_patterns:
    k_expr = " or ".join(f"({x})" for x in k_patterns) if len(k_patterns) > 1 else k_patterns[0]
else:
    k_expr = ""

with open(plan_path, "w", encoding="utf-8") as f:
    json.dump({
        "pytest_targets": pytest_targets,
        "k_expr": k_expr,
        "selector_groups": selector_groups,
        "notices": notices,
    }, f)
PY
}

obtener_commits_faltantes() {  # obtener_commits_faltantes RAMA_FILE PLAN_JSON COL_COMMIT COL_TEST CSV1 [CSV2...]
  python3 - "$@" <<'PY'
import csv, json, os, re, sys

rama_commits_path = sys.argv[1]
plan_path = sys.argv[2]
col_commit_env = sys.argv[3].strip()
col_test_env = sys.argv[4].strip()
csv_paths = [p for p in sys.argv[5:] if os.path.isfile(p)]

with open(rama_commits_path, "r", encoding="utf-8") as f:
    rama_commits = [line.strip().lower() for line in f if line.strip()]
hex_re = re.compile(r"^[0-9a-fA-F]{6,40}$")

with open(plan_path, "r", encoding="utf-8") as f:
    plan = json.load(f)
selector_groups = plan.get("selector_groups", [])

if not csv_paths:
    print("OK")
    for c in rama_commits:
        print(c)
    sys.exit(0)

exactas_commit = {"git_version", "commit", "commit_hash", "git_commit", "commit_sha", "sha", "hash", "commit_id", "version_git"}
parciales_commit = ("git_version", "commit", "sha", "hash", "version", "rev")

p1_test = {"nodeid", "node_id", "test_id", "id_test", "pytest_nodeid", "full_test_name"}
p2_test = {
    "nombre_caso_prueba", "test", "test_name", "nombre_test", "nombre_prueba", "prueba",
    "test_case", "testcase", "caso", "caso_prueba", "caso_de_prueba", "case", "funcion",
    "function", "func", "metodo", "method", "item", "name", "nombre"
}
p3_test_inc = ("nodeid", "node_id", "test", "prueba", "caso", "func", "method", "metodo", "item")
p3_test_exc = (
    "commit", "hash", "sha", "git", "version", "rev", "fecha", "date", "time", "tiempo",
    "duration", "duracion", "ms", "seg", "sec", "status", "estado", "result", "resultado",
    "pass", "fail", "skip", "err", "ok", "exit", "code", "rc", "run", "ejecucion", "iter",
    "mem", "ram", "cpu", "mb", "kb", "byte", "count", "total", "num", "avg", "mean",
    "min", "max", "std", "med", "p95", "p99", "story", "historia", "marker", "suite",
    "modulo", "module", "archivo", "file", "clase", "class", "autor", "author", "msg",
    "mensaje", "asunto", "subject", "branch", "rama"
)
qual_file = {"archivo", "file", "filename", "module", "modulo", "ruta", "path"}
qual_class = {"clase", "class", "classname", "test_class"}

def detectar_cols_commit(header_low, datos):
    if col_commit_env:
        if col_commit_env.isdigit() and int(col_commit_env) < len(header_low):
            return [int(col_commit_env)], True
        for i, h in enumerate(header_low):
            if h == col_commit_env.lower():
                return [i], True
    cols = [i for i, h in enumerate(header_low) if h in exactas_commit]
    for i, h in enumerate(header_low):
        if i not in cols and any(k in h for k in parciales_commit):
            cols.append(i)
    usar = False
    for fila in datos:
        for idx in cols:
            if idx < len(fila) and hex_re.match(fila[idx].strip()):
                usar = True
                break
        if usar:
            break
    return cols, usar

def detectar_cols_test(header_low, commit_cols):
    if col_test_env:
        if col_test_env.isdigit() and int(col_test_env) < len(header_low):
            return int(col_test_env), [int(col_test_env)]
        for i, h in enumerate(header_low):
            if h == col_test_env.lower():
                return i, [i]
    cset = set(commit_cols)
    prim = None
    for i, h in enumerate(header_low):
        if i not in cset and h in p1_test:
            return i, [i]
    for i, h in enumerate(header_low):
        if i not in cset and h in p2_test:
            prim = i
            break
    if prim is None:
        p3_exc_set = set(p3_test_exc)
        for i, h in enumerate(header_low):
            tokens = set(re.split(r'[^a-z0-9]+', h))
            if i not in cset and any(k in h for k in p3_test_inc) and not (tokens & p3_exc_set):
                prim = i
                break
    if prim is None:
        return None, []
    cols = []
    for i, h in enumerate(header_low):
        if i != prim and i not in cset and h in qual_file:
            cols.append(i)
            break
    for i, h in enumerate(header_low):
        if i != prim and i not in cset and h in qual_class:
            cols.append(i)
            break
    cols.append(prim)
    return prim, cols

cache_rama = {}
def idx_en_rama(val):
    v = val.strip().lower()
    if v in cache_rama:
        return cache_rama[v]
    if not hex_re.match(v):
        cache_rama[v] = None
        return None
    matches = [i for i, c in enumerate(rama_commits) if c.startswith(v) or v.startswith(c)]
    res = None
    if len(matches) == 1:
        res = matches[0]
    elif matches:
        res = next((i for i in matches if rama_commits[i] == v), matches[-1])
    cache_rama[v] = res
    return res

def leer_filas(path):
    with open(path, "r", encoding="utf-8-sig", errors="replace", newline="") as f:
        muestra = f.read(4096)
        f.seek(0)
        if not muestra.strip():
            return None, []
        primera = next((ln for ln in muestra.splitlines() if ln.strip()), "")
        delim = ";" if primera.count(";") > primera.count(",") else ","
        filas = [r for r in csv.reader(f, delimiter=delim) if any(c.strip() for c in r)]
    if len(filas) < 2:
        return (filas[0] if filas else None), []
    return filas[0], filas[1:]

por_csv = []
union_commits_tests = {}  # idx -> set of strings
algun_test_col = False

for path in csv_paths:
    header, datos = leer_filas(path)
    if not header or not datos:
        por_csv.append((path, "EMPTY", set()))
        continue
    header_low = [h.strip().lower() for h in header]
    c_cols, usar_c = detectar_cols_commit(header_low, datos)
    prim_t, t_cols = detectar_cols_test(header_low, c_cols if usar_c else [])
    if prim_t is not None:
        algun_test_col = True

    vistos = set()
    sin_match_en_rama = 0
    for fila in datos:
        r_idx = None
        if usar_c:
            for idx in c_cols:
                if idx < len(fila):
                    v = fila[idx].strip()
                    if hex_re.match(v):
                        r_idx = idx_en_rama(v)
                        if r_idx is None:
                            sin_match_en_rama += 1
                        break
        else:
            for cell in fila:
                v = cell.strip()
                if hex_re.match(v):
                    r_idx = idx_en_rama(v)
                    if r_idx is not None:
                        break
        if r_idx is None:
            continue
        vistos.add(r_idx)
        bucket = union_commits_tests.setdefault(r_idx, set())
        if prim_t is not None and prim_t < len(fila):
            pv = fila[prim_t].strip()
            if pv:
                bucket.add(pv)
            if len(t_cols) > 1:
                comp = "::".join(fila[i].strip() for i in t_cols if i < len(fila) and fila[i].strip())
                if comp:
                    bucket.add(comp)

    if not vistos and sin_match_en_rama > 0:
        por_csv.append((path, "NO_MATCH", set()))
    elif not vistos:
        por_csv.append((path, "NO_HASH", set()))
    else:
        por_csv.append((path, "OK", vistos))

def norm_path(s):
    s = s.strip().replace("\\", "/")
    return s[2:] if s.startswith("./") else s

def sin_param(s):
    idx = s.find("[")
    return s[:idx] if idx != -1 else s

def coincide_candidato(cand, seen_val, is_k_pattern):
    c = norm_path(cand).lower()
    sv = norm_path(seen_val).lower()
    if is_k_pattern:
        # Si es expresión booleana de pytest -k, no arriesgar omitir commits
        if re.search(r'(^|\s)(and|or|not)(\s|$)', c) or "(" in c or ")" in c:
            return False
        return c in sv

    tiene_param = "[" in c
    sv_cmp = sv if tiene_param else sin_param(sv)
    c_cmp = c

    if sv_cmp == c_cmp:
        return True

    # Generar variantes válidas del candidato (full, basename::item, Clase::func, func)
    variantes = {c_cmp}
    if "::" in c_cmp:
        partes = c_cmp.split("::")
        file_p, resto = partes[0], partes[1:]
        base_f = os.path.basename(file_p)
        variantes.add("::".join([base_f] + resto))
        variantes.add("::".join(resto))
        variantes.add(resto[-1])
        if len(resto) >= 2:
            variantes.add("::".join(resto[-2:]))
    return sv_cmp in variantes

# Caso A: con --test -> revisar qué commits faltan para los tests pedidos
if selector_groups:
    if not algun_test_col and any(st == "OK" for _, st, _ in por_csv):
        print("WARN_NO_TEST_COL")
        cubiertos = set().union(*(s for _, st, s in por_csv if st == "OK"))
        for i, sha in enumerate(rama_commits):
            if i not in cubiertos:
                print(sha)
        sys.exit(0)

    print("OK")
    for i, sha in enumerate(rama_commits):
        seen_set = union_commits_tests.get(i, set())
        if not seen_set:
            print(sha)
            continue
        completo = True
        for grp in selector_groups:
            cands = grp.get("candidates", [])
            is_k = grp.get("is_k_pattern", False)
            if not any(coincide_candidato(cand, sv, is_k) for cand in cands for sv in seen_set):
                completo = False
                break
        if not completo:
            print(sha)
    sys.exit(0)

# Caso B: sin --test -> revisar commits faltantes del/los CSV
if len(por_csv) > 1:
    estados = [st for _, st, _ in por_csv]
    conjuntos = [s for _, st, s in por_csv if st == "OK"]
    hay_error = any(st in ("NO_MATCH", "NO_HASH") for st in estados)
    hay_vacio = any(st == "EMPTY" for st in estados)
    diferentes = len(conjuntos) > 1 and any(s != conjuntos[0] for s in conjuntos[1:])
    if hay_error or diferentes or (conjuntos and hay_vacio):
        print("CONFLICT")
        for path, st, s in por_csv:
            bn = os.path.basename(path)
            if st == "OK":
                print(f"  - {bn}: {len(s)}/{len(rama_commits)} commits registrados")
            elif st == "EMPTY":
                print(f"  - {bn}: vacío")
            else:
                print(f"  - {bn}: sin commits válidos en la rama ({st})")
        sys.exit(0)
    cubiertos = conjuntos[0] if conjuntos else set()
else:
    path, st, cubiertos = por_csv[0]
    if st in ("NO_MATCH", "NO_HASH"):
        print(f"ERROR {st} {os.path.basename(path)}")
        sys.exit(0)

print("OK")
for i, sha in enumerate(rama_commits):
    if i not in cubiertos:
        print(sha)
PY
}

reemplazar_commit_en_csv() {  # reemplazar_commit_en_csv RAMA_FILE ORIG_CSV NEW_CSV TARGET_SHA WIPE_COMMIT COL_COMMIT COL_TEST FILTRO_TESTS STRICT_TESTS
  python3 - "$1" "$2" "$3" "$4" "$5" "$6" "$7" "${8:-0}" "${9:-}" <<'PY'
import csv, os, re, sys, tempfile

rama_commits_path = sys.argv[1]
orig_path = sys.argv[2]
new_path = sys.argv[3]
target_sha = sys.argv[4].strip().lower()
wipe_commit = sys.argv[5] == "1"
col_commit_env = sys.argv[6].strip()
col_test_env = sys.argv[7].strip()
filtro_tests_activo = sys.argv[8] == "1"
strict_tests_raw = sys.argv[9].strip()

with open(rama_commits_path, "r", encoding="utf-8") as f:
    rama_commits = [line.strip().lower() for line in f if line.strip()]

allowed_strict = [p.strip() for p in strict_tests_raw.split(",") if p.strip()]
strict_mode = bool(allowed_strict)

# Blindaje absoluto: con filtro de tests o modo estricto JAMÁS se borra un commit entero
if filtro_tests_activo or strict_mode:
    wipe_commit = False

hex_re = re.compile(r"^[0-9a-fA-F]{6,40}$")

exactas_commit = {"git_version", "commit", "commit_hash", "git_commit", "commit_sha", "sha", "hash", "commit_id", "version_git"}
parciales_commit = ("git_version", "commit", "sha", "hash", "version", "rev")

p1_test = {"nodeid", "node_id", "test_id", "id_test", "pytest_nodeid", "full_test_name"}
p2_test = {
    "nombre_caso_prueba", "test", "test_name", "nombre_test", "nombre_prueba", "prueba",
    "test_case", "testcase", "caso", "caso_prueba", "caso_de_prueba", "case", "funcion",
    "function", "func", "metodo", "method", "item", "name", "nombre"
}
p3_test_inc = ("nodeid", "node_id", "test", "prueba", "caso", "func", "method", "metodo", "item")
p3_test_exc = {
    "commit", "hash", "sha", "git", "version", "rev", "fecha", "date", "time", "tiempo",
    "duration", "duracion", "ms", "seg", "sec", "status", "estado", "result", "resultado",
    "pass", "fail", "skip", "err", "ok", "exit", "code", "rc", "run", "ejecucion", "iter",
    "mem", "ram", "cpu", "mb", "kb", "byte", "count", "total", "num", "avg", "mean",
    "min", "max", "std", "med", "p95", "p99", "story", "historia", "marker", "suite",
    "modulo", "module", "archivo", "file", "clase", "class", "autor", "author", "msg",
    "mensaje", "asunto", "subject", "branch", "rama"
}
qual_file = {"archivo", "file", "filename", "module", "modulo", "ruta", "path"}
qual_class = {"clase", "class", "classname", "test_class"}

def leer_csv(path):
    if not os.path.isfile(path):
        return None, None, None, False, "\n"
    with open(path, "rb") as fb:
        raw = fb.read()
    if not raw.strip():
        return None, None, None, raw.startswith(b"\xef\xbb\xbf"), ("\r\n" if b"\r\n" in raw else "\n")
    has_bom = raw.startswith(b"\xef\xbb\xbf")
    line_ending = "\r\n" if b"\r\n" in raw else "\n"
    with open(path, "r", encoding="utf-8-sig", errors="replace", newline="") as f:
        muestra = f.read(4096)
        f.seek(0)
        primera = next((ln for ln in muestra.splitlines() if ln.strip()), "")
        delim = ";" if primera.count(";") > primera.count(",") else ","
        filas = [r for r in csv.reader(f, delimiter=delim) if any(c.strip() for c in r)]
    if len(filas) < 2:
        return (filas[0] if filas else None), [], delim, has_bom, line_ending
    return filas[0], filas[1:], delim, has_bom, line_ending

def detectar_cols_commit(header_low, rows):
    if col_commit_env:
        if col_commit_env.isdigit() and int(col_commit_env) < len(header_low):
            return [int(col_commit_env)], True
        for i, h in enumerate(header_low):
            if h == col_commit_env.lower():
                return [i], True
    cols = [i for i, h in enumerate(header_low) if h in exactas_commit]
    for i, h in enumerate(header_low):
        if i not in cols and any(k in h for k in parciales_commit):
            cols.append(i)
    for fila in rows:
        for idx in cols:
            if idx < len(fila) and hex_re.match(fila[idx].strip()):
                return cols, True
    return cols, False

def detectar_cols_test(header_low, commit_cols):
    if col_test_env:
        if col_test_env.isdigit() and int(col_test_env) < len(header_low):
            idx = int(col_test_env)
            return idx, [idx]
        for i, h in enumerate(header_low):
            if h == col_test_env.lower():
                return i, [i]
    cset = set(commit_cols)
    for i, h in enumerate(header_low):
        if i not in cset and h in p1_test:
            return i, [i]
    prim = None
    for i, h in enumerate(header_low):
        if i not in cset and h in p2_test:
            prim = i
            break
    if prim is None:
        for i, h in enumerate(header_low):
            tokens = set(re.split(r"[^a-z0-9]+", h))
            if i not in cset and any(k in h for k in p3_test_inc) and not (tokens & p3_test_exc):
                prim = i
                break
    if prim is None:
        return None, []
    cols = []
    for i, h in enumerate(header_low):
        if i != prim and i not in cset and h in qual_file:
            cols.append(i)
            break
    for i, h in enumerate(header_low):
        if i != prim and i not in cset and h in qual_class:
            cols.append(i)
            break
    cols.append(prim)
    return prim, cols

def norm_sel_name(s):
    s = s.strip().replace("\\", "/")
    if "::" in s:
        s = s.split("::")[-1]
    return s.lower()

def coincide_estricto(val):
    v = (val or "").strip().lower()
    if not v:
        return False
    v_short = v.split("::")[-1] if "::" in v else v
    for raw in allowed_strict:
        target = norm_sel_name(raw)
        if not target:
            continue
        if v == target or v_short == target:
            return True
        if "[" not in target and (v.startswith(target + "[") or v_short.startswith(target + "[")):
            return True
    return False

def escribir_atomico(path, header, rows, delim, has_bom, eol):
    enc_out = "utf-8-sig" if has_bom else "utf-8"
    dir_orig = os.path.dirname(path) or "."
    os.makedirs(dir_orig, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".merge_csv_", dir=dir_orig)
    try:
        with os.fdopen(fd, "w", encoding=enc_out, newline="") as f:
            writer = csv.writer(f, delimiter=delim, lineterminator=eol)
            writer.writerow(header)
            writer.writerows(rows)
        os.replace(tmp_path, path)
    except Exception:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        raise

new_header, new_rows, new_delim, new_bom, new_eol = leer_csv(new_path)
if not new_header or not new_rows:
    print("EMPTY_NEW 0 0 0")
    sys.exit(0)

# Si el CSV destino todavía no existe, crear filtrando en modo estricto
orig_header, orig_rows, orig_delim, orig_bom, orig_eol = leer_csv(orig_path)
if not orig_header or not orig_rows:
    rows_to_create = new_rows
    if strict_mode:
        nh_low = [h.strip().lower() for h in new_header]
        nc_cols, nc_use = detectar_cols_commit(nh_low, new_rows)
        n_prim, _ = detectar_cols_test(nh_low, nc_cols if nc_use else [])
        if n_prim is None:
            print("ERROR_NO_TESTCOL 0 0 0")
            sys.exit(0)
        rows_to_create = [r for r in new_rows if n_prim < len(r) and coincide_estricto(r[n_prim])]
        if not rows_to_create:
            print("EMPTY_NEW 0 0 0")
            sys.exit(0)
    escribir_atomico(orig_path, new_header, rows_to_create, new_delim or ",", new_bom, new_eol)
    print(f"CREATED 0 {len(rows_to_create)} 0")
    sys.exit(0)

# Si el esquema nuevo eliminó columnas (p. ej. duracion_total), migrar orig al esquema nuevo
oh_clean = [h.strip() for h in orig_header]
nh_clean = [h.strip() for h in new_header]
if oh_clean != nh_clean:
    orig_map = {col.lower(): idx for idx, col in enumerate(oh_clean)}
    if all(col.lower() in orig_map for col in nh_clean):
        orig_rows = [
            [fila[orig_map[col.lower()]] if orig_map[col.lower()] < len(fila) else "" for col in nh_clean]
            for fila in orig_rows
        ]
        orig_header = list(new_header)

encabezado_low = [h.strip().lower() for h in orig_header]
cols_prioritarias, usar_prioritarias = detectar_cols_commit(encabezado_low, orig_rows)
prim_test_col, test_key_cols = detectar_cols_test(encabezado_low, cols_prioritarias if usar_prioritarias else [])

# NUNCA hacer fallback a borrado de commit completo cuando hay filtro de test o modo estricto
if (filtro_tests_activo or strict_mode) and (prim_test_col is None or not test_key_cols):
    print("ERROR_NO_TESTCOL 0 0 0")
    sys.exit(0)

cache_rama = {}
def idx_en_rama(val):
    v = val.strip().lower()
    if v in cache_rama:
        return cache_rama[v]
    if not hex_re.match(v):
        cache_rama[v] = None
        return None
    matches = [i for i, c in enumerate(rama_commits) if c.startswith(v) or v.startswith(c)]
    res = None
    if len(matches) == 1:
        res = matches[0]
    elif matches:
        res = next((i for i in matches if rama_commits[i] == v), matches[-1])
    cache_rama[v] = res
    return res

def coincide_target(val):
    if not val:
        return False
    v = val.strip().lower()
    return bool(hex_re.match(v)) and (target_sha.startswith(v) or v.startswith(target_sha))

def extraer_hash_fila(fila):
    if usar_prioritarias:
        for idx in cols_prioritarias:
            if idx < len(fila):
                v = fila[idx].strip().lower()
                if hex_re.match(v):
                    return v
        return None
    for cell in fila:
        v = cell.strip().lower()
        if hex_re.match(v) and (coincide_target(v) or idx_en_rama(v) is not None):
            return v
    return None

def extraer_test_primario(fila):
    if prim_test_col is None or prim_test_col >= len(fila):
        return ""
    return fila[prim_test_col].strip()

def extraer_test_key(fila):
    return tuple((fila[idx].strip().lower() if idx < len(fila) else "") for idx in test_key_cols)

def normalizar_filas_nuevas(oh, nh, rows):
    oh_clean = [h.strip() for h in oh]
    nh_clean = [h.strip() for h in nh]
    if oh_clean == nh_clean:
        return rows
    mapa = {col.lower(): idx for idx, col in enumerate(nh_clean)}
    return [
        [fila[mapa[col.lower()]] if col.lower() in mapa and mapa[col.lower()] < len(fila) else "" for col in oh_clean]
        for fila in rows
    ]

new_rows_norm = normalizar_filas_nuevas(orig_header, new_header, new_rows)

# En modo estricto, descartar cualquier fila nueva que no pertenezca exactamente al test scopeado
if strict_mode:
    new_rows_norm = [r for r in new_rows_norm if coincide_estricto(extraer_test_primario(r))]
    if not new_rows_norm:
        print("EMPTY_NEW 0 0 0")
        sys.exit(0)

commit_indices = [i for i, fila in enumerate(orig_rows) if coincide_target(extraer_hash_fila(fila))]

removed_count = 0
num_tests = 0
new_by_key = {}

def posicion_cronologica(rows_sin_target, fallback_pos):
    rama_idx_target = next((i for i, c in enumerate(rama_commits) if c == target_sha), None)
    if rama_idx_target is None:
        return fallback_pos
    for i, fila in enumerate(rows_sin_target):
        h = extraer_hash_fila(fila)
        r_idx = idx_en_rama(h) if h is not None else None
        if r_idx is not None and r_idx > rama_idx_target:
            return i
    return len(rows_sin_target)

if wipe_commit or not test_key_cols:
    set_obj = set(commit_indices)
    sin_objetivo = [r for i, r in enumerate(orig_rows) if i not in set_obj]
    removed_count = len(commit_indices)
    if commit_indices:
        pos = posicion_cronologica(sin_objetivo, commit_indices[0] if commit_indices else len(sin_objetivo))
        estado = ("REPLACED_COMMIT" if test_key_cols else "REPLACED_NO_TESTCOL") if commit_indices else "INSERTED"
    else:
        estado = "INSERTED"
        rama_idx_target = next((i for i, c in enumerate(rama_commits) if c == target_sha), None)
        pos = len(sin_objetivo)
        if rama_idx_target is not None:
            for i, fila in enumerate(sin_objetivo):
                h = extraer_hash_fila(fila)
                r_idx = idx_en_rama(h) if h is not None else None
                if r_idx is not None and r_idx > rama_idx_target:
                    pos = i
                    break
    resultado = sin_objetivo[:pos] + new_rows_norm + sin_objetivo[pos:]
else:
    new_keys_order = []
    for r in new_rows_norm:
        k = extraer_test_key(r)
        if k not in new_by_key:
            new_keys_order.append(k)
            new_by_key[k] = []
        new_by_key[k].append(r)
    num_tests = len(new_keys_order)

    if not commit_indices:
        estado = "INSERTED"
        pos = posicion_cronologica(orig_rows, len(orig_rows))
        resultado = orig_rows[:pos] + new_rows_norm + orig_rows[pos:]
    else:
        indices_to_remove = [i for i in commit_indices if extraer_test_key(orig_rows[i]) in new_by_key]
        if len(indices_to_remove) == len(commit_indices):
            removed_count = len(indices_to_remove)
            set_rem = set(indices_to_remove)
            sin_obj = [r for i, r in enumerate(orig_rows) if i not in set_rem]
            pos = posicion_cronologica(sin_obj, commit_indices[0])
            resultado = sin_obj[:pos] + new_rows_norm + sin_obj[pos:]
            estado = "REPLACED"
        else:
            current = list(orig_rows)
            for k in new_keys_order:
                cur_commit_idxs = [i for i, r in enumerate(current) if coincide_target(extraer_hash_fila(r))]
                cur_key_idxs = [i for i in cur_commit_idxs if extraer_test_key(current[i]) == k]
                if cur_key_idxs:
                    removed_count += len(cur_key_idxs)
                    ins_pos = cur_key_idxs[0]
                    rem_set = set(cur_key_idxs)
                    current = [r for i, r in enumerate(current) if i not in rem_set]
                    current = current[:ins_pos] + new_by_key[k] + current[ins_pos:]
                else:
                    ins_pos = cur_commit_idxs[-1] + 1
                    current = current[:ins_pos] + new_by_key[k] + current[ins_pos:]
            resultado = current
            estado = "MERGED"

# Invariante final antes de escribir: ningún otro test puede haberse alterado o eliminado
if strict_mode:
    orig_otros = [r for r in orig_rows if not coincide_estricto(extraer_test_primario(r))]
    res_otros  = [r for r in resultado  if not coincide_estricto(extraer_test_primario(r))]
    if orig_otros != res_otros:
        print("INVARIANT_VIOLATION 0 0 0")
        sys.exit(0)
elif filtro_tests_activo:
    orig_otros = [r for r in orig_rows if extraer_test_key(r) not in new_by_key]
    res_otros  = [r for r in resultado  if extraer_test_key(r) not in new_by_key]
    if orig_otros != res_otros:
        print("INVARIANT_VIOLATION 0 0 0")
        sys.exit(0)

escribir_atomico(orig_path, orig_header, resultado, orig_delim, orig_bom, orig_eol)
print(f"{estado} {removed_count} {len(new_rows_norm)} {num_tests}")
PY
}
generar_csv_error_si_falta() {  # generar_csv_error_si_falta FULL_SHA SHORT_SHA FECHA_ISO LAST_LOG LAST_RC
  local c_full="$1"
  local c_short="$2"
  local fecha_iso="$3"
  local last_log="$4"
  local last_rc="$5"
  local strict_tests_arg=""
  local has_run_dp=0
  local arg

  for arg in "${EXTRA[@]}"; do
    [[ "$arg" == "--run-decision-pendiente" ]] && has_run_dp=1
  done

  if (( MODO_ESTRICTO == 1 )); then
    if [[ -n "$SOLO_TEST_ESTRICTO" ]]; then
      strict_tests_arg="$SOLO_TEST_ESTRICTO"
    else
      local IFS=,
      strict_tests_arg="${TESTS_OBJETIVO_RAW[*]}"
    fi
  fi

  python3 - "$SNAP" "$PLAN_JSON" "$DIRECTORIO_SRC" "$CSV_DEST_REL" "$CSV_DETECTADO" "$HISTORIA" \
    "$EJECUCIONES" "$c_full" "$c_short" "$fecha_iso" "$last_log" "$last_rc" \
    "$has_run_dp" "$strict_tests_arg" "$PY_OBJETIVO" <<'PY'
import ast, csv, json, os, re, sys

(
    snap_dir, plan_path, dir_src, csv_dest_rel, csv_detectado, historia,
    ejecuciones_s, c_full, c_short, fecha_iso, last_log, last_rc_s,
    has_run_dp_s, strict_raw, py_objetivo
) = sys.argv[1:16]

ejecuciones = max(1, int(ejecuciones_s))
last_rc = int(last_rc_s)
has_run_dp = has_run_dp_s == "1"
historia_low = historia.strip().lower()
py_objetivo = py_objetivo.strip().replace("\\", "/").lstrip("/")
while py_objetivo.startswith("./"):
    py_objetivo = py_objetivo[2:]
strict_targets = [p.strip().lower().split("::")[-1] for p in strict_raw.split(",") if p.strip()]

# Resolver ruta del CSV destino (priorizando siempre la ruta explícita de project-route)
if csv_dest_rel:
    csv_path = csv_dest_rel
elif csv_detectado:
    csv_path = os.path.join(dir_src, os.path.basename(csv_detectado))
elif historia_low:
    m = re.search(r"us(\d+)", historia_low, re.IGNORECASE)
    csv_name = f"1-us-{int(m.group(1)):02d}.csv" if m else "otros.csv"
    csv_path = os.path.join(dir_src, csv_name)
else:
    csv_path = os.path.join(dir_src, "otros.csv")

campos = [
    "fecha_ejecucion", "modulo_archivo", "nombre_caso_prueba",
    "resultado_final", "mensaje_error",
    "duracion_setup", "duracion_ejecucion", "duracion_verificacion", "duracion_teardown",
    "consultas_db", "consultas_lectura", "consultas_escritura",
    "tiempo_db_total_s", "tiempo_db_promedio_s", "consulta_mas_lenta_s",
    "consultas_duplicadas", "memoria_peak_mb", "memoria_final_mb",
    "marcadores", "ruta_completa", "git_version",
]

# Ver qué tests ya generaron filas en este commit
existentes = set()
filas_previas = []
if os.path.isfile(csv_path):
    with open(csv_path, "r", encoding="utf-8-sig", errors="replace", newline="") as f:
        reader = csv.DictReader(f)
        for r in reader:
            filas_previas.append(r)
            nm = (r.get("nombre_caso_prueba") or "").strip().lower()
            if nm:
                existentes.add(nm)

if last_rc == 0 and existentes:
    sys.exit(0)

# Descubrir tests en $SNAP por AST
skip_dirs = {".git", "venv", ".venv", "env", "node_modules", "__pycache__", "site-packages", "staticfiles"}

def extraer_markers(decorators):
    marks = []
    for dec in decorators:
        node = dec.func if isinstance(dec, ast.Call) else dec
        partes = []
        cur = node
        while isinstance(cur, ast.Attribute):
            partes.append(cur.attr)
            cur = cur.value
        if isinstance(cur, ast.Name):
            partes.append(cur.id)
        partes.reverse()
        if len(partes) >= 2 and partes[-2] == "mark":
            mk = partes[-1]
            if mk not in marks:
                marks.append(mk)
    return marks

def extraer_pytestmark_modulo(tree):
    marks = []
    for stmt in tree.body:
        if isinstance(stmt, ast.Assign):
            for t in stmt.targets:
                if isinstance(t, ast.Name) and t.id == "pytestmark":
                    vals = stmt.value.elts if isinstance(stmt.value, (ast.List, ast.Tuple)) else [stmt.value]
                    for mk in extraer_markers(vals):
                        if mk not in marks:
                            marks.append(mk)
    return marks

todos_tests = []
for root, dirs, files in os.walk(snap_dir):
    dirs[:] = [d for d in sorted(dirs) if d not in skip_dirs]
    for fn in sorted(files):
        if not fn.endswith(".py"):
            continue
        full = os.path.join(root, fn)
        rel = os.path.relpath(full, snap_dir).replace(os.sep, "/")
        if py_objetivo and rel != py_objetivo:
            continue
        try:
            with open(full, "r", encoding="utf-8-sig", errors="replace") as f:
                tree = ast.parse(f.read(), filename=rel)
        except Exception:
            continue
        mod_marks = extraer_pytestmark_modulo(tree)
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("test_"):
                marks = list(dict.fromkeys(mod_marks + extraer_markers(node.decorator_list)))
                todos_tests.append({
                    "name": node.name,
                    "modulo": os.path.basename(rel),
                    "nodeid": f"{rel}::{node.name}",
                    "marks": marks,
                    "marks_low": {m.lower() for m in marks},
                })
            elif isinstance(node, ast.ClassDef):
                c_marks = list(dict.fromkeys(mod_marks + extraer_markers(node.decorator_list)))
                for sub in node.body:
                    if isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef)) and sub.name.startswith("test_"):
                        marks = list(dict.fromkeys(c_marks + extraer_markers(sub.decorator_list)))
                        todos_tests.append({
                            "name": sub.name,
                            "modulo": os.path.basename(rel),
                            "nodeid": f"{rel}::{node.name}::{sub.name}",
                            "marks": marks,
                            "marks_low": {m.lower() for m in marks},
                        })

with open(plan_path, "r", encoding="utf-8") as f:
    plan = json.load(f)
groups = plan.get("selector_groups", [])

def match_groups(t):
    if not groups:
        return (not historia_low) or (historia_low in t["marks_low"])
    if historia_low and historia_low not in t["marks_low"]:
        return False
    for grp in groups:
        is_k = grp.get("is_k_pattern", False)
        for cand in grp.get("candidates", []):
            c = cand.strip().replace("\\", "/").lower()
            if c.startswith("./"):
                c = c[2:]
            if is_k:
                if c in t["name"].lower() or c in t["nodeid"].lower():
                    return True
            else:
                c_short = c.split("::")[-1].split("[")[0]
                if t["nodeid"].lower() == c or t["name"].lower() == c_short:
                    return True
    return False

esperados = [t for t in todos_tests if match_groups(t)]
if strict_targets:
    esperados = [t for t in esperados if t["name"].lower() in strict_targets]

faltantes = [t for t in esperados if t["name"].lower() not in existentes]
if not faltantes:
    sys.exit(0)

# Extraer mensaje de error conciso del log de pytest
err_msg = f"PytestError: salida con código {last_rc} (sin colección/ejecución)"
if last_log and os.path.isfile(last_log):
    with open(last_log, "r", encoding="utf-8", errors="replace") as f:
        lines = [ln.strip() for ln in f if ln.strip()]
    exc_re = re.compile(
        r"^(?:[\w.]+Error|ImportError|ModuleNotFoundError|SyntaxError|IndentationError|ImproperlyConfigured)\s*:"
    )
    exc_hits = [ln for ln in lines if exc_re.match(ln)]
    if exc_hits:
        err_msg = exc_hits[-1]
    else:
        err_hits = [ln for ln in lines if ln.startswith("ERROR ") and "found no collectors" not in ln]
        if err_hits:
            err_msg = err_hits[-1]
        elif lines:
            err_msg = lines[-1]
err_msg = re.sub(r"\s+", " ", err_msg)[:240]

fecha_str = fecha_iso[:19].replace("T", " ")

os.makedirs(os.path.dirname(csv_path) or ".", exist_ok=True)
nuevas = []
for t in faltantes:
    es_dp = ("decision_pendiente" in t["marks_low"]) and (not has_run_dp)
    resultado = "SKIPPED" if es_dp else "ERROR"
    msg = "" if es_dp else err_msg
    for _ in range(ejecuciones):
        nuevas.append({
            "fecha_ejecucion": fecha_str,
            "modulo_archivo": t["modulo"],
            "nombre_caso_prueba": t["name"],
            "resultado_final": resultado,
            "mensaje_error": msg,
            "duracion_setup": 0.0,
            "duracion_ejecucion": 0.0,
            "duracion_verificacion": 0.0,
            "duracion_teardown": 0.0,
            "consultas_db": 0,
            "consultas_lectura": 0,
            "consultas_escritura": 0,
            "tiempo_db_total_s": 0.0,
            "tiempo_db_promedio_s": 0.0,
            "consulta_mas_lenta_s": 0.0,
            "consultas_duplicadas": 0,
            "memoria_peak_mb": 0.0,
            "memoria_final_mb": 0.0,
            "marcadores": ", ".join(t["marks"]),
            "ruta_completa": t["nodeid"],
            "git_version": c_full,
        })

with open(csv_path, "w", newline="", encoding="utf-8") as f:
    w = csv.DictWriter(f, fieldnames=campos, quoting=csv.QUOTE_ALL)
    w.writeheader()
    for r in filas_previas:
        w.writerow({k: r.get(k, "") for k in campos})
    w.writerows(nuevas)

print(f">> [{c_short}] Registrado fallo previo a ejecución para {len(faltantes)} test(s): {err_msg}")
PY
}

fusionar_commit_en_acumulados() {  # fusionar_commit_en_acumulados FULL_SHA SHORT_SHA WIPE_COMMIT
  local c_full="$1"
  local c_short="$2"
  local wipe_commit="$3"
  local -a generados=()
  local -a a_fusionar=()
  local f base_csv orig_csv res est prev_n new_n n_tests
  local strict_tests_arg=""

  if (( MODO_ESTRICTO == 1 )); then
    if [[ -n "$SOLO_TEST_ESTRICTO" ]]; then
      strict_tests_arg="$SOLO_TEST_ESTRICTO"
    else
      local IFS=,
      strict_tests_arg="${TESTS_OBJETIVO_RAW[*]}"
    fi
  fi

  shopt -s nullglob
  generados=("$DIRECTORIO_SRC/"*.csv)
  if [[ -n "$CSV_DEST_DIR" && "$CSV_DEST_DIR" != "$DIRECTORIO_SRC" ]]; then
    if [[ "$CSV_DEST_DIR" == "." ]]; then
      [[ -f "$CSV_DEST_REL" ]] && generados=("$CSV_DEST_REL" "${generados[@]}")
    else
      generados=("$CSV_DEST_DIR/"*.csv "${generados[@]}")
    fi
  fi
  shopt -u nullglob

  if (( ${#generados[@]} == 0 )); then
    echo "!! Aviso [$c_short]: pytest no generó ningún CSV; se conservan los datos previos." >&2
    return 0
  fi

  local rel_dest=""
  if [[ -n "$CSV_DEST_REL" ]]; then
    rel_dest="$CSV_DEST_REL"
    if [[ -f "$CSV_DEST_REL" ]]; then
      a_fusionar=("$CSV_DEST_REL")
    elif [[ -f "$DIRECTORIO_SRC/$CSV_BASE_NAME" ]]; then
      a_fusionar=("$DIRECTORIO_SRC/$CSV_BASE_NAME")
    elif (( ${#generados[@]} == 1 )); then
      a_fusionar=("${generados[0]}")
    else
      local -a por_hist=()
      [[ -n "$HISTORIA" ]] && mapfile -t por_hist < <(buscar_csv_en_dir "$DIRECTORIO_SRC" "$HISTORIA")
      if (( ${#por_hist[@]} == 1 )); then
        a_fusionar=("${por_hist[0]}")
      else
        echo "!! Aviso [$c_short]: pytest no generó '$CSV_DEST_REL' (generados: ${generados[*]##*/}). No se modificó el CSV original." >&2
        return 0
      fi
    fi
  elif [[ -n "$CSV_DETECTADO" ]]; then
    base_csv="$(basename "$CSV_DETECTADO")"
    rel_dest="$DIRECTORIO_SRC/$base_csv"
    if [[ -f "$DIRECTORIO_SRC/$base_csv" ]]; then
      a_fusionar=("$DIRECTORIO_SRC/$base_csv")
    else
      echo "!! Aviso [$c_short]: pytest no generó '$DIRECTORIO_SRC/$base_csv' (generados: ${generados[*]##*/}). No se modificó el CSV original." >&2
      return 0
    fi
  elif [[ -n "$HISTORIA" ]]; then
    mapfile -t a_fusionar < <(buscar_csv_en_dir "$DIRECTORIO_SRC" "$HISTORIA")
    if (( ${#a_fusionar[@]} == 0 && ${#generados[@]} == 1 )); then
      a_fusionar=("${generados[0]}")
    elif (( ${#a_fusionar[@]} == 0 )); then
      echo "!! Aviso [$c_short]: se generaron múltiples CSV (${generados[*]##*/}) y ninguno coincide con '$HISTORIA'. Usa --csv." >&2
      return 0
    elif (( ${#a_fusionar[@]} > 1 )); then
      echo "!! Aviso [$c_short]: múltiples CSV generados coinciden con '$HISTORIA' (${a_fusionar[*]##*/}). Usa --csv." >&2
      return 0
    fi
    CSV_DETECTADO="$ACUM/$DIRECTORIO_SRC/$(basename "${a_fusionar[0]}")"
  else
    a_fusionar=("${generados[@]}")
  fi

  for f in "${a_fusionar[@]}"; do
    base_csv="$(basename "$f")"
    local target_rel="${rel_dest:-$DIRECTORIO_SRC/$base_csv}"
    orig_csv="$ACUM/$target_rel"
    mkdir -p "$(dirname "$orig_csv")" "$(dirname "$SALIDA/acumulados/$target_rel")"
    res="$(reemplazar_commit_en_csv "$RAMA_COMMITS_FILE" "$orig_csv" "$f" "$c_full" "$wipe_commit" "$COL_COMMIT" "$COL_TEST" "$FILTRO_TESTS_ACTIVO" "$strict_tests_arg")"
    read -r est prev_n new_n n_tests <<< "$res"
    case "$est" in
      MERGED)
        cp -a "$orig_csv" "$SALIDA/acumulados/$target_rel"
        CSV_MODIFICADOS["$target_rel"]=1
        ACTUALIZADOS_CSV=$((ACTUALIZADOS_CSV + 1))
        echo ">> [$c_short] $target_rel actualizado ($n_tests test(s)): reemplazadas $prev_n filas previas, escritas $new_n filas nuevas (demás tests del commit conservados)."
        ;;
      REPLACED)
        cp -a "$orig_csv" "$SALIDA/acumulados/$target_rel"
        CSV_MODIFICADOS["$target_rel"]=1
        ACTUALIZADOS_CSV=$((ACTUALIZADOS_CSV + 1))
        echo ">> [$c_short] $target_rel actualizado ($n_tests test(s)): reemplazadas $prev_n filas previas por $new_n filas nuevas."
        ;;
      REPLACED_COMMIT)
        cp -a "$orig_csv" "$SALIDA/acumulados/$target_rel"
        CSV_MODIFICADOS["$target_rel"]=1
        ACTUALIZADOS_CSV=$((ACTUALIZADOS_CSV + 1))
        echo ">> [$c_short] $target_rel actualizado (commit completo): reemplazadas $prev_n filas previas por $new_n filas nuevas."
        ;;
      REPLACED_NO_TESTCOL)
        cp -a "$orig_csv" "$SALIDA/acumulados/$target_rel"
        CSV_MODIFICADOS["$target_rel"]=1
        ACTUALIZADOS_CSV=$((ACTUALIZADOS_CSV + 1))
        echo ">> [$c_short] $target_rel actualizado: reemplazadas $prev_n filas previas por $new_n filas nuevas."
        if (( FILTRO_TESTS_ACTIVO == 1 )); then
          echo "!! Aviso: no se detectó columna de test en $target_rel; se reemplazó el commit completo. Si existe, define COL_TEST=<columna>." >&2
        fi
        ;;
      INSERTED)
        cp -a "$orig_csv" "$SALIDA/acumulados/$target_rel"
        CSV_MODIFICADOS["$target_rel"]=1
        ACTUALIZADOS_CSV=$((ACTUALIZADOS_CSV + 1))
        echo ">> [$c_short] $target_rel actualizado: commit insertado en orden cronológico ($new_n filas nuevas)."
        ;;
      CREATED)
        cp -a "$orig_csv" "$SALIDA/acumulados/$target_rel"
        CSV_MODIFICADOS["$target_rel"]=1
        ACTUALIZADOS_CSV=$((ACTUALIZADOS_CSV + 1))
        echo ">> [$c_short] $target_rel creado con $new_n filas nuevas."
        ;;
      EMPTY_NEW)
        echo "!! Aviso [$c_short]: $target_rel no produjo filas nuevas; se conservan los resultados previos." >&2
        ;;
      ERROR_NO_TESTCOL)
        echo "!! ERROR [$c_short]: no se detectó la columna de test en $target_rel; se abortó la escritura para proteger los demás tests. Define COL_TEST=<columna>." >&2
        ;;
      INVARIANT_VIOLATION)
        echo "!! ERROR CRÍTICO [$c_short]: la fusión habría modificado filas de otros tests en $target_rel; escritura cancelada." >&2
        ;;
    esac
  done
}

# --------------------------------- --listar ----------------------------------
if (( LISTAR == 1 )); then
  descubrir
  echo "Rutas FIJAS que se restaurarán en cada versión (fuente: árbol actual):"
  for p in "${FIJOS_TODOS[@]}"; do
    [[ -e "$p" ]] && echo "  [ok] $p" || echo "  [NO EXISTE] $p"
  done
  echo "Rutas ACUMULATIVAS dinámicas: se preservarán todos los .csv en $DIRECTORIO_SRC/"
  exit 0
fi

# --------------------------------- Entorno -----------------------------------
VENV_REL=""
if [[ -z "$VENV" ]]; then
  for cand in "$REPO/.venv" "$REPO/venv"; do
    if [[ -f "$cand/bin/activate" ]]; then
      VENV="$cand"
      break
    fi
  done
elif [[ "$VENV" != /* && -f "$REPO/$VENV/bin/activate" ]]; then
  VENV="$REPO/$VENV"
fi

if [[ -n "$VENV" ]]; then
  VENV="${VENV%/}"
  [[ -f "$VENV/bin/activate" ]] || { echo "No existe $VENV/bin/activate" >&2; exit 1; }
  case "$VENV/" in
    "$REPO"/*) VENV_REL="${VENV#"$REPO"/}" ;;
  esac
  # shellcheck disable=SC1091
  source "$VENV/bin/activate"
  hash -r
  echo ">> Entorno virtual activado: $VENV"
fi
export PYTHONDONTWRITEBYTECODE=1
"${PYTEST_BASE[@]}" --version >/dev/null 2>&1 || {
  echo "pytest no está disponible con '${PYTEST_BASE[*]}'. Instálalo (pytest, pytest-django) o define VENV." >&2
  exit 1
}

mkdir -p "$SALIDA/logs"
CSV="$SALIDA/resultados.csv"
SNAP="$(mktemp -d)"
ACUM="$(mktemp -d)"
PLAN_JSON="$SNAP/.test_plan.json"

ORIG_REF="$(git symbolic-ref -q --short HEAD || git rev-parse HEAD)"
GIT_DIR="$(git rev-parse --absolute-git-dir)"
STATE_FILE="$GIT_DIR/pytest_history_oev.state"
WORKTREE_ROOT=""
WORKTREE=""
CURRENT_WT_SHA=""
STARTED=0; EJECUTADOS=0
ACTUALIZADOS_CSV=0
REEMPLAZO_TOTAL=0
CORRIDA_COMPLETA=0
INTERRUMPIDO=0
CHECKOUTS_FALLIDOS=0
declare -A CSV_MODIFICADOS=()

cleanup() {
  # Blindar la limpieza frente a un segundo SIGINT/SIGTERM
  trap '' INT TERM
  cd "$REPO" 2>/dev/null || true

  if [[ -n "${WORKTREE:-}" ]]; then
    echo
    echo ">> Limpiando worktree temporal..."
    git -C "$REPO" worktree remove --force "$WORKTREE" >/dev/null 2>&1 || true
  fi
  if [[ -n "${WORKTREE_ROOT:-}" && -d "$WORKTREE_ROOT" ]]; then
    rm -rf -- "$WORKTREE_ROOT"
  fi

  if (( STARTED == 1 )); then
    git -C "$REPO" worktree prune >/dev/null 2>&1 || true

    local instalar_desde_acum=0
    if (( INSTALAR_CSV == 1 && ACTUALIZADOS_CSV > 0 )); then
      if (( REEMPLAZO_TOTAL == 0 )) || (( CORRIDA_COMPLETA == 1 && INTERRUMPIDO == 0 && CHECKOUTS_FALLIDOS == 0 )); then
        instalar_desde_acum=1
      fi
    fi

    local rel_csv csv_file
    if (( instalar_desde_acum == 1 )); then
      for rel_csv in "${!CSV_MODIFICADOS[@]}"; do
        csv_file="$ACUM/$rel_csv"
        if [[ -f "$csv_file" ]]; then
          mkdir -p "$(dirname "$REPO/$rel_csv")" && cp -a "$csv_file" "$REPO/$rel_csv" \
            && echo ">> CSV actualizado instalado en $rel_csv (original respaldado en $SALIDA/respaldo_original)"
        fi
      done
    else
      if (( REEMPLAZO_TOTAL == 1 && ACTUALIZADOS_CSV > 0 )); then
        echo "!! Aviso: el reemplazo total no se completó (interrumpido=$INTERRUMPIDO, checkouts_fallidos=$CHECKOUTS_FALLIDOS); se conservó intacto el CSV original." >&2
        echo "!! Los resultados parciales quedaron guardados en: $SALIDA/acumulados/" >&2
      else
        echo ">> No se modificó ningún CSV."
      fi
    fi

    rm -f "$STATE_FILE"
  fi
  rm -rf "$SNAP" "$ACUM"
}
trap cleanup EXIT
trap 'INTERRUMPIDO=1; exit 130' INT TERM

# ------------------------------- Preparación ---------------------------------
# 1) Lo acumulativo SIEMPRE se toma de tu árbol actual sin modificar el repo
mkdir -p "$ACUM/$DIRECTORIO_SRC"
cp -a "$DIRECTORIO_SRC/"*.csv "$ACUM/$DIRECTORIO_SRC/" 2>/dev/null || true
if [[ -n "$CSV_DEST_REL" && -f "$CSV_DEST_REL" ]]; then
  mkdir -p "$(dirname "$ACUM/$CSV_DEST_REL")"
  cp -a "$CSV_DEST_REL" "$ACUM/$CSV_DEST_REL"
fi

# 2) Rutas fijas desde el árbol actual o desde el worktree temporal de $RAMA
if [[ "$FUENTE" == "worktree" ]]; then
  tomar_snapshot "$REPO"
else
  crear_worktree "$RAMA"
  tomar_snapshot "$WORKTREE"
fi

# 4) Respaldo de los originales y parche temporal de MAX_RESULTADOS
mkdir -p "$SALIDA/respaldo_original"
cp -a "$SNAP/." "$SALIDA/respaldo_original/" 2>/dev/null
cp -a "$ACUM/." "$SALIDA/respaldo_original/" 2>/dev/null
while IFS= read -r -d '' f; do
  sed -i -E "s/^MAX_RESULTADOS[[:space:]]*=.*/MAX_RESULTADOS = $MAX_RESULTADOS_TEMPORAL/" "$f"
done < <(find "$SNAP" -name conftest.py -print0)

# 5) Resolver selectores --test/--py sobre el snapshot y construir comando pytest
if (( ${#TESTS_OBJETIVO_RAW[@]} > 0 )); then
  resolver_selectores_tests "$SNAP" "$PLAN_JSON" "$HISTORIA" "$PY_OBJETIVO" "${TESTS_OBJETIVO_RAW[@]}" \
    || { echo "ERROR: no se pudo resolver el plan de tests." >&2; exit 1; }
else
  resolver_selectores_tests "$SNAP" "$PLAN_JSON" "$HISTORIA" "$PY_OBJETIVO" \
    || { echo "ERROR: no se pudo resolver el plan de tests." >&2; exit 1; }
fi

mapfile -d '' -t PYTEST_TARGETS < <(python3 -c 'import json,sys; [sys.stdout.write(x+"\0") for x in json.load(open(sys.argv[1]))["pytest_targets"]]' "$PLAN_JSON")
K_FROM_TESTS="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["k_expr"])' "$PLAN_JSON")"
mapfile -t TEST_NOTICES < <(python3 -c 'import json,sys; [print(x) for x in json.load(open(sys.argv[1]))["notices"]]' "$PLAN_JSON")
for aviso in "${TEST_NOTICES[@]}"; do
  [[ -n "$aviso" ]] && echo ">> Aviso: $aviso"
done

# Combinar -k de --test con un posible -k pasado tras '--' sin que uno pise al otro
EXTRA_CLEAN=()
USER_K=""
idx_e=0
while (( idx_e < ${#EXTRA[@]} )); do
  arg="${EXTRA[$idx_e]}"
  if [[ "$arg" == "-k" && $((idx_e + 1)) -lt ${#EXTRA[@]} ]]; then
    USER_K="${EXTRA[$((idx_e + 1))]}"
    idx_e=$((idx_e + 2))
  elif [[ "$arg" == -k=* ]]; then
    USER_K="${arg#-k=}"
    idx_e=$((idx_e + 1))
  else
    EXTRA_CLEAN+=("$arg")
    idx_e=$((idx_e + 1))
  fi
done

FINAL_K=""
if [[ -n "$K_FROM_TESTS" && -n "$USER_K" ]]; then
  FINAL_K="($K_FROM_TESTS) and ($USER_K)"
elif [[ -n "$K_FROM_TESTS" ]]; then
  FINAL_K="$K_FROM_TESTS"
elif [[ -n "$USER_K" ]]; then
  FINAL_K="$USER_K"
fi

FILTRO_TESTS_ACTIVO=0
if (( ${#TESTS_OBJETIVO_RAW[@]} > 0 )) || [[ -n "$FINAL_K" ]]; then
  FILTRO_TESTS_ACTIVO=1
fi

CMD=()
(( TIMEOUT > 0 )) && CMD+=(timeout "$TIMEOUT")
CMD+=("${PYTEST_BASE[@]}" "${PYTEST_ARGS[@]}")
(( ${#EXTRA_CLEAN[@]} > 0 )) && CMD+=("${EXTRA_CLEAN[@]}")
[[ -n "$FINAL_K" ]] && CMD+=("-k" "$FINAL_K")
(( ${#PYTEST_TARGETS[@]} > 0 )) && CMD+=("${PYTEST_TARGETS[@]}")

# 6) Obtener historial de la rama y resolver CSV(s) + commits a ejecutar
REVARGS=(--reverse)
(( SOLO_PRIMER_PADRE == 1 )) && REVARGS+=(--first-parent)
mapfile -t RAMA_COMMITS < <(git rev-list "${REVARGS[@]}" "$RAMA")
TOTAL_RAMA=${#RAMA_COMMITS[@]}
RAMA_COMMITS_FILE="$SNAP/.rama_commits.txt"
printf '%s\n' "${RAMA_COMMITS[@]}" > "$RAMA_COMMITS_FILE"

CSV_DETECTADO=""
CSVS_OBJETIVO=()
if [[ -n "$CSV_DEST_REL" ]]; then
  CSV_DETECTADO="$ACUM/$CSV_DEST_REL"
  [[ -f "$CSV_DETECTADO" ]] && CSVS_OBJETIVO+=("$CSV_DETECTADO")
elif [[ -n "$HISTORIA" ]]; then
  mapfile -t CSVS_OBJETIVO < <(buscar_csv_en_dir "$ACUM/$DIRECTORIO_SRC" "$HISTORIA")
  if (( ${#CSVS_OBJETIVO[@]} > 1 )); then
    echo "ERROR: se encontraron múltiples CSV que coinciden con '$HISTORIA':" >&2
    printf '   %s\n' "${CSVS_OBJETIVO[@]##*/}" >&2
    echo "Indica el archivo exacto con --csv <nombre.csv>." >&2
    exit 1
  elif (( ${#CSVS_OBJETIVO[@]} == 1 )); then
    CSV_DETECTADO="${CSVS_OBJETIVO[0]}"
  fi
else
  shopt -s nullglob
  CSVS_OBJETIVO=("$ACUM/$DIRECTORIO_SRC/"*.csv)
  shopt -u nullglob
  if (( ${#CSVS_OBJETIVO[@]} == 1 )); then
    CSV_DETECTADO="${CSVS_OBJETIVO[0]}"
  fi
fi

# WIPE_COMMIT=1 solo si el usuario pide --reemplazar explícitamente sobre --commit sin filtrar tests
WIPE_COMMIT=0
REEMPLAZO_TOTAL=0
COMMITS=()
RESUMEN_ALCANCE=""

if (( ${#COMMITS_OBJETIVO_RAW[@]} > 0 )); then
  # Selección explícita de commits y/o rangos
  (( REEMPLAZAR == 1 && FILTRO_TESTS_ACTIVO == 0 )) && WIPE_COMMIT=1

  declare -A EN_RAMA=()
  for c in "${RAMA_COMMITS[@]}"; do EN_RAMA["$c"]=1; done

  declare -A VISTO_OBJ=()
  for raw in "${COMMITS_OBJETIVO_RAW[@]}"; do
    IFS=',' read -ra partes <<< "$raw"
    for ref in "${partes[@]}"; do
      ref="${ref#"${ref%%[![:space:]]*}"}"
      ref="${ref%"${ref##*[![:space:]]}"}"
      [[ -z "$ref" ]] && continue
      if [[ "$ref" == *..* ]]; then
        mapfile -t rango_shas < <(git rev-list "${REVARGS[@]}" "$ref" 2>/dev/null) || {
          echo "ERROR: el rango de commits '$ref' no es válido." >&2
          exit 1
        }
        if (( ${#rango_shas[@]} == 0 )); then
          echo "ERROR: el rango de commits '$ref' no devolvió ningún commit (verifica el orden antiguo..nuevo)." >&2
          exit 1
        fi
        for sha in "${rango_shas[@]}"; do
          if [[ -z "${VISTO_OBJ[$sha]:-}" ]]; then
            VISTO_OBJ["$sha"]=1
            COMMITS+=("$sha")
          fi
        done
      else
        sha="$(git rev-parse --verify -q "${ref}^{commit}" || true)"
        if [[ -z "$sha" ]]; then
          echo "ERROR: el commit '$ref' no existe en el repositorio." >&2
          exit 1
        fi
        if [[ -z "${VISTO_OBJ[$sha]:-}" ]]; then
          VISTO_OBJ["$sha"]=1
          COMMITS+=("$sha")
          if [[ -z "${EN_RAMA[$sha]:-}" ]]; then
            echo ">> Aviso: el commit $(git rev-parse --short "$sha") no está en la línea principal de '$RAMA' (se ejecutará igualmente)."
          fi
        fi
      fi
    done
  done

  if (( ${#COMMITS[@]} == 0 )); then
    echo "ERROR: no se especificó ningún commit válido en --commit." >&2
    exit 1
  fi
  RESUMEN_ALCANCE="commits seleccionados"

elif (( REEMPLAZAR == 1 )); then
  COMMITS=("${RAMA_COMMITS[@]}")
  if (( FILTRO_TESTS_ACTIVO == 0 )); then
    # Reconstrucción total desde cero: solo se instalará en docs/tests/ si la corrida termina completa
    REEMPLAZO_TOTAL=1
    if (( ${#CSVS_OBJETIVO[@]} > 0 )); then
      for f_csv in "${CSVS_OBJETIVO[@]}"; do
        rel_del="${f_csv#"$ACUM"/}"
        rm -f "$ACUM/$rel_del" "$SNAP/$rel_del"
      done
    fi
    RESUMEN_ALCANCE="reemplazo total de la rama"
  else
    RESUMEN_ALCANCE="reemplazo de tests seleccionados en toda la rama"
  fi

else
  # Modo incremental: detectar commits faltantes (para los tests elegidos o en general)
  if (( ${#CSVS_OBJETIVO[@]} == 0 )); then
    COMMITS=("${RAMA_COMMITS[@]}")
    RESUMEN_ALCANCE="sin CSV previo (rama completa)"
  else
    mapfile -t FALTANTES_OUT < <(
      obtener_commits_faltantes "$RAMA_COMMITS_FILE" "$PLAN_JSON" "$COL_COMMIT" "$COL_TEST" "${CSVS_OBJETIVO[@]}"
    )
    estado_falt="${FALTANTES_OUT[0]:-ERROR}"
    case "$estado_falt" in
      OK)
        COMMITS=("${FALTANTES_OUT[@]:1}")
        RESUMEN_ALCANCE="incremental (solo faltantes)"
        ;;
      WARN_NO_TEST_COL)
        echo "!! Aviso: no se detectó columna de test en el CSV; se evaluarán commits faltantes por hash de commit." >&2
        COMMITS=("${FALTANTES_OUT[@]:1}")
        RESUMEN_ALCANCE="incremental (por commit)"
        ;;
      CONFLICT)
        echo "ERROR: hay múltiples CSV en $DIRECTORIO_SRC en distintos estados y no se indicó --us, --csv ni --test:" >&2
        printf '%s\n' "${FALTANTES_OUT[@]:1}" >&2
        echo "Indica --us <historia>, --csv <archivo.csv>, --test <test> o usa --reemplazar." >&2
        exit 1
        ;;
      *)
        echo "ERROR: no se pudo determinar el estado del CSV ($estado_falt)." >&2
        echo "Verifica el formato del CSV (o define COL_COMMIT) o ejecuta con --reemplazar." >&2
        exit 1
        ;;
    esac
  fi
fi

TOTAL=${#COMMITS[@]}

echo ">> Repo: $REPO"
echo ">> Rama: $RAMA | Alcance: $RESUMEN_ALCANCE | Commits a ejecutar: $TOTAL (total rama: $TOTAL_RAMA) | Ejecuciones/commit: $EJECUCIONES"
[[ -n "$HISTORIA" ]] && echo ">> Historia (Marker): $HISTORIA"
[[ -n "$PY_OBJETIVO" ]] && echo ">> Archivo .py objetivo: $PY_OBJETIVO"
if (( ${#PYTEST_TARGETS[@]} > 0 )); then
  echo ">> Tests objetivo: ${PYTEST_TARGETS[*]}"
fi
[[ -n "$FINAL_K" ]] && echo ">> Filtro -k: $FINAL_K"
if [[ -n "$CSV_DEST_REL" ]]; then
  echo ">> CSV objetivo: $CSV_DEST_REL"
elif [[ -n "$CSV_DETECTADO" ]]; then
  echo ">> CSV objetivo: $DIRECTORIO_SRC/$(basename "$CSV_DETECTADO")"
fi
if (( ${#COMMITS_OBJETIVO_RAW[@]} > 0 )); then
  shorts_sel=()
  for c in "${COMMITS[@]}"; do shorts_sel+=("$(git rev-parse --short "$c")"); done
  echo ">> Commits elegidos: ${shorts_sel[*]}"
fi
echo ">> Rutas fijas: ${#FIJOS_OK[@]}"
echo ">> Resultados en: $SALIDA"
echo

if (( TOTAL == 0 )); then
  echo ">> No hay commits pendientes para el alcance seleccionado. El CSV ya está actualizado."
  exit 0
fi

echo "indice,commit,fecha,autor,asunto,ejecucion,exit_code,passed,failed,errors,skipped,tiempo_pytest_s,tiempo_total_s" > "$CSV"

if [[ -z "$WORKTREE" ]]; then
  crear_worktree "${COMMITS[0]}"
fi
cd "$WORKTREE" || { echo "ERROR: no se pudo acceder al worktree temporal: $WORKTREE" >&2; exit 1; }

# ------------------------------ Bucle principal ------------------------------
IDX=0
WT_DIRTY=0
for c in "${COMMITS[@]}"; do
  IDX=$((IDX + 1))
  IFS=$'\x1f' read -r short fecha autor asunto < <(git -C "$REPO" show -s --format='%h%x1f%cI%x1f%an%x1f%s' "$c")
  autor="${autor//\"/\"\"}"
  asunto="${asunto//\"/\"\"}"

  if (( WT_DIRTY == 1 )); then
    limpiar_arbol
  fi
  if [[ "$CURRENT_WT_SHA" != "$c" ]]; then
    if ! git checkout -q --force --detach "$c"; then
      CHECKOUTS_FALLIDOS=$((CHECKOUTS_FALLIDOS + 1))
      echo "[$IDX/$TOTAL] $short  !! checkout falló, se omite" >&2
      continue
    fi
    CURRENT_WT_SHA="$c"
  fi
  restaurar_fijos
  WT_DIRTY=1
  # Capturamos únicamente las filas generadas en este commit para fusionarlas limpiamente
  mkdir -p "$DIRECTORIO_SRC"
  rm -f "$DIRECTORIO_SRC/"*.csv
  if [[ -n "$CSV_DEST_DIR" && "$CSV_DEST_DIR" != "$DIRECTORIO_SRC" && "$CSV_DEST_DIR" != "." ]]; then
    mkdir -p "$CSV_DEST_DIR"
    rm -f "$CSV_DEST_DIR/"*.csv
  elif [[ "$CSV_DEST_DIR" == "." && -n "$CSV_DEST_REL" ]]; then
    rm -f "$CSV_DEST_REL"
  fi

  last_rc=0
  last_log=""
  for ((i = 1; i <= EJECUCIONES; i++)); do
    log="$SALIDA/logs/$(printf '%04d' "$IDX")_${short}_run${i}.log"
    t0=$(date +%s.%N)
    "${CMD[@]}" > "$log" 2>&1
    rc=$?
    last_rc=$rc
    last_log="$log"
    t1=$(date +%s.%N)
    wall=$(awk -v a="$t0" -v b="$t1" 'BEGIN{printf "%.3f", b-a}')

    summary="$(grep -E ' in [0-9.]+s' "$log" | tail -1)"
    num() {
      local v
      v="$(printf ' %s\n' "$summary" | sed -nE "s/.*[^0-9]([0-9]+) $1([^a-zA-Z]|$).*/\1/p" | tail -1)"
      echo "${v:-0}"
    }
    passed=$(num passed); failed=$(num failed); errors=$(num 'errors?'); skipped=$(num skipped)
    ptime="$(printf ' %s\n' "$summary" | sed -nE 's/.* in ([0-9.]+)s([^a-zA-Z0-9]|$).*/\1/p' | tail -1)"

    printf '%s,%s,%s,"%s","%s",%s,%s,%s,%s,%s,%s,%s,%s\n' \
      "$IDX" "$short" "$fecha" "$autor" "$asunto" "$i" "$rc" \
      "$passed" "$failed" "$errors" "$skipped" "${ptime:-}" "$wall" >> "$CSV"

    printf '[%s/%s] %s run %s/%s  rc=%s  ok=%s fail=%s err=%s skip=%s  %ss\n' \
      "$IDX" "$TOTAL" "$short" "$i" "$EJECUCIONES" "$rc" "$passed" "$failed" "$errors" "$skipped" "${ptime:-$wall}"

    EJECUTADOS=$((EJECUTADOS + 1))
  done

  generar_csv_error_si_falta "$c" "$short" "$fecha" "$last_log" "$last_rc"
  fusionar_commit_en_acumulados "$c" "$short" "$WIPE_COMMIT"
done

if (( INTERRUMPIDO == 0 )); then
  CORRIDA_COMPLETA=1
fi

echo
echo ">> Terminado. Resumen por commit: $CSV"
if (( ACTUALIZADOS_CSV > 0 )); then
  for rel_csv in "${!CSV_MODIFICADOS[@]}"; do
    csv_file="$ACUM/$rel_csv"
    if [[ -f "$csv_file" ]]; then
      lineas=$(wc -l < "$csv_file")
      filas=$(( lineas > 0 ? lineas - 1 : 0 ))
      echo ">> $rel_csv actualizado: $filas filas totales (copia en $SALIDA/acumulados/$rel_csv)"
    fi
  done
else
  echo "!! No se actualizó ningún CSV (¿conftest.py generó resultados para el filtro indicado?)" >&2
fi

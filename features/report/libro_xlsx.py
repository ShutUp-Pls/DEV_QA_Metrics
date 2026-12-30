"""
features/report/libro_xlsx.py — Libro de Excel (.xlsx) con las métricas del proyecto.

Lo ejecuta server.py en un proceso aparte (POST /api/report/xlsx): recibe por stdin el JSON que arma
la feature report con los informes ya analizados y escribe el libro en la ruta indicada.

    python3 features/report/libro_xlsx.py salida.xlsx < datos.json

El libro no es una foto: la salud se recalcula con fórmulas a partir de la hoja «Metodología», con las
mismas reglas que src/domain.js. Si cambia el cálculo de la salud allí, hay que cambiarlo también aquí.

Hojas:
  · una por sección (SECCIONES), cada una con su propio selector y su hoja oculta `_V_*` de cálculos;
  · «Metodología»: parámetros, etiquetas y ajustes, que son la entrada de todas las fórmulas;
  · una por historia con las filas de su .csv;
  · ocultas: _Historias, _Tests, _Series, _Exitosos y _Escalones (datos), _Calculo y _Rankings (fórmulas)
    y _Coordinar (la casilla «Coordinar hojas» y las opciones de los menús de historia).

Las celdas con fórmula se guardan sin valor: Excel, LibreOffice y Google Sheets las calculan al abrir el archivo.

El libro debe abrir igual en los tres. Por Google Sheets:
  · los menús apuntan a un rango fijo, nunca a una fórmula (OFFSET, INDIRECT, IF…);
  · las reglas de formato condicional solo leen celdas de su propia hoja, sin nombres definidos;
  · los formatos numéricos de esas reglas se ignoran allí: sin ellos la celda queda vacía, no con un dato falso (ver `lista`);
  · ninguna celda combinada cruza las filas o columnas fijas;
  · no hay figuras ni cuadros de texto;
  · las áreas de los gráficos se pintan allí siempre al 30 % de opacidad: van apiladas y con el color compensado (ver `para_area`);
  · una serie sin ningún punto corre los colores de las siguientes: ninguna queda vacía (ver `Vista.series`);
  · los puntos se pintan con el color de la línea de su serie, no con el del marcador, y sin línea, con uno del tema: las series de
    puntos llevan línea de su color, que no se llega a ver (ver `_evolucion_e_historico`);
  · ninguna hoja declara columnas que no usa: cuentan para su límite de 10 millones de celdas.
Usa XlsxWriter, incluida en ./vendor como un único archivo .whl, sin instalar nada.
"""

import csv
import datetime as dt
import glob
import json
import os
import re
import sys
from itertools import groupby

for _whl in sorted(glob.glob(os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor", "xlsxwriter-*.whl"))):
    sys.path.insert(0, _whl)

import xlsxwriter  # noqa: E402
from xlsxwriter.utility import xl_col_to_name as letra, xl_rowcol_to_cell as celda  # noqa: E402
from xlsxwriter.worksheet import Worksheet  # noqa: E402

# ══════════════════════════════════════════════════════════════════════
# 1 · Constantes
# ══════════════════════════════════════════════════════════════════════

SECCIONES = ["Resumen por historia", "Resumen por test", "Más débiles y duplicadas", "Evolución e histórico"]
METODOLOGIA = "Metodología"
MET = f"'{METODOLOGIA}'!"

ANCHO = 52          # px de cada columna de la cuadrícula de las secciones
COLUMNAS = 24       # columnas de la cuadrícula (B:Y); desde AA, auxiliares ocultas del formato condicional
CHIPS = 3           # escalones persistentes que caben bajo los avisos de un test, uno por columna
ABREVIADA = {"consultas": "cons."}  # unidad en los escalones, donde no cabe entera
TOP = 10            # filas de cada ranking
F_CASILLA, F_HISTORIA, F_TEST = 2, 3, 4  # filas (base 0) de la casilla «Coordinar hojas» y de los selectores, iguales en todas las secciones
COL_MENUS = 13      # primera columna (base 0) de _Coordinar con opciones: una por sección para la casilla y otra para la historia
MANUALES_MIN = 12   # filas para ajustes manuales de gráficos
R0 = 22             # primera fila (base 0) de las series en las hojas `_V_*`; encima van los valores sueltos
BORDE = "#D1D5DB"

# Conceptos por métrica: columnas de _Tests (datos) y de _Calculo (fórmulas)
DATOS = ["v", "hMin", "hMax", "med", "avg", "salto_mediano"]
CALCULOS = ["tol", "ref", "man", "minEsp", "target", "lim0", "base", "aj", "score", "ign", "esc", "esc_sube"]
# Valores sueltos de una métrica del test elegido, en las hojas `_V_*`
VALORES = ["score", "v", "hMin", "hMax", "lim0", "target", "obj", "med", "avg", "ign", "pts", "nota", "sin_ajuste", "sub", "base", "aj", "man", "kind"]
# Series del gráfico de una métrica; las primeras 8 son las alturas de las zonas de color, que se apilan
SERIES = ["base", "bajo_min", "min_obj", "obj_actual", "actual_obj", "actual_lim", "sobre_lim", "neutro",
          "lim0", "hMax", "hMin", "obj", "obj_manual", "med", "avg", "actual", "valor", "pasa", "no_pasa_impar", "no_pasa_par", "ultimo_pasa", "ultimo_no_pasa"]
ZONAS = 8

COL_TESTS = ["historia", "test", "etiqueta_corta", "sin_ejecutar", "fila_serie", "n_commits", "n_exitosos", "no_pasa_ultimo",
             "hash_ultimo_ok", "hash_falla", "salto_veces", "salto_a", "salto_b", "salto_hash", "primer_commit_n",
             "primer_passed", "ultima_ejecucion", "repeticiones_ultimo"]
COL_CALCULO = ["clave", "fila_metodologia", "excluye", "omite", "evaluable", "etiqueta", "insignia", "salud_sin_ajustes", "salud", "resalta"]
COL_HISTORIAS = ["selector", "historia", "tests", "primera_fila", "commits", "col_commits", "no_pasan", "evaluables", "salud",
                 "salud_sin_ajustes", "omitidos", "excluidos", "sin_ejecutar", "sin_asentar", "salud_sin_los_sin_asentar",
                 "salto_consultas", "pasaban_y_no_pasan", "ultimo_commit"]
T = {n: letra(i) for i, n in enumerate(COL_TESTS)}
C = {n: letra(i) for i, n in enumerate(COL_CALCULO)}
H = {n: letra(i) for i, n in enumerate(COL_HISTORIAS)}
T0 = len(COL_TESTS) + 2      # primera columna por métrica de _Tests
H0 = len(COL_HISTORIAS) + 2  # primera columna de commits de _Historias

NO_APLICA, EXCLUYE, OMITE, SIN_EFECTO = "Métricas no aplican", "Excluye de la salud", "Omite el test", "Sin efecto"


# ══════════════════════════════════════════════════════════════════════
# 2 · Utilidades
# ══════════════════════════════════════════════════════════════════════

def mediana(a):
    b, n = sorted(a), len(a)
    return 0 if not n else b[n // 2] if n % 2 else (b[n // 2 - 1] + b[n // 2]) / 2


def promedio(a):
    """Suma en orden, como en JavaScript (sum() de Python compensa el redondeo y daría otro último dígito)."""
    s = 0
    for x in a:
        s += x
    return s / len(a)


def cortar(s, n=50):
    return s if len(s) <= n else s[:n - 1] + "…"


def mezcla(a, b, t):
    return [round(x + (y - x) * t) for x, y in zip(a, b)]


def color_salud(n, solido=False):
    """Mismos colores que scoreColor() de components/common.js."""
    pal = ([185, 28, 28], [239, 68, 68], [234, 179, 8], [34, 197, 94], [22, 163, 74]) if solido else \
          ([252, 165, 165], [254, 202, 202], [254, 240, 138], [187, 247, 208], [134, 239, 172])
    if n <= 0:
        c = pal[0]
    elif n >= 100:
        c = pal[4]
    else:
        f = (n - 1) / 98
        c = mezcla(pal[1], pal[2], f * 2) if f <= .5 else mezcla(pal[2], pal[3], (f - .5) * 2)
    return "#%02X%02X%02X" % tuple(c)


def sobre_blanco(r, g, b, opacidad):
    """Color opaco que se ve igual que uno translúcido sobre fondo blanco."""
    return "#%02X%02X%02X" % tuple(round(255 + (x - 255) * opacidad) for x in (r, g, b))


def unidad_por_nombre(c):
    """Unidad que sugiere el nombre de una columna, como unidad() de features/common.js."""
    for patron, u in ((r"_mb$", "MB"), (r"_ms$", "ms"), (r"^(?:duracion|tiempo)_|_s$", "s"), (r"^consultas_", "consultas")):
        if re.search(patron, c, re.I):
            return u
    return ""


def tres_cifras(x, menos=0):
    """Fórmula equivalente a fmt() de components/common.js; `menos` le quita cifras."""
    return f'IF({x}=0,"0",ROUND({x},IF(ABS({x})<0.0001,{1 - menos},{2 - menos})-INT(LOG10(ABS({x})+({x}=0)))))'


def o_guion(x):
    return f'IF({x}="","-",{tres_cifras(x)})'


def vacio(x):
    return f'IF({x}="","",{x})'


def entre_comillas(s):
    return '"' + str(s).replace('"', '""') + '"'


def col_n(nombre):
    """Número de una columna a partir de sus letras."""
    n = 0
    for x in nombre:
        n = n * 26 + ord(x) - 64
    return n - 1


TRAMOS_BARRA = [(1 + 10 * i, 10 + 10 * i if i < 9 else 99) for i in range(10)] + [(100, 100)]
TRAMOS_CELDA = [(0, 0)] + [(max(1, a), a + 4) for a in range(0, 100, 5)] + [(100, 100)]


# Zonas de los gráficos de evolución (evolutivas y absolutas), con los colores de BAND_COLORS en components/chart/chart.js.
# Son los que se ven en la clave de colores y, en Google Sheets, también en los gráficos (ver `para_area`)
GRIS_ZONA, ROJO_ZONA, VERDE_ZONA = sobre_blanco(148, 163, 184, .14), sobre_blanco(220, 38, 38, .16), sobre_blanco(22, 163, 74, .15)
COLOR_ZONA = {"base": "#FFFFFF", "bajo_min": GRIS_ZONA, "min_obj": sobre_blanco(59, 130, 246, .14), "obj_actual": sobre_blanco(16, 185, 129, .22),
              "actual_obj": ROJO_ZONA, "actual_lim": VERDE_ZONA, "sobre_lim": sobre_blanco(220, 38, 38, .24), "neutro": GRIS_ZONA}
COLOR_ZONA_ABS = {"bajo_min": VERDE_ZONA, "actual_lim": sobre_blanco(245, 158, 11, .16), "sobre_lim": COLOR_ZONA["sobre_lim"]}
OPACIDAD_SHEETS = .3  # con la que Google Sheets pinta siempre las áreas, diga lo que diga el archivo


def para_area(color):
    """Color de un área para que en Google Sheets, con su opacidad fija, se vea como `color`. Excel y LibreOffice lo muestran más intenso."""
    return "#%02X%02X%02X" % tuple(round(255 - (255 - int(color[i:i + 2], 16)) / OPACIDAD_SHEETS) for i in (1, 3, 5))


# Tonos de azul de los escalones persistentes: (fondo, texto). Los seguidos se parecen poco entre sí.
AZULES = [("#93C5FD", "#172554"), ("#1D4ED8", "#FFFFFF"), ("#67E8F9", "#164E63"), ("#1E3A8A", "#FFFFFF"), ("#A5B4FC", "#1E1B4B"), ("#0891B2", "#FFFFFF"),
          ("#CFFAFE", "#155E75"), ("#4F46E5", "#FFFFFF"), ("#38BDF8", "#082F49"), ("#155E75", "#FFFFFF"), ("#DDD6FE", "#312E81"), ("#0369A1", "#FFFFFF")]


class HojaSinValores(Worksheet):
    """Hoja que guarda las fórmulas sin valor, para que se calculen al abrir el archivo."""

    def _xml_formula_element(self, formula, result, attributes=()):
        attr = "".join(f' {k}="{self._escape_attributes(v)}"' for k, v in attributes if k != "t")
        self.fh.write(f"<c{attr}><f>{self._escape_data(formula)}</f></c>")


# ══════════════════════════════════════════════════════════════════════
# 3 · Vista: cálculos ocultos de una sección según su selector
# ══════════════════════════════════════════════════════════════════════

class Vista:
    """Hoja oculta `_V_*` de una sección. `ref[nombre]` es la celda de cada valor suelto."""

    def __init__(self, libro, nombre, hoja, con_historia=False, sel_test=None):
        self.libro, self.nombre, self.ws = libro, nombre, libro.hoja(nombre, oculta=True)
        self.ref, self.fila, self.col = {}, 1, 8
        L = libro
        self.ws.write(0, 0, "Cálculos de la sección según su selector. #N/A es intencional: deja sin dibujar ese punto.", L.fmt(italic=True, font_color="#6B7280"))
        self.ws.freeze_panes(R0, 0)
        if not con_historia:
            return
        # Con la casilla marcada, la historia de todas; si no, la elegida en esta hoja
        self.valor("historia_n", f"IF(QA_COORDINA=1,QA_HISTORIA,_Coordinar!$F${SECCIONES.index(hoja) + 2})")
        for n, c in (("tests", "tests"), ("primera_fila", "primera_fila"), ("commits", "commits"), ("col_commits", "col_commits"), ("evaluables", "evaluables")):
            self.valor(n, self.historia(c))
        for j, h in enumerate(["n", "lista_tests", "fila_test"]):
            self.ws.write(R0 - 1, 3 + j, h, L.f_cab)
        r = self.ref
        for k in range(max(L.nt, L.nc)):
            e = R0 + k + 1
            self.ws.write_number(R0 + k, 3, k + 1)
            if k < L.nt:
                L.formula(self.ws, R0 + k, 4, f'IF($D{e}>{r["tests"]},"",INDEX(_Tests!$B$1:$B${L.lt},{r["primera_fila"]}+$D{e}-1))')
                L.formula(self.ws, R0 + k, 5, f'IF($D{e}>{r["tests"]},0,{r["primera_fila"]}+$D{e}-1)')
        self.lista = f"{nombre}!$E${R0 + 1}:$E${R0 + L.nt}"
        self.menu = f"{nombre}!$E${R0 + 1}:$E${R0 + L.nt + 1}"  # con una fila más: el test guardado que no es de la historia
        if sel_test:
            self._test(f"'{hoja}'!{sel_test}")

    def valor(self, nombre, f):
        self.ws.write(self.fila, 0, nombre, self.libro.f_cab)
        self.libro.formula(self.ws, self.fila, 1, f)
        self.ref[nombre] = f"{self.nombre}!$B${self.fila + 1}"
        self.fila += 1

    def historia(self, c):
        return f'INDEX(_Historias!${H[c]}$2:${H[c]}${self.libro.ns + 1},{self.ref["historia_n"]})'

    def test(self, c, fila=None):
        return self.libro.de_tests(T.get(c, c), fila or self.ref["fila_test"])

    def calc(self, c, fila=None):
        return self.libro.de_calculo(C.get(c, c), fila or self.ref["fila_test"])

    def fila_test(self, k):
        return f"{self.nombre}!$F${R0 + k + 1}"

    def commit(self, n, con_fecha=False):
        r = self.ref
        return f'INDEX({self.libro.rango_commits},{n},{r["col_commits"]}{"+1" if con_fecha else ""})'

    def serie(self, col, n):
        return f'INDEX(_Series!${col}$1:${col}${self.libro.ls},{self.ref["fila_serie"]}+{n}-1)'

    def _test(self, sel):
        """Valores del test elegido (el primero de la historia si el elegido no es de ella)."""
        L, r = self.libro, self.ref
        self.valor("test_n", f"IFERROR(MATCH({sel},{self.lista},0),1)")
        # Sin esto, Google Sheets marca «No válido» en el menú al cambiar de historia
        L.formula(self.ws, R0 + L.nt, 4, f'IF(ISNA(MATCH({sel},{self.lista},0)),{sel}&"","")')
        self.valor("fila_test", f'{r["primera_fila"]}+{r["test_n"]}-1')
        for n, c in (("fila_serie", "fila_serie"), ("n_puntos", "n_commits"), ("primer_commit_n", "primer_commit_n")):
            self.valor(n, self.test(c))
        self.ws.write(R0 - 1, 6, "commit", L.f_cab)
        for k in range(L.nc):
            L.formula(self.ws, R0 + k, 6, f'IF($D{R0 + k + 1}>{r["n_puntos"]},"",LEFT({self.serie("D", f"$D{R0 + k + 1}")},7))')

    def barras(self, titulo, n, etiqueta, puntaje):
        """Series de un gráfico de barras: el puntaje en la serie del color de su tramo. Devuelve su columna."""
        c, L = self.col, self.libro
        self.col += len(TRAMOS_BARRA) + 4
        for j, h in enumerate([titulo, "salud"] + [f"{a}-{b}" for a, b in TRAMOS_BARRA] + ["resto"]):
            self.ws.write(R0 - 1, c + j, h, L.f_cab)
        for k in range(n):
            s = f"${letra(c + 1)}{R0 + k + 1}"
            L.formula(self.ws, R0 + k, c, etiqueta(k))
            L.formula(self.ws, R0 + k, c + 1, puntaje(k))
            for q, (a, b) in enumerate(TRAMOS_BARRA):
                L.formula(self.ws, R0 + k, c + 2 + q, f"IF(AND({s}>={a},{s}<={b}),{s},0)")
            L.formula(self.ws, R0 + k, c + 2 + len(TRAMOS_BARRA), f"IF({s}>0,100-{s},0)")
        return c

    def metrica(self, c):
        """Valores sueltos de una métrica del test elegido. Devuelve (columna, {valor: celda})."""
        L, b, ab = self.libro, self.col, c in self.libro.absolutas
        self.col += 5
        p = {k: f"{self.nombre}!${letra(b + 1)}${2 + q}" for q, k in enumerate(VALORES)}
        dato = lambda k: self.test(L.col_test(k, c))
        calc = lambda k: self.calc(L.col_calculo(k, c))
        manual = lambda j: f'INDEX({L.manual(j)},MAX(1,{p["man"]}))'
        sin = f'{self.test("sin_ejecutar")}=1'
        ref = f'IF({L.par("REF_MODE")}="promedio","Prom.","Med.")'
        f = {
            "score": calc("score"), "v": vacio(dato("v")),
            "hMin": f'IF(AND({p["man"]}>0,{manual(6)}<>""),{manual(6)},{vacio(dato("hMin"))})',
            "hMax": vacio(dato("hMax")), "lim0": vacio(calc("lim0")), "target": vacio(calc("target")),
            "obj": '""' if ab else f'IF({p["kind"]}="ref","",{p["target"]})',
            "med": vacio(dato("med")), "avg": vacio(dato("avg")), "ign": f'IF({sin},1,{calc("ign")})',
            "base": calc("base"), "aj": calc("aj"), "man": calc("man"),
            "kind": '"abs"' if ab else f'IF(AND({p["man"]}>0,{manual(4)}<>""),"manual",IF({calc("minEsp")}<>"","min","ref"))'}
        ajustada = lambda x: f'IF(OR({p["aj"]}=0,{p["ign"]}=1,{0 if ab else self.test("no_pasa_ultimo")}=1),"",{x})'
        f["pts"] = f'IF({sin},"sin datos",IF({p["ign"]}=1,"no aplica",{p["score"]}))'
        f["nota"] = ajustada(f'IF({p["aj"]}>0,"sum_","res_")&ABS({p["aj"]})&" · sin él:"')
        f["sin_ajuste"] = ajustada(p["base"])
        med = f'IF({p["med"]}="",""," · Med: "&{tres_cifras(p["med"])}'
        if ab:
            cuerpo = f'"Último: "&{tres_cifras(p["v"])}&" · 100 pts ≤"&{p["target"]}&" · 0 pts ≥"&{p["lim0"]}&{med})'
        else:
            tipo = f'IF({p["kind"]}="manual","Manual",IF({p["kind"]}="min","Mín. esp.",{ref}))'
            cuerpo = (f'IF({p["target"]}="","","Obj. 100: "&{tipo}&" ("&{tres_cifras(p["target"])}&") · Lím. 0"&IF(AND({p["man"]}>0,{manual(5)}<>"")," man.","")&": "'
                      f'&{tres_cifras(p["lim0"])}&{med}&" · Prom: "&{tres_cifras(p["avg"])}))')
        f["sub"] = f'IF({p["ign"]}=1,IF({sin},"",{entre_comillas(L.motivo_no_aplica)}),{cuerpo})'
        self.ws.write(0, b, c, L.f_cab)
        for q, k in enumerate(VALORES):
            self.ws.write(1 + q, b, k, L.f_cab)
            L.formula(self.ws, 1 + q, b + 1, f[k])
        return b, p

    def series(self, c):
        """Series del gráfico de evolución de una métrica. Devuelve (valores sueltos, primera columna de las series)."""
        L, ab, r = self.libro, c in self.libro.absolutas, self.ref
        b, p = self.metrica(c)
        s0 = self.col
        self.col += len(SERIES) + 1
        g = f"${letra(b + 3)}"
        v, t, l = p["v"], p["target"], p["lim0"]
        aux = lambda i, nombre, f: (self.ws.write(i, b + 2, nombre, L.f_cab), L.formula(self.ws, i, b + 3, f))
        hay = f'AND({p["ign"]}=0,{t}<>"",{l}<>"")'
        low, om = f"{g}$2", f"{g}$11=1"
        aux(1, "inferior", "0" if ab else f'IF({hay},MIN({p["hMin"]},{t}),0)')
        aux(10, "omitido", "0" if ab else self.calc("omite"))
        valores = letra(5 + L.cols.index(c))
        aux(11, "maximo", f'IF({r["n_puntos"]}=0,0,MAX({self.serie(valores, 1)}:{self.serie(valores, "MAX(1," + r["n_puntos"] + ")")}))' if ab else "0")
        # Commits en que el test no pasa, impares y pares (ver las series «no_pasa_*»)
        no_pasan = f'{self.serie("E", 1)}:{self.serie("E", "MAX(1," + r["n_puntos"] + ")")}'
        for q, k in enumerate(("impar", "par")):
            aux(12 + q, f"no_pasan_{k}", f'SUMPRODUCT(({no_pasan}=0)*(MOD(ROW({no_pasan})-{r["fila_serie"]},2)={q}))')
        if ab:
            z = {"base": "0", "bajo_min": t, "min_obj": "0", "obj_actual": "0", "actual_obj": "0", "actual_lim": f"MAX(0,{l}-{t})", "sobre_lim": f"MAX(0,{g}$12-{l})", "neutro": "0"}
        else:
            medio, fuera = f"AND({v}>={low},{v}<{t})", f"OR({v}>{l},{v}<{low})"
            z = {"base": f"IF({om},{low},MIN({v},{low}))", "bajo_min": f"IF({om},0,MAX(0,{low}-{v}))",
                 "min_obj": f"IF({om},{t},IF({medio},{v},{t}))-{low}", "obj_actual": f"IF({om},0,IF({medio},{t}-{v},0))",
                 "actual_obj": f"IF({om},0,IF({fuera},MAX(0,{l}-{t}),IF({v}>={t},{v}-{t},0)))",
                 "actual_lim": f"IF({om},0,IF({fuera},0,MAX(0,{l}-MAX({v},{t}))))",
                 "sobre_lim": f"IF({om},0,MAX(0,{v}-{l}))", "neutro": f"IF({om},MAX(0,{l}-{t}),0)"}
        for q, k in enumerate(SERIES[:ZONAS]):
            aux(2 + q, k, f"IF({hay},{z[k]},0)")
        for q, k in enumerate(SERIES):
            self.ws.write(R0 - 1, s0 + q, k, L.f_cab)
        linea = lambda k, cond="": f'IF(OR({p["ign"]}=1,{p[k]}=""{"," + cond if cond else ""}),NA(),{p[k]})'
        fijas = {"lim0": linea("lim0"), "hMax": "NA()" if ab else linea("hMax", f'{p["hMax"]}={p["lim0"]}'), "hMin": linea("target" if ab else "hMin"),
                 "obj": "NA()" if ab else linea("obj", f'{p["kind"]}="manual"'), "obj_manual": "NA()" if ab else linea("obj", f'{p["kind"]}<>"manual"'), "med": linea("med"), "avg": linea("avg"), "actual": linea("v", f'{t}="",{om}')}
        for k in range(L.nc):
            e = R0 + k + 1
            esc = lambda nombre, f: L.formula(self.ws, R0 + k, s0 + SERIES.index(nombre), f)
            for q, nombre in enumerate(SERIES[:ZONAS]):
                esc(nombre, f"{g}${3 + q}")
            y, ok = f"${letra(s0 + SERIES.index('valor'))}{e}", self.serie("E", f"$D{e}")
            sin, no_ultimo = f'OR({p["ign"]}=1,$D{e}>{r["n_puntos"]})', f'OR({p["ign"]}=1,$D{e}<>{r["n_puntos"]})'
            # Google Sheets descarta las series que son todo #N/A y pinta las siguientes con el color de la anterior. Para que ninguna
            # lo sea, las que no tienen nada que dibujar llevan el valor del último commit, tapado por el marcador de ese commit
            nada = f'IF(OR({no_ultimo},{v}=""),NA(),{v})'
            for nombre, f in fijas.items():
                esc(nombre, f.replace("NA()", nada))
            esc("valor", f"IF({sin},NA(),{self.serie(valores, f'$D{e}')})")
            # Los puntos en que no pasa van en dos series, commits impares y pares: así nunca hay dos seguidos en la misma y su línea,
            # que solo está para dar el color en Google Sheets, no se dibuja. Por eso el relleno va solo en la que no tiene puntos
            for q, nombre in enumerate(("no_pasa_impar", "no_pasa_par")):
                relleno = f"IF({g}${13 + q}=0,{nada},NA())"
                esc(nombre, f"IF({sin},{relleno},IF({ok}=1,{relleno},{y}))" if k % 2 == q else relleno)
            for nombre, cond, si in (("pasa", sin, True), ("ultimo_pasa", no_ultimo, True), ("ultimo_no_pasa", no_ultimo, False)):
                falta = "NA()" if nombre == "ultimo_no_pasa" else nada
                esc(nombre, f"IF({cond},{falta},IF({ok}=1,{y if si else falta},{falta if si else y}))")
        return p, s0

    def escalones(self):
        """
        Escalones persistentes de todos los tests de la historia, agrupados por el commit en que suben: cada commit es un tono.
        Devuelve las celdas del tono de cada test y métrica, de los tonos y textos que van bajo los avisos y del detalle de cada métrica.
        """
        L, ws = self.libro, self.ws
        ini, fin_t, fin_c = R0 + 1, R0 + L.nt, R0 + L.nc

        def bloque(titulos):
            c = self.col
            self.col += len(titulos)
            for j, t in enumerate(titulos):
                ws.write(R0 - 1, c + j, t, L.f_cab)
            return [letra(c + j) for j in range(len(titulos))]
        rango = lambda c, fin: f"${c}${ini}:${c}${fin}"
        ev = L.evolutivas
        esc, sube, tono = [dict(zip(ev, bloque([f"{t}.{c}" for c in ev]))) for t in ("commit", "sube", "tono")]
        (cero,), chips = bloque(["cero"]), bloque([f"marca_{i + 1}" for i in range(CHIPS)] + ["marca_de_mas"])
        textos = bloque([f"texto_{i + 1}" for i in range(CHIPS)])
        (orden, commit, rotulo), G = bloque(["orden_commit", "commit_n", "commit_fecha_tests"]), L.n_tonos
        matriz = f"${esc[ev[0]]}${ini}:${esc[ev[-1]]}${fin_t}"
        for k in range(L.nt):
            e = R0 + k + 1
            for c in ev:
                L.formula(ws, e - 1, col_n(esc[c]), f'IF($F{e}=0,0,{self.calc(L.col_calculo("esc", c), f"$F{e}")})')
                L.formula(ws, e - 1, col_n(sube[c]), f'IF({esc[c]}{e}=0,0,{self.calc(L.col_calculo("esc_sube", c), f"$F{e}")})')
                L.formula(ws, e - 1, col_n(tono[c]), f"IF({esc[c]}{e}=0,0,INDEX({rango(orden, fin_c)},{esc[c]}{e}))")
            ws.write_number(e - 1, col_n(cero), 0)
            fila = f"${tono[ev[0]]}{e}:${tono[ev[-1]]}{e}"
            for a, b in zip([cero, *chips], chips):
                sin_mas = f"{a}{e}=0," if a != cero else ""
                L.formula(ws, e - 1, col_n(b), f'IF(OR({sin_mas}COUNTIF({fila},">"&{a}{e})=0),0,SMALL({fila},COUNTIF({fila},"<="&{a}{e})+1))')
            for i, (a, b) in enumerate(zip(chips, textos)):
                # Las métricas seguidas que comparten unidad van juntas: «+0,52/+0,36 MB · +12/+12 cons.»
                cuanto = []
                for u, cs in groupby((c for c in L.por_seccion if c in tono), key=L.unidad.get):
                    cs = list(cs)
                    valores = "&".join(f'IF({tono[c]}{e}={a}{e},"/+"&{tres_cifras(f"{sube[c]}{e}", 1)},"")' for c in cs)
                    cuanto.append(f'IF(OR({",".join(f"{tono[c]}{e}={a}{e}" for c in cs)})," · "&MID({valores},2,200)&"{" " + ABREVIADA.get(u, u) if u else ""}","")')
                y_mas = f'&IF({chips[CHIPS]}{e}>0," · y más","")' if i == CHIPS - 1 else ""
                L.formula(ws, e - 1, col_n(b), f'IF({a}{e}=0,"",INDEX({rango(rotulo, fin_c)},{a}{e})&{"&".join(cuanto)}{y_mas})')
        # Por commit, su puesto entre los que tienen escalones; por tono, su commit, su fecha y cuántos tests lo tienen
        for g in range(L.nc):
            e = R0 + g + 1
            L.formula(ws, e - 1, col_n(orden), f"IF(COUNTIF({matriz},$D{e})>0,MAX(${orden}${R0}:{orden}{e - 1})+1,0)")
            L.formula(ws, e - 1, col_n(commit), f"IFERROR(MATCH({g + 1},{rango(orden, fin_c)},0),0)")
            n = f"{commit}{e}"
            tests = "SUMPRODUCT(--((" + "+".join(f"({rango(esc[c], fin_t)}={n})" for c in ev) + ")>0))"
            L.formula(ws, e - 1, col_n(rotulo), f'IF({n}=0,"",LEFT({self.commit(n)},7)&" · "&{self.commit(n, True)}&" · "&{tests}&IF({tests}=1," test"," tests"))')

        # Tests que suben en cada uno de esos commits (contarEscalonesComunes de src/domain.js)
        filas, previos = bloque([f"fila_t{g + 1}" for g in range(G)]), bloque([f"previo_t{g + 1}" for g in range(G)])
        (primero, puntos, f_serie) = bloque(["primer_commit", "n_puntos", "fila_serie"])
        de_serie = lambda col, fila: f"INDEX(_Series!${col}$1:${col}${L.ls},{fila})"
        for k in range(L.nt):
            e = R0 + k + 1
            for col, c in ((primero, "primer_commit_n"), (puntos, "n_commits"), (f_serie, "fila_serie")):
                L.formula(ws, e - 1, col_n(col), f"IF($F{e}=0,0,{self.test(c, f'$F{e}')})")
            for g in range(G):
                n, fila, previo = f"${commit}${ini + g}", f"{filas[g]}{e}", f"{previos[g]}{e}"
                salto = f"({n}-${primero}{e})"
                L.formula(ws, e - 1, col_n(filas[g]), f"IF(OR({n}=0,${puntos}{e}=0,{salto}<0,{salto}>=${puntos}{e}),0,${f_serie}{e}+{salto})")
                L.formula(ws, e - 1, col_n(previos[g]), f'IF({fila}=0,0,IF({de_serie("E", fila)}<>1,0,{de_serie(L.col_previo, fila)}))')
        suben = {}
        for j, c in enumerate(ev):
            suben[c], valores = bloque([f"sube_t{g + 1}.{c}" for g in range(G)]), letra(5 + L.cols.index(c))
            for g in range(G):
                usado = f"COUNTIF({rango(esc[c], fin_t)},${commit}${ini + g})=0"
                for k in range(L.nt):
                    e = R0 + k + 1
                    fila, previo = f"${filas[g]}{e}", f"${previos[g]}{e}"
                    if not k:
                        ws.write(R0 - 3, col_n(suben[c][g]), "sin_usar", L.f_cab)
                        L.formula(ws, R0 - 2, col_n(suben[c][g]), f"IF(OR(${commit}${ini + g}=0,{usado}),1,0)")
                    dif = f'({de_serie(valores, fila)}-{de_serie(valores, previo)}-{self.calc(L.col_calculo("tol", c), f"$F{e}")})'
                    L.formula(ws, e - 1, col_n(suben[c][g]), f'IF(OR({suben[c][g]}${R0 - 1}=1,{previo}=0),"",IF(OR({dif}>1E-10,AND(ABS({dif})<=1E-10,{de_serie(letra(L.c_redondeo + j), fila)}=1)),1,0))')

        celda_v = lambda col, k: f"{self.nombre}!${col}${R0 + k + 1}"

        def detalle(c, k):
            """Texto del escalón de una métrica: cuánto sube, en qué commit y, si son varios, cuántos tests suben en él."""
            t = celda_v(tono[c], k)
            columna = f"INDEX({self.nombre}!${suben[c][0]}${ini}:${suben[c][-1]}${fin_t},0,{t})"
            comunes = f'IF({t}>{G},"",IF(SUM({columna})>1," ("&SUM({columna})&" de "&COUNT({columna})&")",""))'
            return f'IF({t}=0,"","+"&{tres_cifras(celda_v(sube[c], k))}&" {L.unidad[c]} en "&LEFT(INDEX({self.nombre}!{rango(rotulo, fin_c)},{t}),7)&{comunes})'
        return dict(tono=lambda c, k: celda_v(tono[c], k), chip=lambda i, k: celda_v(chips[i], k), texto=lambda i, k: celda_v(textos[i], k), detalle=detalle)

    def textos_de_tests(self):
        """Avisos, etiquetas y ajustes de cada test de la historia. Devuelve su columna."""
        L, c0 = self.libro, self.col
        self.col += 2
        self.ws.write(R0 - 1, c0, "avisos_y_etiquetas", L.f_cab)
        for k in range(L.nt):
            f = f"$F{R0 + k + 1}"
            t, ca = (lambda c: self.test(c, f)), (lambda c: self.calc(c, f))
            ev, ok, falla, fm, ins = f'{ca("evaluable")}=1', t("n_exitosos"), t("no_pasa_ultimo"), ca("fila_metodologia"), ca("insignia")
            minimo, salto = L.par("OBJETIVO_MIN_COMMITS"), L.par("AVISO_SALTO_CONSULTAS")
            partes = [f'IF({ins}="","",{ins}&" · ")', f'IF(AND({ev},{falla}=0,{ok}>0,{ok}<{minimo}),"Sin asentar · ","")']
            if L.consultas:
                partes.append(f'IF(AND({ev},{ok}>1,{ca(L.col_calculo("ign", L.consultas))}=0,{salto}>1,{t("salto_veces")}>={salto}),"Salto de consultas: de "&{t("salto_a")}&" a "&{t("salto_b")}&" en "&{t("salto_hash")}&" · ","")')
            # La etiqueta que ya se lee en el motivo de exclusión no se repite
            partes += [f'IF(AND(INDEX({L.tabla(L.c_etq + j)},{fm})="Sí",{ins}<>{entre_comillas(e.get("badge") or ("Omitido" if e.get("omite_test") else "Excluido"))}),"{e["id"]} · ","")' for j, e in enumerate(L.etiquetas)]
            partes += [f'IF(INDEX({L.tabla(L.c_aj + j)},{fm})="","","{L.corto[c]} "&SUBSTITUTE(SUBSTITUTE(INDEX({L.tabla(L.c_aj + j)},{fm}),"sum_","+"),"res_","−")&"% · ")' for j, c in enumerate(L.cols)]
            L.formula(self.ws, R0 + k, c0, f'IF({f}=0,"",{"&".join(partes)})')
        return c0


# ══════════════════════════════════════════════════════════════════════
# 4 · Libro: datos, Metodología y secciones
# ══════════════════════════════════════════════════════════════════════

class Libro:
    def __init__(self, datos, salida):
        self.datos, self.cfg = datos, datos["config"]
        self.historias = [h for h in datos["historias"] if h["tests"]]
        if not self.historias:
            raise ValueError("No hay historias con tests para exportar.")
        self._metricas()
        self.tests = [(h, t) for h in self.historias for t in h["tests"]]
        self.ns, self.lt = len(self.historias), len(self.tests) + 1
        self.nt = max(len(h["tests"]) for h in self.historias)
        self.nc = max(1, max(len(h["commits"]) for h in self.historias))
        self.ls = 1 + max(1, sum(len(t["xs"]) for _, t in self.tests))
        self.rango_commits = f"_Historias!$A$2:${letra(H0 + 2 * self.ns)}${self.nc + 1}"
        self.etiquetas = [e for e in self.cfg.get("ETIQUETAS") or [] if not e.get("dinamica")]
        self.no_aplica = [e for e in self.etiquetas if e.get("metricas")]
        self.motivo_no_aplica = (self.no_aplica[0].get("motivo") if self.no_aplica else "") or "No aplica"

        self.wb = xlsxwriter.Workbook(salida, {"default_format_properties": {"font_name": "Arial", "font_size": 10}})
        self._formatos, self._cf, self.ocultas = {}, {}, []
        self.selectores = {}  # celda del menú de historia de cada sección que lo tiene
        self.f_cab = self.fmt(bold=True, bg_color="#1F2937", font_color="#FFFFFF", valign="vcenter")
        # El orden de creación es el de las pestañas
        self.h = {n: self.hoja(n) for n in [*SECCIONES, METODOLOGIA]}
        self._hojas_csv()
        for n in ("_Historias", "_Tests", "_Calculo", "_Rankings", "_Exitosos", "_Escalones", "_Series", "_Coordinar"):
            self.h[n] = self.hoja(n, oculta=True)

    def _metricas(self):
        """Métricas (columnas numéricas del .csv), iguales en todas las historias con ejecuciones."""
        columnas = {tuple(h["columnas"]) for h in self.historias if h["columnas"]}
        if len(columnas) != 1:
            raise ValueError("Las historias no tienen las mismas métricas en su .csv: vuelve a ejecutarlas para igualar sus columnas."
                             if columnas else "Ninguna historia tiene ejecuciones registradas.")
        self.cols = list(columnas.pop())
        info = {m["id"]: m for m in self.datos["metricas"]}
        self.corto = {c: info[c]["corto"] for c in self.cols}
        self.unidad = {c: info[c].get("unidad", unidad_por_nombre(c)) for c in self.cols}
        self.mide = {c: info[c].get("mide", "") for c in self.cols}
        self.absolutas = {c for c in self.cols if info[c]["absoluta"]}
        self.evolutivas = [c for c in self.cols if c not in self.absolutas]
        self.orden = self.evolutivas + [c for c in self.cols if c in self.absolutas]
        self.tiempo = {c for c in self.cols if info[c]["tiempo"]}
        self.con_minimo = [c for c in self.evolutivas if c not in self.tiempo]
        self.dup = next(iter(self.absolutas), None)
        self.consultas = "consultas_db" if "consultas_db" in self.cols else None
        self.secciones = [(s["title"], [c for c in s["cols"] if c in self.cols]) for s in self.datos["secciones"]]
        self.por_seccion = [c for _, cs in self.secciones for c in cs]
        nm, ne, nt = len(self.orden), len(self.evolutivas), len([e for e in self.cfg.get("ETIQUETAS") or [] if not e.get("dinamica")])
        self.k0 = len(COL_CALCULO) + nt + 1             # primera columna por métrica de _Calculo
        self.c_etq, self.c_aj = 3, 3 + nt               # columnas de etiquetas y de ajustes en Metodología (sección 6)
        self.c_salud, self.c_clave = 3 + nt + nm, 5 + nt + nm
        self.col_previo, self.c_redondeo = letra(5 + nm), 7 + nm
        self.nm, self.ne = nm, ne

    def con_unidad(self, c, nombre=None):
        """Nombre corto de una métrica con su unidad, como labelU() de features/common.js."""
        n, u = nombre or self.corto[c], self.unidad[c]
        return n if not u else f"{n[:-1]}, {u})" if n.endswith(")") else f"{n} ({u})"

    # ── Hojas, formatos y referencias ──

    def hoja(self, nombre, oculta=False):
        ws = self.wb.add_worksheet(nombre, worksheet_class=HojaSinValores)
        if oculta:
            ws.hide()
            self.ocultas.append(ws)
        return ws

    def fmt(self, **k):
        k = {"font_name": "Arial", "font_size": 10, **k}
        clave = tuple(sorted(k.items()))
        if clave not in self._formatos:
            self._formatos[clave] = self.wb.add_format(k)
        return self._formatos[clave]

    def cf(self, **k):
        """Formato para reglas condicionales (solo lo que cambia)."""
        clave = tuple(sorted(k.items()))
        if clave not in self._cf:
            self._cf[clave] = self.wb.add_format(k)
        return self._cf[clave]

    @staticmethod
    def formula(ws, r, c, f, fmt=None):
        ws.write_formula(r, c, f if f.startswith("=") else "=" + f, fmt)

    @staticmethod
    def dato(ws, r, c, v, fmt=None):
        """Escribe un dato tal cual: un texto que empiece por «=» no se toma como fórmula."""
        if v is None:
            return
        if isinstance(v, str):
            ws.write_string(r, c, v, fmt)
        else:
            ws.write_number(r, c, v, fmt)

    def fila(self, ws, r, c, valores, fmt=None):
        for j, v in enumerate(valores):
            self.dato(ws, r, c + j, v, fmt)

    def de_tests(self, col, fila):
        return f"INDEX(_Tests!${col}$1:${col}${self.lt},{fila})"

    def de_calculo(self, col, fila):
        return f"INDEX(_Calculo!${col}$1:${col}${self.lt},{fila})"

    def col_test(self, k, c):
        return letra(T0 + DATOS.index(k) * self.nm + self.orden.index(c))

    def col_calculo(self, k, c):
        return letra(self.k0 + CALCULOS.index(k) * self.nm + self.orden.index(c))

    @staticmethod
    def par(nombre):
        return "QA_" + nombre

    def tabla(self, c):
        """Columna de la tabla «Etiquetas y ajustes por test» de Metodología."""
        return f"{MET}${letra(c)}${self.fila_tabla + 1}:${letra(c)}${self.fila_tabla + len(self.tests)}"

    def manual(self, c):
        """Columna de la tabla de ajustes manuales de gráficos de Metodología."""
        return f"{MET}${letra(c)}${self.fila_manual + 1}:${letra(c)}${self.fila_manual + self.n_manual}"

    # ── Datos ──

    def _hojas_csv(self):
        """Una hoja por historia con las filas de su .csv, escritas en streaming para no cargarlas todas en memoria."""
        csv.field_size_limit(10 ** 9)
        anchos = {"fecha_ejecucion": 19, "modulo_archivo": 32, "nombre_caso_prueba": 52, "resultado_final": 15, "mensaje_error": 60,
                  "marcadores": 18, "ruta_completa": 60, "git_version": 42, "qa_observacion": 18}
        f_fecha, numericas, usados = self.fmt(num_format="yyyy-mm-dd hh:mm:ss"), set(self.cols), {n.lower() for n in [*SECCIONES, METODOLOGIA]}
        for h in self.historias:
            if not h.get("csv"):
                continue
            base = re.sub(r"[\[\]:*?/\\']", " ", h["id"]).strip()[:28] or "Historia"
            nombre, i = base, 2
            while nombre.lower() in usados:
                nombre, i = f"{base} {i}", i + 1
            usados.add(nombre.lower())
            self.wb.constant_memory = True
            ws = self.wb.add_worksheet(nombre)
            self.wb.constant_memory = False
            with open(h["csv"], encoding="utf-8-sig", newline="") as fh:
                filas = csv.reader(fh)
                cab = next(filas, [])
                tipos = [1 if c in numericas else 2 if c == "fecha_ejecucion" else 0 for c in cab]
                for j, c in enumerate(cab):
                    ws.set_column(j, j, anchos.get(c, 21))
                    # La unidad va en el formato: se lee «duracion_ejecucion (s)», pero la celda conserva el nombre de la columna
                    u = self.unidad.get(c)
                    ws.write_string(0, j, c, self.fmt(bold=True, bg_color="#1F2937", font_color="#FFFFFF", valign="vcenter", num_format=f'@" ({u})"') if u else self.f_cab)
                r = 0
                for r, fila in enumerate(filas, 1):
                    for j, (x, tipo) in enumerate(zip(fila, tipos)):
                        if not x:
                            continue
                        try:
                            if tipo == 1:
                                ws.write_number(r, j, float(x))
                                continue
                            if tipo == 2:
                                ws.write_datetime(r, j, dt.datetime.strptime(x, "%Y-%m-%d %H:%M:%S"), f_fecha)
                                continue
                        except (ValueError, TypeError):
                            pass
                        ws.write_string(r, j, x)
            ws.freeze_panes(1, 3)
            if cab:
                ws.autofilter(0, 0, r, len(cab) - 1)
            ws.set_tab_color("#9CA3AF")

    def puntos(self, x):
        """Número `x` escrito con los puntos que separan las partes de una opción: cada uno es una cifra en base 4."""
        cifras = next(d for d in range(1, 9) if 4 ** d >= 2 * self.ns)
        return "".join("·∙⋅‧"[x // 4 ** k % 4] for k in reversed(range(cifras)))

    def opcion_historia(self, h, x):
        return f'{h["id"]} {self.puntos(x)} {h["titulo"]}'.rstrip()

    def _coordinar(self):
        """
        Casilla «Coordinar hojas» e historia común, sin macros ni controles (LibreOffice los pierde al guardar y Google Sheets no los abre).

        Cada hoja tiene su propia celda para la casilla y para la historia, y el estado común sale de sumarlas todas, así que se
        puede cambiar desde cualquiera. Cada opción de los menús lleva en sus puntos (`puntos`) el número que deja la suma donde debe:
          · casilla marcada = suma impar de los `cambio` de las casillas;
          · historia común = resto de dividir entre el número de historias la suma de los `aporte` de casillas e historias.
        Google Sheets marca «No válido» si lo guardado en una celda deja de estar en su lista. Por eso la opción que no cambia nada es
        idéntica a lo guardado y, si lo guardado ya no es lo que se muestra (se cambió desde otra hoja), va también al final de la lista.
        """
        ws, z, n = self.h["_Coordinar"], len(SECCIONES) + 1, self.ns
        self.fila(ws, 0, 0, ["hoja", "casilla", "numero_casilla", "cambio", "aporte_casilla", "historia_n", "historia", "aporte_historia",
                             "valor", None, "numero", "puntos", None, *("casilla: " + h for h in SECCIONES), *("historia: " + h for h in SECCIONES)], self.f_cab)
        for x in range(2 * n):
            self.fila(ws, x + 1, 10, [x, self.puntos(x)])
        f = lambda r, c, x: self.formula(ws, r, c, x)
        numero = lambda v: f'IFERROR(SUMPRODUCT(EXACT(MID({v},FIND(" ",{v})+1,{len(self.puntos(0))}),$L$2:$L${2 * n + 1})*$K$2:$K${2 * n + 1}),0)'
        puntos = lambda x: f"INDEX($L$2:$L${2 * n + 1},{x}+1)"
        marcada, suma, comun = "$J$2", "$J$3", "$J$4"
        for r, (nombre, x) in enumerate([("marcada", f"MOD(SUM($D$2:$D${z}),2)"), ("suma", f"SUM($E$2:$E${z})+SUM($H$2:$H${z})"), ("historia común", f"MOD({suma},{n})+1")], 1):
            ws.write_string(r, 8, nombre)
            f(r, 9, x)
        for i, h in enumerate(SECCIONES):
            e, sel = i + 2, self.selectores.get(h)
            ws.write_string(i + 1, 0, h)
            f(i + 1, 1, f"'{h}'!{celda(F_CASILLA, 4, True, True)}&\"\"")
            f(i + 1, 2, numero(f"$B${e}"))
            f(i + 1, 3, f"INT($C${e}/{n})")
            f(i + 1, 4, f"MOD($C${e},{n})")
            # Al marcar vale la historia de esta hoja (la última elegida, si no tiene menú); al desmarcar, la común no cambia
            aporte = f"MOD($F${e}-1-{suma}+$E${e},{n})" if sel else f"$E${e}"
            cambio = f"(1-$D${e})*{n}"
            f(1, COL_MENUS + i, f'"Sí "&{puntos(f"IF({marcada}=1,$C${e},{cambio}+{aporte})")}&" la misma historia en todas"')
            f(2, COL_MENUS + i, f'"No "&{puntos(f"IF({marcada}=0,$C${e},{cambio}+$E${e})")}&" cada hoja, su historia"')
            f(3, COL_MENUS + i, f'IF(IF(LEFT($B${e},1)="S",1,0)={marcada},"",$B${e})')
            if not sel:
                continue
            f(i + 1, 5, f'IFERROR(MATCH(LEFT($G${e},FIND(" ",$G${e}&" ")-1),_Historias!$B$2:$B${n + 1},0),1)')
            f(i + 1, 6, f"'{h}'!{sel}&\"\"")
            f(i + 1, 7, f'MOD({numero(f"$G${e}")},{n})')
            ch = COL_MENUS + len(SECCIONES) + i
            for k, historia in enumerate(self.historias):
                p = puntos(f"MOD({k}-{suma}+$H${e},{n})")
                titulo = f'&MID(_Historias!$A${k + 2},LEN(_Historias!$B${k + 2})+3,300)' if historia["titulo"] else ""
                f(k + 1, ch, f'IF(AND({marcada}=0,$F${e}={k + 1},$G${e}<>""),$G${e},_Historias!$B${k + 2}&" "&{p}{titulo})')
            f(n + 1, ch, f'IF(AND({marcada}=1,$F${e}<>{comun}),$G${e},"")')
        self.wb.define_name("QA_COORDINA", f"=_Coordinar!{marcada}")
        self.wb.define_name("QA_HISTORIA", f"=_Coordinar!{comun}")

    def escribir(self):
        self._metodologia()
        self._tests()
        self._rankings()
        self._historias()
        self._secciones()
        self._coordinar()
        for ws in self.ocultas:
            ws.set_column(0, ws.dim_colmax or 0, 14)
        self.wb.set_calc_mode("auto")
        self.wb.close()

    def _tests(self):
        """_Tests, _Series y _Exitosos (datos) y _Calculo (salud de cada métrica y de cada test)."""
        te, se, ex, ca, es = (self.h[n] for n in ("_Tests", "_Series", "_Exitosos", "_Calculo", "_Escalones"))
        self.fila(es, 0, 0, ["fila_test", "metrica", "persistencia_desde", "persistencia_hasta", "sube", "commit_n"], self.f_cab)
        por_historia = {}
        nc = len(self.con_minimo)
        self.fila(se, 0, 0, ["historia", "test", "commit_n", "commit", "pasa", *self.cols, "fila_exitoso_anterior", "repeticiones_passed", *("sube_por_redondeo." + c for c in self.evolutivas)], self.f_cab)
        self.fila(ex, 0, 0, ["historia", "test", "commit_n", *self.con_minimo, *("minimo_especial." + c for c in self.con_minimo)], self.f_cab)
        self.fila(te, 0, 0, COL_TESTS, self.f_cab)
        self.fila(ca, 0, 0, COL_CALCULO + [e["id"] for e in self.etiquetas], self.f_cab)
        for q, k in enumerate(DATOS):
            self.fila(te, 0, T0 + q * self.nm, [f"{k}.{c}" for c in self.orden], self.f_cab)
        for q, k in enumerate(CALCULOS):
            self.fila(ca, 0, self.k0 + q * self.nm, [f"{k}.{c}" for c in self.orden], self.f_cab)
        for ws in (te, se, ex, ca, es):
            ws.freeze_panes(1, 0)

        fs = fx = fe = 1  # próxima fila libre de _Series, de _Exitosos y de _Escalones
        for i, (h, t) in enumerate(self.tests):
            r, vals, xs, n = i + 1, t["valores"], t["xs"], len(t["xs"])
            ok = [k for k, pasa in enumerate(t["ok"]) if pasa]
            hash7 = lambda k: h["commits"][xs[k]]["hash"][:7]
            cuando = lambda k: f'{hash7(k)} ({h["commits"][xs[k]]["fecha"][:16]})'
            falla = n > 0 and not t["ok"][-1]
            salto = None
            for a, b in zip(ok, ok[1:]) if self.consultas else ():
                x, y = vals[self.consultas][a], vals[self.consultas][b]
                veces = max(x, y) / max(1, min(x, y))
                if salto is None or veces > salto[0]:
                    salto = (veces, x, y, hash7(b))
            self.fila(te, r, 0, [h["id"], t["nombre"], cortar(re.sub("^test_", "", t["nombre"])), int(n == 0), fs + 1, n, len(ok), int(falla),
                                 hash7(ok[-1]) if ok else None, hash7(ok[-1] + 1) if ok and falla else None, *(salto or (None,) * 4),
                                 xs[0] + 1 if n else 0, cuando(ok[0]) if ok else "-", cuando(-1) if n else "-", t["repeticiones"][-1] if n else "-"])
            est = {}
            for c in self.orden if n else ():
                v, pv = vals[c], [vals[c][k] for k in ok]
                est[c] = dict(v=v[-1], hMin=min(pv) if ok else None, hMax=max(pv) if ok else max(v) if c in self.absolutas else None,
                              med=mediana(pv) if ok else None, avg=promedio(pv) if ok else None, salto_mediano=mediana([abs(b - a) for a, b in zip(pv, pv[1:])]))
                for q, k in enumerate(DATOS):
                    self.dato(te, r, T0 + q * self.nm + self.orden.index(c), est[c][k])
            candidatas = self._exitosos(ex, h, t, ok, est, i, fx)
            subidas = {}
            for c in self.evolutivas if len(ok) > 1 else ():
                tramos = self._escalones([vals[c][k] for k in ok])
                for q, (desde, hasta, sube, k) in enumerate(tramos):
                    self.fila(es, fe + q, 0, [i + 2, c, desde, hasta, sube, xs[ok[k]] + 1])
                    if sube > self._tolerancia(c, est[c]["salto_mediano"], len(ok)) and desde <= (self.cfg.get("MIN_ESPECIAL_PERSISTENCIA") or 1) <= hasta:
                        por_historia.setdefault(h["id"], {}).setdefault(c, set()).add(xs[ok[k]])
                if tramos:
                    subidas[c] = (fe + 1, fe + len(tramos))
                    fe += len(tramos)
            self._calculo(ca, i, candidatas, (fx + 1, fx + len(ok)), nc, subidas)
            fx += len(ok)

            previo = None
            for k in range(n):
                self.fila(se, fs, 0, [h["id"], t["nombre"], xs[k] + 1, h["commits"][xs[k]]["hash"], int(t["ok"][k]), *(vals[c][k] for c in self.cols),
                                      0 if previo is None else previo[0], t["repeticiones"][k]])
                if t["ok"][k]:
                    # Subidas que solo superan la tolerancia por el redondeo binario: la herramienta las cuenta y una hoja de cálculo no
                    for j, c in enumerate(self.evolutivas) if previo else ():
                        d = vals[c][k] - vals[c][previo[1]]
                        for tol in (self.cfg["PISO"].get(c), self.cfg["TOLERANCIA_MIN"].get(c)):
                            if tol and d > tol and abs(d - tol) < 1e-9:
                                se.write_number(fs, self.c_redondeo + j, 1)
                    previo = (fs + 1, k)
                fs += 1

        # Tonos con recuento de tests: los que hay al descargar, o todos los distintos si son menos
        self.n_tonos = max([len(AZULES)] + [len(set().union(*m.values())) for m in por_historia.values()])

    def _tolerancia(self, c, salto_mediano, exitosos):
        """toleranciaRuido de src/domain.js con los parámetros de la herramienta; solo para reservar espacio."""
        piso, minimo = self.cfg["PISO"].get(c) or 0, self.cfg["TOLERANCIA_MIN"].get(c) or 0
        if piso <= 0:
            return minimo
        if c in self.tiempo or exitosos < 3:
            return max(piso, minimo)
        return min(piso, max(minimo, self.datos["ruidoK"] * salto_mediano / (.6745 * 2 ** .5)))

    @staticmethod
    def _escalones(y):
        """
        Mayor subida que ya no se deshace (escalonPersistenteDe de src/domain.js) para cada persistencia posible, uniendo las que dan
        lo mismo. Devuelve [persistencia desde, hasta, cuánto sube, posición]; la tolerancia se compara en _Calculo.
        """
        n, tramos = len(y), []
        minimos = y[:]
        for p in range(n - 2, -1, -1):
            minimos[p] = min(y[p], minimos[p + 1])
        for persistencia in range(1, n):
            mejor = None
            for p in range(1, n - persistencia + 1):
                desde = max(y[max(0, p - persistencia):p])
                sube = minimos[p] - desde
                if sube > 0 and (mejor is None or sube > mejor[0]):
                    mejor = (sube, next(q for q in range(p, n) if y[q] - desde <= 2 * sube))
            if mejor and tramos and tramos[-1][1] == persistencia - 1 and tuple(tramos[-1][2:]) == mejor:
                tramos[-1][1] = persistencia
            elif mejor:
                tramos.append([persistencia, persistencia, *mejor])
        return tramos

    def _exitosos(self, ws, h, t, ok, est, i, fx):
        """Commits exitosos de un test y sus candidatos a mínimo especial (minimoEspecialDe de src/domain.js). Devuelve las métricas con alguno."""
        con, x0, x1, nc, persist = set(), fx + 1, fx + len(ok), len(self.con_minimo), self.par("MIN_ESPECIAL_PERSISTENCIA")
        for p, k in enumerate(ok):
            r = fx + p
            self.fila(ws, r, 0, [h["id"], t["nombre"], t["xs"][k] + 1, *(t["valores"][c][k] for c in self.con_minimo)])
            for j, c in enumerate(self.con_minimo):
                y, alto, bajo = t["valores"][c][k], max(est[c]["med"], est[c]["avg"]), min(est[c]["med"], est[c]["avg"])
                # Solo puede haber mínimo bajo la referencia y después de haberla alcanzado (con mediana o con promedio)
                if y >= alto or not any(t["valores"][c][q] >= bajo for q in ok[:p]):
                    continue
                Y, q = letra(3 + j), r + 1
                ref, tol = f'_Calculo!{self.col_calculo("ref", c)}${i + 2}', f'_Calculo!{self.col_calculo("tol", c)}${i + 2}'
                rg = f"{Y}${x0}:{Y}${x1}"
                nivel = f"MAX({Y}{q}:INDEX({rg},{q - x0}+{persist}))"
                self.formula(ws, r, 3 + nc + j,
                             f'IF(OR({Y}{q}>={ref},{q - 1}+{persist}>{x1}),"",IF(OR(MAX({Y}${x0}:{Y}{q - 1})<{ref},{ref}-{nivel}<={tol}),"",'
                             f'IF({x1}-SUMPRODUCT(MAX(({rg}<={nivel}+{tol})*ROW({rg})))>=MAX({persist},SUMPRODUCT(--({rg}<={nivel}+{tol}))),"",{nivel})))')
                con.add(c)
        return con

    def _calculo(self, ws, i, candidatas, filas_ok, nc, subidas):
        """Salud de un test: las mismas reglas que toleranciaRuido, limiteCeroDe y puntajeEvolutivo de src/domain.js."""
        h, t = self.tests[i]
        r, e = i + 1, i + 2
        fx = lambda c, f: self.formula(ws, r, c, f)
        self.dato(ws, r, 0, f'{h["id"]}|{t["nombre"]}')
        fx(1, f"MATCH($A{e},{self.tabla(self.c_clave)},0)")
        puesta = lambda j: f"{letra(len(COL_CALCULO) + j)}{e}=1"
        for j in range(len(self.etiquetas)):
            fx(len(COL_CALCULO) + j, f'IF(INDEX({self.tabla(self.c_etq + j)},$B{e})="Sí",1,0)')
        tiene = lambda j, efecto: f'AND({puesta(j)},{self.efecto[j]}="{efecto}")'
        alguna = lambda efecto: "OR(" + ",".join([tiene(j, efecto) for j in range(len(self.etiquetas))] or ["FALSE"]) + ")"
        fx(2, f"IF({alguna(EXCLUYE)},1,0)")
        fx(3, f"IF({alguna(OMITE)},1,0)")
        fx(4, f"IF(OR(C{e}=1,D{e}=1,_Tests!$D{e}=1),0,1)")

        def primera(valor, defecto):
            f = entre_comillas(defecto)
            for j in reversed(range(len(self.etiquetas))):
                f = f"IF({tiene(j, EXCLUYE)},{entre_comillas(valor(self.etiquetas[j]))},{f})"
            return f
        fx(5, f'IF(C{e}=1,{primera(lambda x: x.get("corto") or "EXCL", "EXCL")},IF(_Tests!$D{e}=1,"NUEVO",IF(D{e}=1,"OMIT",I{e})))')
        fx(6, f'IF(C{e}=1,{primera(lambda x: x.get("badge") or "Excluido", "Excluido")},IF(_Tests!$D{e}=1,"Sin ejecuciones",IF(D{e}=1,"Omitido",'
              f'IF(_Tests!${T["n_exitosos"]}{e}=0,"Nunca pasa",IF(_Tests!$H{e}=1,"Falla: "&_Tests!${T["hash_falla"]}{e},IF(I{e}=0,"Sobre el límite",""))))))')
        resalta = '""'
        for j in reversed(range(len(self.etiquetas))):
            if self.etiquetas[j].get("resalta_fila"):
                resalta = f'IF({puesta(j)},{entre_comillas(self.etiquetas[j]["resalta_fila"])},{resalta})'
        fx(9, resalta)

        rango = lambda k: f'{letra(self.k0 + CALCULOS.index(k) * self.nm)}{e}:{letra(self.k0 + CALCULOS.index(k) * self.nm + self.ne - 1)}{e}'
        for col, k in ((7, "base"), (8, "score")):
            fx(col, f'IF(OR(_Tests!$D{e}=1,_Tests!$H{e}=1),0,IF(SUM({rango("ign")})={self.ne},100,ROUND(SUMPRODUCT((1-{rango("ign")})*{rango(k)})/({self.ne}-SUM({rango("ign")})),0)))')

        par = self.par
        for c in self.orden:
            p = self.param[c]
            K = lambda k: f"{self.col_calculo(k, c)}{e}"
            D = lambda k: f"_Tests!{self.col_test(k, c)}{e}"
            pon = lambda k, f: fx(self.k0 + CALCULOS.index(k) * self.nm + self.orden.index(c), f)
            mano = lambda j, si_no: f'IF({K("man")}=0,{si_no},IF(INDEX({self.manual(j)},MAX(1,{K("man")}))="",{si_no},INDEX({self.manual(j)},MAX(1,{K("man")}))))'
            pon("man", f'IF(QA_N_MANUALES=0,0,IFERROR(MATCH($A{e}&"|{c}",{self.manual(self.c_manual)},0),0))')
            pon("ign", "IF(OR(" + ",".join([f'AND({tiene(self.etiquetas.index(x), NO_APLICA)},{p["na"][j]}="Sí")' for j, x in enumerate(self.no_aplica)] or ["FALSE"]) + "),1,0)")
            aj = f"TRIM(INDEX({self.tabla(self.c_aj + self.cols.index(c))},$B{e}))"
            pon("aj", f'IF({par("AJUSTES_SALUD")}<>"Sí",0,IF(LEFT({aj},4)="sum_",1,IF(LEFT({aj},4)="res_",-1,0))*IFERROR(MIN(100,VALUE(MID({aj},5,3))),0))')
            b, a, v = K("base"), K("aj"), D("v")
            ajustado = f"ROUND({b}+IF({a}>0,100-{b},{b})*{a}/100,0)"
            o, l, tol = K("target"), K("lim0"), K("tol")
            if c in self.absolutas:
                pon("target", mano(4, par("DUP_OK")))
                pon("lim0", mano(5, par("DUP_RISK")))
                pon("base", f"IF(_Tests!$F{e}=0,0,IF({v}<={o},100,IF({v}>={l},0,ROUND(100*({l}-{v})/({l}-{o}),0))))")
                pon("score", ajustado)
                continue
            if c in self.tiempo:
                pon("tol", f'IF(N({p["piso"]})<=0,N({p["tol"]}),MAX({p["piso"]},{p["tol"]}))')
            else:
                pon("tol", f'IF(N({p["piso"]})<=0,N({p["tol"]}),IF(_Tests!$G{e}<3,MAX({p["piso"]},{p["tol"]}),MIN({p["piso"]},MAX({p["tol"]},{par("RUIDO_K")}*{D("salto_mediano")}/(0.6745*SQRT(2))))))')
            pon("ref", f'IF(_Tests!$G{e}=0,"",IF({par("REF_MODE")}="promedio",{D("avg")},{D("med")}))')
            objetivo = K("ref")
            if c in candidatas:
                z = letra(3 + nc + self.con_minimo.index(c))
                rg = f"_Exitosos!{z}{filas_ok[0]}:{z}{filas_ok[1]}"
                pon("minEsp", f'IF(COUNT({rg})=0,"",MIN({rg}))')
                objetivo = f'IF({K("minEsp")}<>"",{K("minEsp")},{K("ref")})'
            pon("target", mano(4, objetivo))
            auto = f'IF({p["rel"]}=0,{D("hMax")},{o}+{tol}+{p["esc"]}*MAX(ABS({o}),IF({p["piso"]}>0,{p["piso"]},1)))'
            pon("lim0", f'IF({o}="","",{mano(5, auto)})')
            desde = f'({o}+{tol}*{p["rel"]})'
            pon("base", f'IF(OR({o}="",_Tests!$H{e}=1),0,IF({v}<={o}+{tol},100,IF({l}-{desde}<={tol}*(1-{p["rel"]}),0,ROUND(MAX(0,MIN(100,100*({l}-{v})/({l}-{desde}))),0))))')
            pon("score", f"IF(_Tests!$H{e}=1,0,{ajustado})")
            if c in subidas:
                x = lambda q: "_Escalones!${0}${1}:${0}${2}".format(q, *subidas[c])
                toca = f'({x("C")}<={par("MIN_ESPECIAL_PERSISTENCIA")})*({x("D")}>={par("MIN_ESPECIAL_PERSISTENCIA")})'
                sube = f'SUMPRODUCT({toca}*{x("E")})'
                pon("esc_sube", f'IF(OR($E{e}=0,{K("ign")}=1),0,IF({sube}>{tol},{sube},0))')
                pon("esc", f'IF({K("esc_sube")}=0,0,SUMPRODUCT({toca}*{x("F")}))')

    def _rankings(self):
        """
        Orden de las métricas más débiles y de las consultas duplicadas, por historia y del proyecto, y los tests que nunca pasan.

        Un test que nunca pasó tiene todas sus métricas a 0 sin que ninguna diga nada de él: va en su propia lista. Las duplicadas se
        ordenan por su salud con los ajustes del QA (sum/res y límites manuales) y, a igual salud, por cuántas son; las que quedan
        en 100 pts, por los límites o porque el QA las dio por justificadas, no salen.
        """
        ws = self.h["_Rankings"]
        self.fila(ws, 0, 0, ["fila_test", "metrica_n", "orden_historia", "orden_proyecto", "exceso", None, None, "orden_duplicadas", "nunca_pasa"], self.f_cab)
        ws.freeze_panes(1, 0)
        r = 0
        for i in range(len(self.tests)):
            e = i + 2
            for j, c in enumerate(self.evolutivas):
                r += 1
                q, K = r + 1, lambda k: f"_Calculo!{self.col_calculo(k, c)}{e}"
                piso = self.param[c]["piso"]
                self.fila(ws, r, 0, [e, j + 1])
                self.formula(ws, r, 2, f'IF(AND(_Calculo!$E{e}=1,_Tests!${T["n_exitosos"]}{e}>0,{K("ign")}=0),{K("score")}*100000+{r},"")')
                self.formula(ws, r, 3, f'IF(C{q}="","",{K("score")}*4-IF({K("target")}="",-1,E{q}/(1+ABS(E{q})))+{r}*0.00000000001)')
                self.formula(ws, r, 4, f'IF(C{q}="","",IF({K("target")}="",-1,(_Tests!{self.col_test("v", c)}{e}-{K("target")})/MAX(ABS({K("target")}),IF({piso}>0,{piso},1))))')
            if self.dup:
                v, K = f'_Tests!{self.col_test("v", self.dup)}{e}', lambda k: f"_Calculo!{self.col_calculo(k, self.dup)}{e}"
                self.formula(ws, i + 1, 7, f'IF(AND(_Tests!$D{e}=0,_Calculo!$C{e}=0,{K("ign")}=0,N({v})>0,{K("score")}<100),(100-{K("score")})*10000000000+{v}*10000-{i + 1},"")')
            self.formula(ws, i + 1, 8, f'IF(AND(_Calculo!$E{e}=1,_Tests!${T["n_commits"]}{e}>0,_Tests!${T["n_exitosos"]}{e}=0),{i + 1},"")')
        self.lr = r + 1

    def _historias(self):
        """Salud y recuento de cada historia; la última fila es el total. A la derecha, los commits de cada una."""
        ws = self.h["_Historias"]
        self.fila(ws, 0, 0, COL_HISTORIAS, self.f_cab)
        ws.freeze_panes(1, 0)
        ultimos = [h["commits"][-1] for h in self.historias if h["commits"]]
        a = 2
        for i in range(self.ns + 1):
            r, e, total = i + 1, i + 2, i == self.ns
            if total:
                a, b = 2, self.lt
                nombre = f"Total ({self.ns} historias)" if self.ns > 1 else "Total"
                self.fila(ws, r, 0, [nombre, nombre, len(self.tests), 2])
                ultimo = max(ultimos, key=lambda c: c["fecha"])["hash"][:7]
            else:
                h = self.historias[i]
                b, col = a + len(h["tests"]) - 1, H0 + 2 * i
                self.fila(ws, r, 0, [self.selector(h), h["id"], len(h["tests"]), a, len(h["commits"]), col + 1])
                self.fila(ws, 0, col, [h["id"] + " commit", h["id"] + " fecha"], self.f_cab)
                for k, c in enumerate(h["commits"]):
                    self.fila(ws, k + 1, col, [c["hash"], c["fecha"][:10]])
                ultimo = h["commits"][-1]["hash"][:7] if h["commits"] else "-"
            self.dato(ws, r, COL_HISTORIAS.index("ultimo_commit"), ultimo)
            ca, te = (lambda n: f"_Calculo!${C.get(n, n)}${a}:${C.get(n, n)}${b}"), (lambda n: f"_Tests!${T[n]}${a}:${T[n]}${b}")
            suma = lambda *x: "SUMPRODUCT(" + "*".join(x) + ")"
            ev, falla, pasan, salud = ca("evaluable"), te("no_pasa_ultimo"), te("n_exitosos"), ca("salud")
            sin_asentar = f'({pasan}>0)*({falla}=0)*({pasan}<{self.par("OBJETIVO_MIN_COMMITS")})'
            E, N, factor = f'{H["evaluables"]}{e}', f'{H["sin_asentar"]}{e}', self.par("AVISO_SALTO_CONSULTAS")
            f = {"no_pasan": suma(ev, falla), "evaluables": f"SUM({ev})",
                 "salud": f'IF({E}=0,"",ROUND({suma(ev, salud)}/{E},0))', "salud_sin_ajustes": f'IF({E}=0,"",ROUND({suma(ev, ca("salud_sin_ajustes"))}/{E},0))',
                 "omitidos": suma(ca("omite"), f'(1-{te("sin_ejecutar")})', f'(1-{ca("excluye")})'), "excluidos": f'SUM({ca("excluye")})',
                 "sin_ejecutar": suma(te("sin_ejecutar"), f'(1-{ca("excluye")})'), "sin_asentar": suma(ev, sin_asentar),
                 "salud_sin_los_sin_asentar": f'IF({E}={N},"",ROUND(({suma(ev, salud)}-{suma(ev, sin_asentar, salud)})/({E}-{N}),0))',
                 "salto_consultas": f'IF({factor}<=1,0,{suma(ev, f"({pasan}>1)", "(1-" + ca(self.col_calculo("ign", self.consultas)) + ")", f"({te("salto_veces")}>={factor})")})' if self.consultas else "0",
                 "pasaban_y_no_pasan": suma(ev, falla, f"({pasan}>0)")}
            for n, x in f.items():
                self.formula(ws, r, COL_HISTORIAS.index(n), x)
            a = b + 1 if not total else a

    @staticmethod
    def selector(h):
        return f'{h["id"]} · {h["titulo"]}' if h["titulo"] else h["id"]

    # ── Metodología: parámetros, etiquetas y ajustes ──

    def _metodologia(self):
        ws, cfg, fmt = self.h[METODOLOGIA], self.cfg, self.fmt
        cel = lambda **k: fmt(valign="vcenter", border=1, border_color=BORDE, **k)
        entrada = cel(font_color="#0000FF", bg_color="#FFFFCC", align="center")
        entrada_txt = cel(font_color="#0000FF", bg_color="#FFFFCC")
        gris, idf, sale = cel(font_color="#6B7280", align="center", text_wrap=True), cel(bold=True), cel(align="center")
        txt = cel(text_wrap=True, font_color="#374151", font_size=9)
        cab = cel(bold=True, bg_color="#E5E7EB", font_color="#111827", text_wrap=True, align="center", font_size=9)
        nota = fmt(font_size=9, font_color="#6B7280", valign="vcenter", text_wrap=True)
        cambiado = self.cf(bg_color="#FED7AA", bold=True)
        ancho = self.c_salud + 1
        ws.hide_gridlines(2)
        for a, b, w in ((0, 0, 16), (1, 1, 225), (2, 2, 470), (3, 3, 170), (4, max(19, self.c_clave), 118)):
            ws.set_column_pixels(a, b, w)
        ws.set_column(self.c_clave, self.c_clave, 14, None, {"hidden": True})

        alturas = {}

        def con_alto(r, px):
            alturas[r] = px
            ws.set_row_pixels(r, px)

        def seccion(r, t):
            ws.merge_range(r, 1, r, ancho, t, fmt(bold=True, font_size=12, font_color="#FFFFFF", bg_color="#1F2937", valign="vcenter", indent=1))

        def parrafo(r, t, f=nota, largo=205, alto=16):
            ws.merge_range(r, 1, r, 7, "", f)
            ws.write_string(r, 1, t, f)
            con_alto(r, alto * max(1, -(-len(t) // largo)) + 5)

        def cabecera(r, titulos, alto=22):
            con_alto(r, alto)
            for j, t in enumerate(titulos):
                ws.write_string(r, 1 + j, t, cab)

        def editable(r, c, v, ref, validacion, f=entrada, f_ref=gris, comparar="{0}<>{1}"):
            """Celda amarilla con el valor de la herramienta en `ref`: se pinta de naranja si se cambia."""
            for col, ff in ((c, f), (ref, f_ref)):
                self.dato(ws, r, col, v, ff) if v is not None else ws.write_blank(r, col, None, ff)
            ws.data_validation(r, c, r, c, validacion)
            ws.conditional_format(r, c, r, c, {"type": "formula", "criteria": "=" + comparar.format(celda(r, c, True, True), celda(r, ref, True, True)), "format": cambiado})
            return MET + celda(r, c, True, True)

        # Cada sección se pliega con el botón + / − que queda junto a su título
        ws.outline_settings(True, False, True, False)
        ws.set_row_pixels(0, 34)
        ws.merge_range(0, 1, 0, ancho, "Metodología y ajustes QA", fmt(bold=True, font_size=16, font_color="#111827", valign="vcenter"))
        parrafo(1, "Las celdas amarillas se pueden cambiar: la salud, los límites y los gráficos de todas las hojas se recalculan al momento. La columna «qa-metrics» conserva el valor de la herramienta al descargar el libro. Las secciones están plegadas: ábrelas con el + de la izquierda, o todas con el 2 de la esquina.")
        r, titulos = 3, []

        # 1 · Parámetros generales
        titulos.append(r)
        seccion(r, "1. Parámetros generales")
        r += 1
        cabecera(r, ["Parámetro", "Qué hace", "Valor", "qa-metrics"])
        rel = cfg.get("ESCALA_RELATIVA") or {}
        num = lambda x, d=0: x if isinstance(x, (int, float)) and not isinstance(x, bool) else d
        generales = [
            ("AJUSTES_SALUD", "Aplicar los ajustes de salud sum/res escritos en la sección 6. Con «No» se ve la salud sin correcciones.", "Sí", ["Sí", "No"]),
            ("REF_MODE", "Referencia de cada métrica: mediana o promedio de los commits en que el test pasa. Es el objetivo de 100 puntos si no hay un mínimo especial.", self.datos["refMode"], ["mediana", "promedio"]),
            ("ESCALA_SALUD", "relativa: el límite de 0 puntos es objetivo + tolerancia + r·máx(|objetivo|, unidad). historica: es el máximo histórico exitoso.", "historica" if cfg.get("ESCALA_SALUD") == "historica" else "relativa", ["relativa", "historica"]),
            ("ESCALA_RELATIVA", "Fracción r por defecto, para las métricas que no tienen una propia en la sección 2.", num(rel.get("default")), (0, 100)),
            ("MIN_ESPECIAL_PERSISTENCIA", "Commits exitosos seguidos que debe mantenerse una bajada para fijar un mínimo especial (nuevo objetivo de 100 puntos), o una subida para contar como escalón.", max(1, round(num(cfg.get("MIN_ESPECIAL_PERSISTENCIA"), 1))), "entero1"),
            ("RUIDO_K", "Multiplicador k de la tolerancia de ruido (k·σ), con σ sacada de la mediana de los saltos entre commits exitosos. En la herramienta está fijo en el código.", self.datos["ruidoK"], (0, 100)),
            ("DUP_OK", "Consultas duplicadas: 100 puntos con esta cantidad o menos.", num(cfg.get("DUP_OK")), (0, 100000)),
            ("DUP_RISK", "Consultas duplicadas: 0 puntos con esta cantidad o más.", num(cfg.get("DUP_RISK")), (0, 100000)),
            ("OBJETIVO_MIN_COMMITS", "Aviso «Sin asentar» si el test pasa en menos commits que estos (0 = sin aviso). No cambia la salud.", round(num(cfg.get("OBJETIVO_MIN_COMMITS"))), "entero0"),
            ("AVISO_SALTO_CONSULTAS", "Aviso «Salto de consultas» si se multiplican o dividen por este factor o más entre dos commits exitosos (0 = sin aviso). No cambia la salud.", num(cfg.get("AVISO_SALTO_CONSULTAS")), (0, 100000))]
        for nombre, que, v, tipo in generales:
            r += 1
            con_alto(r, 34)
            ws.write_string(r, 1, nombre, idf)
            ws.write_string(r, 2, que, txt)
            val = {"validate": "list", "source": tipo} if isinstance(tipo, list) else \
                {"validate": "integer", "criteria": "between", "minimum": int(tipo[-1]), "maximum": 1000} if isinstance(tipo, str) else \
                {"validate": "decimal", "criteria": "between", "minimum": tipo[0], "maximum": tipo[1]}
            ref = editable(r, 3, v, 4, {**val, "ignore_blank": False, "error_title": nombre, "error_message": "Valor no válido para este parámetro."})
            self.wb.define_name(self.par(nombre), "=" + ref)

        # 2 · Parámetros por métrica
        r += 2
        titulos.append(r)
        seccion(r, "2. Parámetros por métrica")
        r += 1
        na = len(self.no_aplica)
        c_r, c_rel, c_ref = 6 + na, 7 + na, 8 + na
        cabecera(r, ["Métrica", "Unidad, qué mide y cómo se obtiene el valor de cada commit", "PISO (tope de la tolerancia, en su unidad)", "TOLERANCIA_MIN (piso, en su unidad)", "ESCALA_ RELATIVA (r, sin unidad)", *(f'Con {e["id"]} no aplica' for e in self.no_aplica),
                     "r efectiva", "Usa escala relativa", "qa-metrics: PISO", "qa-metrics: TOL. MIN", "qa-metrics: ESCALA", *(f'qa-metrics: {e["id"]}' for e in self.no_aplica)], 48)
        self.param, fila_m0 = {}, r + 1
        for c in self.cols:
            r += 1
            ab = c in self.absolutas
            con_alto(r, 48)
            ws.write_string(r, 1, c, idf)
            ws.write_string(r, 2, f"{self.con_unidad(c)}. {self.mide[c]} Valor del commit: ".replace(".  ", ". ") + ("mediana de las repeticiones que pasan; se puntúa con DUP_OK y DUP_RISK y no entra en la salud del test." if ab else
                            "mínimo de las repeticiones que pasan (tiempo, sin mínimo especial)." if c in self.tiempo else "mediana de las repeticiones que pasan."), txt)
            refs = []
            for j, (k, ayuda) in enumerate((("PISO", "Vacío = 0: la tolerancia es solo TOLERANCIA_MIN."), ("TOLERANCIA_MIN", "Vacío = 0."),
                                            ("ESCALA_RELATIVA", "Vacío = la fracción por defecto de la sección 1. 0 = escala histórica."))):
                if ab:
                    ws.write_string(r, 3 + j, "—", gris)
                    ws.write_string(r, c_ref + j, "—", gris)
                    continue
                refs.append(editable(r, 3 + j, (cfg.get(k) or {}).get(c), c_ref + j, {"validate": "decimal", "criteria": ">=", "value": 0, "input_title": k, "input_message": ayuda}, comparar='{0}&""<>{1}&""'))
            aplica = [editable(r, 6 + j, "Sí" if c in e["metricas"] else "No", c_ref + 3 + j, {"validate": "list", "source": ["Sí", "No"]}) for j, e in enumerate(self.no_aplica)]
            if ab:
                ws.write_string(r, c_r, "—", gris)
                ws.write_string(r, c_rel, "—", gris)
                self.param[c] = {"na": aplica}
                continue
            self.formula(ws, r, c_r, f'IF({celda(r, 5)}="",{self.par("ESCALA_RELATIVA")},{celda(r, 5)})', sale)
            self.formula(ws, r, c_rel, f'IF(AND({self.par("ESCALA_SALUD")}="relativa",{celda(r, c_r)}>0),1,0)', sale)
            self.param[c] = {"piso": refs[0], "tol": refs[1], "esc": MET + celda(r, c_r, True, True), "rel": MET + celda(r, c_rel, True, True), "na": aplica}
        fila_m1 = r

        # 3 · Etiquetas del sistema
        r += 2
        titulos.append(r)
        seccion(r, "3. Etiquetas del sistema")
        r += 1
        cabecera(r, ["Etiqueta", "Motivo", "Efecto", "qa-metrics"])
        self.efecto = []
        for e in self.etiquetas:
            r += 1
            con_alto(r, 48)
            ws.write_string(r, 1, e["id"], idf)
            ws.write_string(r, 2, str(e.get("motivo") or ""), txt)
            v = NO_APLICA if e.get("metricas") else EXCLUYE if e.get("excluye_test") else OMITE if e.get("omite_test") else SIN_EFECTO
            self.efecto.append(editable(r, 3, v, 4, {"validate": "list", "source": [NO_APLICA, SIN_EFECTO] if e.get("metricas") else [EXCLUYE, OMITE, SIN_EFECTO]}))
        for e in (x for x in cfg.get("ETIQUETAS") or [] if x.get("dinamica")):
            r += 1
            con_alto(r, 48)
            for j, (t, f) in enumerate(((e["id"], idf), (str(e.get("motivo") or ""), txt), ("Ver AJUSTES_SALUD", gris), ("", gris))):
                ws.write_string(r, 1 + j, t, f)
        r += 1
        parrafo(r, "«Excluye de la salud»: el test no cuenta en la salud de la historia y sale sin barra, marcado con su motivo. «Omite el test»: tampoco cuenta y sale marcado como OMIT. Las etiquetas de cada test se escriben en la sección 6.")

        # 4 · Ajustes manuales de gráficos
        manuales = [(h["id"], t["nombre"], c, m) for h, t in self.tests for c, m in t["manuales"].items() if c in self.cols]
        r += 2
        titulos.append(r)
        seccion(r, "4. Ajustes de gráficos por test (parámetros manuales)")
        r += 1
        parrafo(r, "Fija a mano el objetivo o los límites de una métrica de un test, como la sección 5 de su caso en el .md. Los valores van en la unidad de la métrica (sección 2). En duplicadas, el objetivo es el límite de 100 puntos. Deja vacío lo que no quieras fijar.")
        r += 1
        cabecera(r, ["Historia", "Test", "Métrica", "Objetivo (100 pts)", "Límite 0 pts", "Mínimo", "Motivo", "Estado"], 34)
        self.fila_manual, self.n_manual, self.c_manual = r + 1, max(MANUALES_MIN, len(manuales) + 6), self.c_clave
        for k in range(self.n_manual):
            r += 1
            h, t, c, m = manuales[k] if k < len(manuales) else (None, None, None, {})
            for j, (v, f) in enumerate(((h, entrada_txt), (t, entrada_txt), (c, entrada_txt), (m.get("obj"), entrada), (m.get("lim"), entrada), (m.get("min"), entrada), (m.get("motivo") or None, entrada_txt))):
                self.dato(ws, r, 1 + j, v, f) if v is not None else ws.write_blank(r, 1 + j, None, f)
            x, y, z, clave = celda(r, 1), celda(r, 2), celda(r, 3), celda(r, self.c_clave)
            self.formula(ws, r, self.c_clave, f'IF(OR({x}="",{y}="",{z}=""),"",{x}&"|"&{y}&"|"&{z})')
            self.formula(ws, r, 8, f'IF({clave}="","",IF(ISNUMBER(MATCH({x}&"|"&{y},_Calculo!$A$2:$A${self.lt},0)),"Aplicado","No existe"))', sale)
        a = self.fila_manual
        ws.data_validation(a, 1, r, 1, {"validate": "list", "source": f"=_Historias!$B$2:$B${self.ns + 1}"})
        ws.data_validation(a, 3, r, 3, {"validate": "list", "source": f"={MET}$B${fila_m0 + 1}:$B${fila_m1 + 1}"})
        ws.data_validation(a, 4, r, 6, {"validate": "decimal", "criteria": ">=", "value": 0})
        r += 1
        col = letra(self.c_clave)
        self.formula(ws, r, self.c_clave, f'SUMPRODUCT(--(${col}${a + 1}:${col}${r}<>""))')
        self.wb.define_name("QA_N_MANUALES", f"={MET}${col}${r + 1}")

        # 5 · Texto de la metodología (la sección sobre el contenido de los informes no es de este libro)
        textos = [x for x in cfg.get("METODOLOGIA") or [] if not re.search(r"informe", str(x.get("title")), re.I)]
        textos.append({"title": "En este libro", "items": [
            "La salud se calcula con fórmulas (hojas ocultas _Calculo y _Exitosos) a partir de esta hoja. Los valores de cada commit son los que saca la herramienta de los .csv, ya resumidos en _Series: cambiar una celda de las hojas de cada .csv no los recalcula.",
            "Cada métrica lleva su unidad en el título de su gráfico o de su columna; los números de debajo van en ella. «pts» son puntos de salud, de 0 a 100. En las hojas de cada .csv la unidad del encabezado es solo formato: la celda conserva el nombre de la columna.",
            "Las etiquetas y los ajustes se copiaron de los .md al descargar. Cambiarlos aquí no cambia los .md, ni al revés.",
            "Con la casilla «Coordinar hojas» sin marcar, cada hoja muestra la historia elegida en ella. Marcada, todas muestran la misma: la de la hoja donde se marcó y, después, la última que se elija en cualquiera. La casilla es una sola: se marca y se quita desde la hoja que sea. Esta hoja vale siempre para todas.",
            "No están la verificación automática de etiquetas ni lo que sale de los .md y los .py: diseño del caso, observaciones QA y código."]})
        r += 2
        titulos.append(r)
        seccion(r, "5. Metodología de qa-metrics")
        for x in textos:
            r += 1
            ws.merge_range(r, 1, r, 7, "", fmt(bold=True, font_color="#111827", valign="vcenter"))
            ws.write_string(r, 1, str(x.get("title") or ""), fmt(bold=True, font_color="#111827", valign="vcenter"))
            con_alto(r, 22)
            for it in x.get("items") or []:
                r += 1
                parrafo(r, "•  " + str(it), fmt(font_size=9, font_color="#374151", valign="top", text_wrap=True), 200, 15)

        # 6 · Etiquetas y ajustes por test
        r += 2
        titulos.append(r)
        seccion(r, "6. Etiquetas y ajustes de salud por test")
        r += 1
        parrafo(r, "Etiquetas: escribe Sí o deja vacío. Ajustes: sum_N sube la salud de la métrica un N % de lo que le falta para 100; res_N la baja un N % de lo que tiene; con ! delante (!sum_50) queda escrito sin aplicarse. Usa el filtro de «Historia» para ver solo una.")
        r += 1
        cabecera(r, ["Historia", "Test", *(e["id"] for e in self.etiquetas), *self.cols, "Salud sin ajustes sum/res (pts)", "Salud (pts)"], 48)
        ws.write_string(r, self.c_clave, "clave", cab)
        fila_cab, a = r, r + 1
        self.fila_tabla = a
        for h, t in self.tests:
            r += 1
            ws.write_string(r, 1, h["id"], idf)
            ws.write_string(r, 2, t["nombre"], cel(font_size=9))
            for j, e in enumerate(self.etiquetas):
                ws.write_string(r, self.c_etq + j, "Sí", entrada) if t["etiquetas"].get(e["id"].lower()) == "on" else ws.write_blank(r, self.c_etq + j, None, entrada)
            for j, c in enumerate(self.cols):
                aj = t["ajustes"].get(c)
                if not aj:
                    ws.write_blank(r, self.c_aj + j, None, entrada)
                    continue
                ws.write_string(r, self.c_aj + j, aj["texto"], entrada)
                if aj.get("nota"):
                    ws.write_comment(r, self.c_aj + j, aj["nota"])
            clave = celda(r, self.c_clave)
            self.formula(ws, r, self.c_clave, f'{celda(r, 1)}&"|"&{celda(r, 2)}')
            fila = f"MATCH({clave},_Calculo!$A$1:$A${self.lt},0)"
            for j, n in enumerate(("salud_sin_ajustes", "salud")):
                self.formula(ws, r, self.c_salud + j, f'IF({self.de_calculo(C["evaluable"], fila)}=0,"—",{self.de_calculo(C[n], fila)})', sale)
        ws.autofilter(fila_cab, 1, r, self.c_salud + 1)
        colores_de_salud(self, ws, a, self.c_salud, r, self.c_salud + 1)
        if self.etiquetas:
            ws.data_validation(a, self.c_etq, r, self.c_aj - 1, {"validate": "list", "source": ["Sí"]})
            ws.conditional_format(a, self.c_etq, r, self.c_aj - 1, {"type": "cell", "criteria": "==", "value": '"Sí"', "format": self.cf(bg_color="#FDE68A", font_color="#92400E")})
        for j, c in enumerate(self.cols):
            q = f'SUBSTITUTE({celda(a, self.c_aj + j)},"!","")'
            ws.data_validation(a, self.c_aj + j, r, self.c_aj + j, {
                "validate": "custom", "value": f'=AND(OR(LEFT({q},4)="sum_",LEFT({q},4)="res_"),ISNUMBER(VALUE(MID({q},5,3))),LEN({q})<=7)', "input_title": self.corto[c][:32],
                "input_message": "sum_N sube, res_N baja (N de 0 a 100). Vacío = sin ajuste.", "error_title": "Ajuste de salud", "error_message": "Escribe sum_N o res_N, con N entre 0 y 100. Por ejemplo: sum_50."})
        self._cf_ajustes(ws, a, self.c_aj, r, self.c_salud - 1)

        for f in titulos:
            ws.set_row_pixels(f, 26, None, {"collapsed": True})
        for f in range(titulos[0] + 1, r + 1):
            if f not in titulos and f + 1 not in titulos:  # queda fuera la fila en blanco que separa las secciones
                ws.set_row_pixels(f, alturas.get(f, 20), None, {"level": 1, "hidden": True})

        ws.freeze_panes(2, 0)
        ws.set_landscape()
        ws.set_paper(8)
        ws.fit_to_pages(1, 0)
        ws.set_tab_color("#D97706")

    def _cf_ajustes(self, ws, r1, c1, r2, c2):
        for pre, f in (("sum_", self.cf(bg_color="#BBF7D0", font_color="#166534")), ("res_", self.cf(bg_color="#FECACA", font_color="#991B1B"))):
            ws.conditional_format(r1, c1, r2, c2, {"type": "text", "criteria": "begins with", "value": pre, "format": f})

    # ── Secciones: una hoja cada una, con su selector ──

    def _secciones(self):
        for dibujar in (self._resumen_por_historia, self._resumen_por_test, self._debiles_y_duplicadas, self._evolucion_e_historico):
            dibujar()
        self.h[SECCIONES[0]].activate()

    def _resumen_por_historia(self):
        s = Seccion(self, "Resumen por historia", "_V_historias", "Compara todas las historias en su último commit. El detalle de cada una está en «Resumen por test».", con_historia=False)
        s.banda("Salud por historia de usuario (0-100) en su último commit")
        columnas = [("Historia", 8, None), ("Salud (pts)", 1, "salud"), ("0 → 100 pts", 4, None), ("Sin sum/res (pts)", 1, "salud_sin_ajustes"), ("Tests", 1, "tests"),
                    ("Evalua- dos", 1, "evaluables"), ("No pasan", 1, "no_pasan"), ("Omitidos", 1, "omitidos"), ("Exclui- dos", 1, "excluidos"), ("Sin ejecutar", 1, "sin_ejecutar"),
                    ("Sin asentar", 1, "sin_asentar"), ("Salto consult.", 1, "salto_consultas"), ("Último commit", 2, "ultimo_commit")]
        s.encabezado([(t, w) for t, w, _ in columnas], 40, {"Historia"})
        a = s.r
        for i in range(self.ns + 1):
            q, c, total = i + 2, 1, i == self.ns
            s.ws.set_row_pixels(a + i, 18)
            for t, w, col in columnas:
                x = f"_Historias!${H.get(col, 'A')}${q}"
                if t == "Historia":
                    f = "=_Historias!$B$%d" % q if total else \
                        f'=_Historias!$A${q}&IF(_Historias!${H["evaluables"]}${q}=0,"  —  sin evaluar: sus "&_Historias!${H["tests"]}${q}&" tests están fuera","")'
                elif col is None:
                    f = None  # aquí va la imagen de las barras: nada escrito debajo
                else:
                    f = f'=IF({x}="","—",{x})' if col.startswith("salud") else f"={x}"
                formato = s.t8(bold=True, bg_color="#F3F4F6", align="left" if t == "Historia" else "center") if total else \
                    s.t8(shrink=True) if t == "Historia" else s.t8(align="center", bold=col == "salud")
                s.pon(a + i, c, w, f, formato)
                c += w
        z = a + self.ns - 1
        s.regla(a, 10, z, 13, f'$J{a + 1}="—"', bg_color="#E5E7EB")
        s.salud(a, 9, z + 1, 9)
        s.salud(a, 14, z + 1, 14)
        s.ws.conditional_format(a, 17, z, 17, {"type": "cell", "criteria": ">", "value": 0, "format": self.cf(font_color="#B91C1C", bold=True)})
        s.ws.conditional_format(a, 15, z, 22, {"type": "cell", "criteria": "==", "value": 0, "format": self.cf(font_color="#C4C9D1")})
        col = s.vista.barras("historia", self.ns, lambda i: f"_Historias!${H['historia']}${i + 2}", lambda i: f"N(_Historias!${H['salud']}${i + 2})")
        s.barras(col, 0, self.ns, a, 10, 4 * ANCHO, "Salud por historia de usuario")
        s.r = z + 2
        s.cerrar()

    def _debiles_y_duplicadas(self):
        s = Seccion(self, "Más débiles y duplicadas", "_V_debiles", "A la izquierda, la historia elegida; a la derecha, todo el proyecto.", columnas=COLUMNAS + 1)
        v, ref = s.vista, s.vista.ref
        fila_1, tests = ref["primera_fila"], ref["tests"]
        # Filas para los que nunca pasan: los que hay al descargar. Si al quitar una etiqueta hubiera más, el título dice cuántos son
        fuera = {e["id"].lower() for e in self.etiquetas if e.get("excluye_test") or e.get("omite_test")}
        cuenta = lambda t: t["xs"] and not any(t["ok"]) and not any(t["etiquetas"].get(e) == "on" for e in fuera)
        nunca = [sum(1 for t in h["tests"] if cuenta(t)) for h in self.historias]
        # Tablas: (clave, título, columna y orden de _Rankings en la historia y en el proyecto, filas de _Rankings por test, puestos en la historia y en el proyecto)
        tablas = [("debiles", "Métricas más débiles", "C", "D", "SMALL", self.ne, TOP, TOP)]
        if self.dup:
            tablas.append(("duplicadas", "Más consultas duplicadas, con ajustes QA", "H", "H", "LARGE", 1, TOP, TOP))
        tablas.append(("nunca", "Tests que nunca pasan", "I", "I", "SMALL", 1, max(1, *nunca), max(1, sum(nunca))))
        mitad, IZQUIERDA = COLUMNAS // 2, ("Test", "Métrica")
        s.ws.set_column_pixels(1 + mitad, 1 + mitad, 30)  # calle entre las tablas de la izquierda y las de la derecha

        def ranking(c0, tabla, proyecto):
            """Tabla con su banda y su encabezado, como los de las demás hojas."""
            que, titulo, x_historia, x_proyecto, orden, por_test, *puestos = tabla
            puestos = puestos[proyecto]
            hist = [("Historia", 1)] if proyecto else []
            w_test = 0 if proyecto else 1  # sin la columna de la historia, el test gana una
            cabs = {
                "debiles": [*hist, ("Test", 4 + w_test), ("Métrica (unidad de sus valores)", 2), ("Último", 1), ("Obj. (100 pts)", 1), ("Tipo obj.", 1), ("Máx. hist.", 1), ("Salud (pts)", 1)],
                "duplicadas": [("#", 1), *hist, ("Test", 5 + w_test), ("Último (consultas)", 1), ("Máx. hist. (consultas)", 1), ("Sin sum/res (pts)", 1), ("Ajuste QA (%)", 1), ("Salud (pts)", 1)],
                "nunca": [*hist, ("Test", 6 + w_test), ("Commits medidos", 1), ("Repet. que pasan", 1), ("Última ejecución", 3)]}[que]

            # Fila de _Rankings de cada puesto; en las listas con una fila por test, es también la suya en _Tests
            x, fin, j = x_proyecto if proyecto else x_historia, self.lr if por_test > 1 else self.lt, v.col
            col = f"_Rankings!${x}$1:${x}${fin}"
            desde = f"({fila_1}-2)*{por_test}+2"
            rango = col if proyecto else f"INDEX({col},{desde}):INDEX({col},{desde}+{tests}*{por_test}-1)"
            v.col += 1
            v.ws.write(R0 - 1, j, f"{que}_{'proyecto' if proyecto else 'historia'}", self.f_cab)
            for k in range(puestos):
                self.formula(v.ws, R0 + k, j, f"IFERROR(MATCH({orden}({rango},{k + 1}),{col},0),0)")
            donde = f'"&{v.historia("historia")}&"' if not proyecto else f"todo el proyecto ({self.ns} historias)"
            cuantos = f'&"  ·  "&COUNT({rango})' if que == "nunca" else ""

            r, c = s.r, c0
            s.pon(r, c0, mitad, f'="{titulo}  ·  {donde}"{cuantos}', s.f_banda)
            for t, w in cabs:
                s.pon(r + 1, c, w, t, s.t8(bold=True, bg_color="#E5E7EB", text_wrap=True, align="left" if t.startswith(IZQUIERDA) else "center", font_size=7 if "(consultas)" in t else 8))
                c += w
            for k in range(puestos):
                x = f"{v.nombre}!${letra(j)}${R0 + k + 1}"
                e = f"INDEX(_Rankings!$A$1:$A${self.lr},{x})" if por_test > 1 else x
                m = f"INDEX(_Rankings!$B$1:$B${self.lr},{x})" if por_test > 1 else self.nm
                te = lambda k_: f"INDEX(_Tests!$A$1:${letra(T0 + len(DATOS) * self.nm)}${self.lt},{e},{T0 + DATOS.index(k_) * self.nm}+{m})"
                ca = lambda k_: f"INDEX(_Calculo!$A$1:${letra(self.k0 + len(CALCULOS) * self.nm)}${self.lt},{e},{self.k0 + CALCULOS.index(k_) * self.nm}+{m})"
                man, aj = ca("man"), ca("aj")
                nombres = "{" + ",".join(entre_comillas(self.con_unidad(q)) for q in self.orden) + "}"
                manual = lambda q: f'IF({man}=0,"",INDEX({self.manual(q)},MAX(1,{man})))'
                f = {"#": k + 1, "Historia": v.test("historia", e), "Test": v.test("etiqueta_corta", e), "Métrica": f"INDEX({nombres},{m})",
                     "Último": o_guion(te("v")), "Obj.": o_guion(ca("target")), "Máx. hist.": o_guion(te("hMax")), "Salud": ca("score"),
                     "Tipo obj.": f'IF({ca("target")}="","-",IF({manual(4)}<>"","Manual",IF({ca("minEsp")}<>"","Mín. esp.",IF({self.par("REF_MODE")}="promedio","Promedio","Mediana"))))',
                     "Sin sum/res": ca("base"), "Ajuste QA": f'IF({aj}=0,IF({manual(4)}&{manual(5)}<>"","límite","-"),IF({aj}>0,"sum_","res_")&ABS({aj}))',
                     "Commits medidos": v.test("n_commits", e), "Repet. que pasan": v.test("repeticiones_ultimo", e), "Última ejecución": v.test("ultima_ejecucion", e)}
                c = c0
                for t, w in cabs:
                    nada = '"Ninguno"' if t == "Test" and not k else '""'
                    s.pon(r + 2 + k, c, w, f'=IF({x}=0,{nada},{f[re.sub(" [(].*", "", t)]})', s.t8(shrink=True, bold=t.startswith("Salud"), align="left" if t.startswith(IZQUIERDA) else "center"))
                    c += w
            c = c0
            for t, w in cabs:
                if t.endswith("(pts)") and t.startswith(("Salud", "Sin")):
                    s.salud(r + 2, c, r + 1 + puestos, c)
                c += w

        for i, tabla in enumerate(tablas):
            if i:
                s.alto(28)
                s.r += 1
            puestos = tabla[-1]
            for k, h in enumerate([26, 40] + [18] * puestos):
                s.ws.set_row_pixels(s.r + k, h)
            ranking(1, tabla, False)
            ranking(2 + mitad, tabla, True)
            s.r += puestos + 2
        s.cerrar()

    def _evolucion_e_historico(self):
        s = Seccion(self, "Evolución e histórico", "_V_evolucion", "Elige la historia y uno de sus tests con los menús amarillos. A la izquierda, los gráficos; a la derecha, el valor de cada commit.",
                    con_test=True, derecha=COLUMNAS)
        v = s.vista
        r_banda = s.r
        s.banda(f'="Evolución por métrica  ·  "&{v.test("test")}')
        s.linea("Desplázate a la derecha para ver el valor exacto de cada commit  →", 30, "#6B7280", align="right", italic=True)
        s.fijar()
        inicio = s.r
        alto_fila, alto = 20, 250
        filas, ancho = -(-alto // alto_fila) + 3, s.n // 3
        # Altura fija: con la automática, una fila más baja dejaría cada gráfico encima del título del siguiente
        for i in range(max((self.nm // 3 + 1) * filas, self.nc)):
            s.ws.set_row_pixels(inicio + i, alto_fila)
        eje = {"name": "Arial", "size": 8, "color": "#4B5563"}
        eje_x = {"num_font": eje, "interval_unit": max(1, round(self.nc / 5)), "interval_tick": max(1, round(self.nc / 5)), "line": {"color": "#9CA3AF"},
                 "position_axis": "on_tick", "label_position": "low", "major_tick_mark": "none", "minor_tick_mark": "none"}
        eje_y = {"name_font": {**eje, "bold": False}, "min": 0, "num_font": eje, "major_gridlines": {"visible": False}, "line": {"color": "#9CA3AF"}, "major_tick_mark": "outside"}
        rango = lambda c: [v.nombre, R0, c, R0 + self.nc - 1, c]
        for j, c in enumerate(self.por_seccion):
            ab = c in self.absolutas
            p, s0 = v.series(c)
            r, c0 = s.r + (j // 3) * filas, 1 + (j % 3) * ancho
            col = lambda k: s0 + SERIES.index(k)
            # Título: métrica, salud y, si tiene ajuste, cuál y la salud sin él
            puntos = dict(num_format='0" pts"', align="center", valign="vcenter", shrink=True)
            s.pon(r, c0, ancho - 4, self.con_unidad(c), self.fmt(bold=True, font_color="#111827", align="right", valign="vcenter", shrink=True, indent=1))
            s.pon(r, c0 + ancho - 4, 1, "=" + p["pts"], self.fmt(bold=True, font_size=9, **puntos))
            s.pon(r, c0 + ancho - 3, 2, "=" + p["nota"], self.fmt(font_size=8, font_color="#6B7280", align="right", valign="vcenter", shrink=True))
            s.pon(r, c0 + ancho - 1, 1, "=" + p["sin_ajuste"], self.fmt(font_size=9, **puntos))
            s.salud(r, c0 + ancho - 4, r, c0 + ancho - 4, mas=[c0 + ancho - 1])
            s.pon(r + 1, c0, ancho, "=" + p["sub"], self.fmt(font_size=8, font_color="#4B5563", align="center", valign="vcenter", shrink=True))
            # Zonas apiladas: superpuestas, Google Sheets mezcla sus colores, porque pinta todas las áreas translúcidas.
            # Al guardar el libro desde Calc, las líneas también se apilan; aquí manda Sheets, que es donde se guarda
            area = self.wb.add_chart({"type": "area", "subtype": "stacked"})
            for k in SERIES[:ZONAS]:
                area.add_series({"name": [v.nombre, R0 - 1, col(k)], "categories": rango(6), "values": rango(col(k)),
                                 "fill": {"color": para_area((COLOR_ZONA_ABS if ab else COLOR_ZONA).get(k, "#FFFFFF"))}, "border": {"none": True}})
            lineas = self.wb.add_chart({"type": "line"})
            for k, color, grosor, trazo, nombre in (
                    ("lim0", "#F59E0B" if ab else "#DC2626", 1.25, "dash", "Límite 0 pts"), ("hMax", "#6B7280", 1, "round_dot", "Máx. histórico (OK)"),
                    ("hMin", "#16A34A" if ab else "#6B7280", 1.25 if ab else 1.5, "dash", "Límite 100 pts" if ab else "Mín. histórico (OK)"),
                    ("obj", "#16A34A", 2, "dash", "Objetivo 100 (mín. especial)"), ("obj_manual", "#16A34A", 2, "dash", "Objetivo 100 (manual)"), ("med", "#7C3AED", 1.25 if ab else 1.75, "dash", "Mediana (exitosos)"),
                    ("avg", "#EA580C", 1.25, "round_dot", "Promedio (exitosos)"), ("actual", "#7FA3F3", 1, "square_dot", "Valor actual")):
                lineas.add_series({"name": nombre, "categories": rango(6), "values": rango(col(k)), "line": {"color": color, "width": grosor, "dash_type": trazo}, "marker": {"type": "none"}})
            lineas.add_series({"name": self.corto[c], "categories": rango(6), "values": rango(col("valor")), "line": {"color": "#2563EB", "width": 2}, "marker": {"type": "none"}})
            # La línea lleva el color del punto porque Google Sheets lo toma de ella. No se ve: la de «pasa» coincide con la del valor y
            # las demás series no tienen dos puntos seguidos
            for k, color, tam, nombre in (("pasa", "#2563EB", 3, "Pasa"), ("no_pasa_impar", "#DC2626", 3, "No pasa"), ("no_pasa_par", "#DC2626", 3, "No pasa"), ("ultimo_pasa", "#2563EB", 7, "Último commit (pasa)"),
                                          ("ultimo_no_pasa", "#DC2626", 7, "Último commit (no pasa)")):
                lineas.add_series({"name": nombre, "categories": rango(6), "values": rango(col(k)), "line": {"color": color, "width": .75},
                                   "marker": {"type": "circle", "size": tam, "fill": {"color": color}, "border": {"color": color}}})
            area.combine(lineas)
            area.set_x_axis(eje_x)
            area.set_y_axis({**eje_y, "name": self.unidad[c]} if self.unidad[c] else eje_y)
            area.set_plotarea({"fill": {"color": "#FFFFFF"}, "border": {"none": True}})
            area.show_na_as_empty_cell()
            # XlsxWriter omite el valor por defecto; explícito, ningún programa une los puntos separados por #N/A
            area._write_disp_blanks_as = lambda ch=area: ch._xml_empty_tag("c:dispBlanksAs", [("val", "gap")])
            s.grafico(area, r + 2, c0, ancho * ANCHO - 10, alto, "Evolución de " + self.corto[c], 4, 2)
        n = self.nm
        r, c0 = s.r + (n // 3) * filas, 1 + (n % 3) * ancho
        s.pon(r, c0, ancho, "Clave de colores", self.fmt(bold=True, font_color="#111827", align="center", valign="vcenter"))
        for i, (g, color, t) in enumerate([
                ("━●", "#2563EB", "Valor en cada commit (el test pasa)"), ("●", "#DC2626", "Commit en que el test no pasa"), ("╌╌", "#7FA3F3", "Valor en el último commit"),
                ("╌╌", "#7C3AED", "Mediana de los commits exitosos"), ("╌╌", "#EA580C", "Promedio de los commits exitosos"),
                ("╌╌", "#16A34A", "Objetivo de 100 pts (mín. especial o manual) / límite 100 en duplicadas"), ("╌╌", "#DC2626", "Límite de 0 pts (naranja en duplicadas)"),
                ("╌╌", "#6B7280", "Mínimo y máximo históricos exitosos")]):
            s.pon(r + 1 + i, c0, 1, g, self.fmt(font_color=color, bold=True, align="center", valign="vcenter"))
            s.pon(r + 1 + i, c0 + 1, ancho - 1, t, self.fmt(font_size=8, font_color="#374151", valign="vcenter", shrink=True))
        for i, (color, t) in enumerate([
                (COLOR_ZONA["actual_obj"], "Rojo: del objetivo al valor actual"), (COLOR_ZONA["sobre_lim"], "Rojo intenso: por encima del límite de 0 pts"),
                (COLOR_ZONA["actual_lim"], "Verde: margen que queda hasta el límite de 0 pts / duplicadas de 100 pts"),
                (COLOR_ZONA_ABS["actual_lim"], "Naranja: duplicadas entre el límite de 100 pts y el de 0"),
                (COLOR_ZONA["obj_actual"], "Verde azulado: mejora, del valor actual al objetivo"), (COLOR_ZONA["min_obj"], "Azul: del mínimo histórico al objetivo; debajo, en blanco"),
                (GRIS_ZONA, "Gris: mejora sobre el mínimo histórico, o test omitido")], 9):
            s.pon(r + i, c0, 1, None, self.fmt(bg_color=color, border=1, border_color=BORDE))
            # El mismo color, también como regla: LibreOffice, al guardar en .xlsx, reduce los fondos de celda a 56 colores y cambia el tono
            s.regla(r + i, c0, r + i, c0, "ROW()>0", bg_color=color)
            s.pon(r + i, c0 + 1, ancho - 1, t, self.fmt(font_size=8, font_color="#374151", valign="vcenter", shrink=True))
        fin_graficos = s.r + (n // 3 + 1) * filas

        # Histórico, a la derecha y a la misma altura
        c0 = s.n + 2
        for i, f in ((F_HISTORIA, v.historia("selector")), (F_TEST, v.test("test"))):
            s.pon(i, c0, COLUMNAS, "=" + f, self.fmt(bold=True, font_color="#374151", valign="vcenter"))
        s.pon(r_banda, c0, COLUMNAS, f'="Histórico por commit  ·  "&{v.test("test")}', s.f_banda)
        # Las columnas que sobran ensanchan primero las métricas con decimales
        sobran, dobles = COLUMNAS - 6 - self.nm, set()
        for c in sorted(self.por_seccion, key=lambda c: (c.startswith("consultas"), self.por_seccion.index(c)))[:max(0, sobran)]:
            dobles.add(c)
        columnas = [("Commit", 2, None), ("Fecha", 2, None), ("Repeticiones que pasan", 2, None)] + [(self.con_unidad(c, self.corto[c].replace("Duplicadas", "Duplic.")), 2 if c in dobles else 1, c) for c in self.por_seccion]
        c = c0
        for t, w, _ in columnas:
            s.pon(r_banda + 1, c, w, t, s.t8(bold=True, bg_color="#E5E7EB", text_wrap=True, align="center", font_size=7))
            c += w
        no_aplica = {}
        for j, c in enumerate(self.por_seccion):
            v.ws.write(1, v.col + j, "ign." + c, self.f_cab)
            self.formula(v.ws, 2, v.col + j, v.calc(self.col_calculo("ign", c)))
            no_aplica[c] = f"{v.nombre}!${letra(v.col + j)}$3"
        a, normal = inicio, s.f8(align="center", shrink=True)
        for k in range(self.nc):
            n, c = f"{v.nombre}!$D${R0 + k + 1}", c0
            fuera = f'{n}>{v.ref["n_puntos"]}'
            for t, w, m in columnas:
                f = f'IF({no_aplica[m]}=1,"—",{tres_cifras(v.serie(letra(5 + self.cols.index(m)), n))})' if m else \
                    f'LEFT({v.serie("D", n)},7)' if t == "Commit" else v.commit(v.serie("C", n), True) if t == "Fecha" else v.serie(letra(6 + self.nm), n)
                s.pon(a + k, c, w, f'=IF({fuera},"",{f})', normal)
                c += w
            self.formula(s.ws, a + k, s.aux, f'IF({fuera},"",{v.serie("E", n)})')
        z, m, fin = a + self.nc - 1, f"${letra(s.aux)}{a + 1}", c0 + sum(w for _, w, _ in columnas) - 1
        s.regla(a, c0, z, fin, f"AND(ISNUMBER({m}),{m}=0)", font_color="#B91C1C", bg_color="#FEF2F2")
        s.regla(a, c0, z, fin, f'{m}<>""', bottom=1, bottom_color="#E5E7EB")
        s.r = max(fin_graficos, z + 1)
        s.cerrar(parte=c0, alto=222 + (s.r - inicio) * alto_fila)

    def _resumen_por_test(self):
        """
        Mapa de calor de la historia, con dos filas por test: en cada métrica, su salud y debajo, entre paréntesis, el valor que la
        consigue. Al final, los avisos y debajo sus escalones persistentes, con el tono de azul de los valores afectados.
        """
        # Columnas plegadas, con un dato en cada fila del test: (arriba, debajo, ancho)
        detalle = [("Sin sum/res (pts)", "Ajuste QA (%)", 60), ("Objetivo de 100 pts ({u})", "Tipo obj.", 78), ("Límite 0 pts ({u})", "Mín. hist. ({u})", 78), ("Mediana OK ({u})", "Prom. OK ({u})", 78), ("Máx. hist. ({u})", "Escalón (tests que suben)", 150)]
        del_test = [("Salud sin sum/res (pts)", "Repeticiones que pasan", 100), ("Primer commit que pasa", "Última ejecución", 160), ("Pasa en", "", 90)]
        w_nota, c_det = 230, 8
        c_met, paso = c_det + len(del_test), 1 + len(detalle)
        c_notas = c_met + paso * self.nm
        columna = {c: c_met + j * paso for j, c in enumerate(self.por_seccion)}
        # La cabecera ocupa parejas de columnas y empieza siempre en una a la vista: si se despliega un detalle, solo se ensancha
        visibles = [*columna.values(), *range(c_notas, c_notas + CHIPS + 3)][::2]
        s = Seccion(self, "Resumen por test", "_V_tests", "Bajo la salud de cada métrica (en puntos), entre paréntesis, el valor que la consigue, en la unidad de su título. El + sobre una métrica abre su objetivo, límites e historia.",
                    columnas=c_notas + CHIPS - 1, cabecera=[(x, y - 1) for x, y in zip(visibles, visibles[1:])])
        v, ws = s.vista, s.ws
        ws.outline_settings(True, True, False, False)
        ws.set_column_pixels(1, 4, ANCHO)  # como en las demás secciones, para que la casilla quede en el mismo sitio
        ws.set_column_pixels(5, 6, 2 * ANCHO)
        ws.set_column_pixels(7, 7, ANCHO, None, {"collapsed": True})
        for i, (_, _, w) in enumerate(del_test):
            ws.set_column_pixels(c_det + i, c_det + i, w, None, {"level": 1, "hidden": True})
        for c0 in columna.values():
            ws.set_column_pixels(c0, c0, 64, None, {"collapsed": True})
            for i, (_, _, w) in enumerate(detalle):
                ws.set_column_pixels(c0 + 1 + i, c0 + 1 + i, w, None, {"level": 1, "hidden": True})
        ws.set_column_pixels(c_notas, c_notas + CHIPS - 1, w_nota)

        # Ningún texto que cambie cruza la línea de columnas fijas ni empieza en una columna plegada: Calc no lo repinta
        hx, n = v.historia, v.historia("sin_asentar")
        s.banda("Salud por test (0-100 pts)", 7)
        s.pon(s.r - 1, c_met, c_notas - c_met, f'={hx("historia")}&"  ·  "&{hx("evaluables")}&" de "&{hx("tests")}&" tests evaluados  ·  último commit: "&{hx("ultimo_commit")}', s.f_banda)
        s.alto(20)
        gris = self.fmt(font_size=9, font_color="#4B5563", valign="vcenter")
        s.pon(s.r, 1, 7, f'="No pasan: "&{hx("no_pasan")}&"  ·  Omitidos: "&{hx("omitidos")}&"  ·  Excluidos por etiqueta: "&{hx("excluidos")}', gris)
        s.pon(s.r, c_met, s.n - c_met + 1, f'="Sin ejecuciones: "&{hx("sin_ejecutar")}&"  ·  Pasaban y ya no pasan: "&{hx("pasaban_y_no_pasan")}&"  ·  Objetivo sin asentar: "&{n}'
              f'&"  ·  Con salto de consultas: "&{hx("salto_consultas")}', gris)
        s.r += 1

        (x, x2), (y, y2) = s.cabecera[4], (s.cabecera[5][0],) * 2
        sin_asentar = f'IF({n}=0,"",{{}})'
        s.pon(F_HISTORIA, x, x2 - x + 1, "=" + sin_asentar.format('"sin los sin asentar (pts) "'), self.fmt(font_size=9, font_color="#6B7280", valign="vcenter", align="right"))
        s.pon(F_HISTORIA, y, 1, "=" + sin_asentar.format(vacio(hx("salud_sin_los_sin_asentar"))), self.fmt(font_size=11, valign="vcenter", align="center"))
        s.salud(F_HISTORIA, y, F_HISTORIA, y2)

        # Encabezado: sección, métrica con su unidad y columnas de cada una
        cab = lambda **k: s.t8(**{"bold": True, "bg_color": "#E5E7EB", "text_wrap": True, "align": "center", **k})
        grupo = cab(bg_color="#374151", font_color="#FFFFFF")
        for i, h in enumerate((18, 18, 46)):
            ws.set_row_pixels(s.r + i, h)
        for c, w, t, al in [(1, 6, "Test", "left"), (7, 1, "Salud (pts)", "center"),
                            (c_notas, CHIPS, "Avisos, etiquetas y ajustes\nEscalones persistentes debajo, uno por color:  commit · fecha · cuántos tests · cuánto sube cada métrica, de izquierda a derecha\n«cons.» = consultas", "left")]:
            ws.merge_range(s.r, c, s.r + 2, c + w - 1, t, cab(align=al))
        ws.merge_range(s.r, c_det, s.r + 1, c_met - 1, "Detalle del test", grupo)
        dos = lambda x, y: x + ("\n" + y if y else "")
        for i, (x, y, _) in enumerate(del_test):
            s.pon(s.r + 2, c_det + i, 1, dos(x, y), cab(font_size=7))
        c = c_met
        for t, cs in self.secciones:
            if cs:
                s.pon(s.r, c, len(cs) * paso, t, grupo)
                c += len(cs) * paso
        for c, c0 in columna.items():
            u = self.unidad[c]
            s.pon(s.r + 1, c0, paso, self.corto[c].replace("Duplicadas", "Duplic."), cab(shrink=True, text_wrap=False))
            for i, t in enumerate([f"Salud (pts)\n(valor en {u})" if u else "Salud (pts)\n(valor)", *(dos(x, y) for x, y, _ in detalle)]):
                s.pon(s.r + 2, c0 + i, 1, t.replace("{u}", u) if u else t.replace(" ({u})", ""), cab(font_size=7))
        s.r += 3
        s.fijar(8)

        esc, textos = v.escalones(), v.textos_de_tests()
        a, z = s.r, s.r + 2 * self.nt - 1
        # Auxiliares del formato condicional: 1 arriba y 2 debajo, marca de la fila, tono de cada escalón y métrica, y salud de cada métrica
        x_tipo, x_marca, x_chip, x_tono = s.aux, s.aux + 1, s.aux + 2, s.aux + 2 + CHIPS
        x_salud = x_tono + self.nm
        blanco = dict(border=1, border_color="#FFFFFF")
        # Marco blanco alrededor de cada pareja salud-valor, sin raya entre las dos
        lado = dict(left=1, left_color="#FFFFFF", right=1, right_color="#FFFFFF")
        f_salud = s.f8(align="center", valign="bottom", bold=True, shrink=True, top=1, top_color="#FFFFFF", **lado)
        f_valor = s.f8(align="center", valign="top", font_size=7, shrink=True, bottom=1, bottom_color="#FFFFFF", **lado)
        f_det = s.f8(align="center", shrink=True, font_size=7, font_color="#4B5563")
        f_nota, f_chip = s.f8(font_size=7, font_color="#4B5563", shrink=True), s.f8(align="center", font_size=7, shrink=True)
        for k in range(self.nt):
            r, f = a + 2 * k, v.fila_test(k)
            t, ca = (lambda c: v.test(c, f)), (lambda c: v.calc(c, f))
            ws.set_row_pixels(r, 17)
            ws.set_row_pixels(r + 1, 16)
            si = lambda x: f'=IF({f}=0,"",{x})'

            def par(c, arriba, debajo, f1=f_det, f2=f_det):
                s.pon(r, c, 1, si(arriba), f1)
                s.pon(r + 1, c, 1, si(debajo) if debajo else None, f2)
            for c, w, x, formato in ((1, 6, f'IF(LEFT({t("test")},5)="test_",MID({t("test")},6,250),{t("test")})', s.f8(text_wrap=True)), (7, 1, ca("etiqueta"), s.f8(align="center", bold=True, **blanco))):
                ws.merge_range(r, c, r + 1, c + w - 1, "", formato)
                s.pon_en(r, c, si(x), formato)
            x = f"{v.nombre}!${letra(textos)}${R0 + k + 1}"
            s.pon(r, c_notas, CHIPS, f'=IF({x}="","",LEFT({x},LEN({x})-3))', f_nota)
            for i in range(2):
                self.formula(ws, r + i, x_tipo, f"IF({f}=0,0,{i + 1})")
                self.formula(ws, r + i, x_marca, f'IF({f}=0,"","-"&{ca("resalta")})')
            for i in range(CHIPS):
                self.formula(ws, r + 1, x_chip + i, esc["chip"](i, k))
                s.pon(r + 1, c_notas + i, 1, "=" + esc["texto"](i, k), f_chip)
            sin = f'{t("sin_ejecutar")}=1'
            par(c_det, f'IF({ca("evaluable")}=1,{ca("salud_sin_ajustes")},"—")', t("repeticiones_ultimo"))
            par(c_det + 1, t("primer_passed"), t("ultima_ejecucion"))
            par(c_det + 2, f'IF({sin},"—",{t("n_exitosos")}&" de "&{t("n_commits")}&" commits")', "")
            for j, (c, c0) in enumerate(columna.items()):
                ab = c in self.absolutas
                K, D = (lambda k_: v.calc(self.col_calculo(k_, c), f)), (lambda k_: v.test(self.col_test(k_, c), f))
                fuera = f'OR({K("ign")}=1,{sin},{ca("excluye")}=1{"" if ab else "," + ca("omite") + "=1"})'
                salud = f"${letra(x_salud + j)}${r + 1}"
                self.formula(ws, r, x_salud + j, f'IF({f}=0,"",IF({fuera},"—",{K("score")}))')
                self.formula(ws, r + 1, x_salud + j, salud)
                self.formula(ws, r + 1, x_tono + j, "0" if ab else esc["tono"](c, k))
                s.pon(r, c0, 1, "=" + salud, f_salud)
                s.pon(r + 1, c0, 1, f'=IF(ISNUMBER({salud}),"("&{o_guion(D("v"))}&")","")', f_valor)
                man = K("man")
                manual = lambda col: f"INDEX({self.manual(col)},MAX(1,{man}))"
                aj = K("aj")
                valores = [(f'IF({fuera},"-",{K("base")})', f'IF(OR({fuera},{aj}=0),"",IF({aj}>0,"sum_","res_")&ABS({aj}))'),
                           (f'IF({K("target")}="","-",{chr(34) + "≤ " + chr(34) + "&" if ab else ""}{tres_cifras(K("target"))})',
                            '"Absoluta"' if ab else f'IF({K("target")}="","-",IF(IF({man}=0,"",{manual(4)})<>"","Manual",IF({K("minEsp")}<>"","Mín. especial ★",IF({self.par("REF_MODE")}="promedio","Promedio","Mediana"))))'),
                           (o_guion(K("lim0")), f'IF(IF({man}=0,"",{manual(6)})<>"",{tres_cifras(manual(6))},{o_guion(D("hMin"))})'),
                           (o_guion(D("med")), o_guion(D("avg"))), (o_guion(D("hMax")), '""' if ab else esc["detalle"](c, k))]
                for i, pareja in enumerate(valores):
                    par(c0 + 1 + i, *(f'IF({sin},"-",{g})' for g in pareja))

        col = lambda c: f"${letra(c)}{a + 1}"
        tipo = col(x_tipo)
        s.salud(a, 7, z, 7, cond=f"{tipo}>0")
        # El tono del escalón va antes que la salud: en una misma celda manda la primera regla que se cumple
        for i in range(CHIPS):
            s.tonos(a, c_notas + i, z, c_notas + i, col(x_chip + i), self.n_tonos, left=1, left_color="#FFFFFF", right=1, right_color="#FFFFFF")
        for j, (c, c0) in enumerate(columna.items()):
            if c not in self.absolutas:
                s.tonos(a, c0, z, c0, col(x_tono + j), self.n_tonos)
                s.tonos(a, c0 + paso - 1, z, c0 + paso - 1, col(x_tono + j), self.n_tonos)
            s.salud(a, c0, z, c0, col(x_salud + j), cond=f"{tipo}>0")
            self._cf_ajustes(ws, a, c0 + 1, z, c0 + 1)
        # La salud sin ajustes, del test y de cada métrica, está arriba en su columna
        s.salud(a, c_det, z, c_det, cond=f"{tipo}=1", mas=[c0 + 1 for c0 in columna.values()])
        # Lo marcado se colorea de un extremo a otro de la fila
        s.marcas(a, 1, z, 6, col(x_marca))
        for i in range(CHIPS):
            s.marcas(a, c_notas + i, z, c_notas + i, col(x_marca))
        for c1, c2 in [(c_det, c_met - 1), *((c0 + 1, c0 + paso - 1) for c0 in columna.values())]:
            s.marcas(a, c1, z, c2, col(x_marca))
        for c1, c2 in [(1, 6), (c_notas, s.n), (c_det, c_met - 1), *((c0 + 1, c0 + paso - 1) for c0 in columna.values())]:
            s.regla(a, c1, z, c2, f"{tipo}=2", bottom=1, bottom_color="#CBD5E1")
        s.r = z + 1
        s.cerrar()


# ══════════════════════════════════════════════════════════════════════
# 5 · Seccion: cabecera, selector y piezas comunes de las hojas visibles
# ══════════════════════════════════════════════════════════════════════

# Fondo y texto de las filas marcadas, como las de la herramienta (`resalta_fila` de config.json)
MARCAS = {"gris": ("#E5E7EB", "#6B7280"), "amarillo": ("#FEF3C7", "#92400E"), "rojo": ("#FCA5A5", "#7F1D1D")}


def colores_de_salud(libro, ws, r1, c1, r2, c2, ref=None, cond="", mas=()):
    """
    Colores de salud, con ajustes o sin ellos. `ref` es la celda con el puntaje si no es la propia; `cond`, una condición más;
    `mas`, otras columnas con las mismas reglas, a la derecha de la primera y en las mismas filas.
    """
    a, y_ = ref or celda(r1, c1), "," + cond if cond else ""
    otras = {"multi_range": " ".join(f"{celda(r1, x)}:{celda(r2, y)}" for x, y in [(c1, c2), *((c, c) for c in mas)])} if mas else {}
    regla = lambda f, **formato: ws.conditional_format(r1, c1, r2, c2, {"type": "formula", "criteria": "=" + f, "format": libro.cf(**formato), **otras})
    regla(f'AND(ISTEXT({a}),{a}<>""{y_})', bg_color="#E5E7EB", font_color="#6B7280")
    for x, y in TRAMOS_CELDA:
        regla(f"AND(ISNUMBER({a}),{a}>={x},{a}<={y}{y_})", bg_color=color_salud((x + y) / 2), font_color="#111827")


class Seccion:
    """Hoja visible de una sección. `r` es la próxima fila libre y `vista`, su hoja de cálculos."""

    def __init__(self, libro, nombre, vista, ayuda, con_historia=True, con_test=False, columnas=COLUMNAS, derecha=0, cabecera=None):
        """
        `derecha`: columnas de otro bloque a la derecha del principal. `cabecera`: tramos (primera y última columna) que puede usar la
        cabecera a la derecha de las columnas fijas, si hay columnas plegadas; entonces el selector se queda en las fijas.
        """
        self.libro, self.nombre, self.ws, self.cabecera, L = libro, nombre, libro.h[nombre], cabecera, libro
        self.n = max(COLUMNAS, columnas)
        self.fin = self.n + (derecha + 1 if derecha else 0)  # última columna visible
        self.aux = self.fin + 2
        ws, fmt = self.ws, L.fmt
        ws.hide_gridlines(2)
        ws.set_column_pixels(0, 0, 16)
        ws.set_column_pixels(1, self.fin, ANCHO)
        ws.set_column_pixels(self.n + 1, self.n + 1, 30 if derecha else 16)
        ws.set_column_pixels(self.fin + 1, self.fin + 1, 16)
        ws.set_column(self.aux, self.aux + 2 * L.nm + CHIPS + 2, 8, None, {"hidden": True})
        self.f_banda = fmt(bold=True, font_size=12, font_color="#FFFFFF", bg_color="#1F2937", valign="vcenter", indent=1)
        self.vista = v = Vista(L, vista, nombre, con_historia, celda(F_TEST, 4, True, True) if con_test else None)

        ws.set_row_pixels(0, 34)
        self.pon(0, 1, 7 if cabecera else self.n, f"Métricas QA  ·  {nombre}", fmt(bold=True, font_size=16, font_color="#111827", valign="vcenter"))
        self.r = 1
        ajustes = f'"Ajustes sum/res: "&IF({L.par("AJUSTES_SALUD")}="Sí","aplicados","sin aplicar")&"."'
        if cabecera:
            chica = fmt(font_size=9, font_color="#4B5563", valign="vcenter")
            self.alto(18)
            self.pon(1, 1, 7, "=" + ajustes, chica)
            self.pon(1, cabecera[0][0], self.n - cabecera[0][0] + 1, ayuda, chica)
            self.r = 2
        else:
            self.linea(f'="{ayuda} "&{ajustes}', 18)
        rotulo = fmt(bold=True, valign="vcenter", font_color="#374151")
        amarillo = dict(bg_color="#FFFFCC", border=1, border_color=BORDE, valign="vcenter")
        menu = fmt(bold=True, font_color="#1F2937", **amarillo, **(dict(text_wrap=True, font_size=9) if cabecera else dict(shrink=True)))

        etq, grande = fmt(font_size=9, font_color="#6B7280", valign="vcenter", align="right"), dict(valign="vcenter", align="center")

        def puntaje(r, texto, salud, sin, evaluables):
            """Salud, con su color, y a su derecha la salud sin ajustes. Cada una ocupa un tramo para el rótulo y otro para el valor."""
            (a, a2), (b, b2), (d, d2), (e, e2) = [cabecera[0], (cabecera[1][0],) * 2, cabecera[2], (cabecera[3][0],) * 2] if cabecera else [(17, 18), (19, 20), (21, 22), (23, 24)]
            self.pon(r, a, a2 - a + 1, texto, etq)
            self.pon(r, b, b2 - b + 1, f'=IF({salud}="","—",{salud})', fmt(bold=True, font_size=12, border=1, border_color=BORDE, **grande))
            self.salud(r, b, r, b2, celda(r, b, True, True))
            self.pon(r, d, d2 - d + 1, "sin sum/res (pts) ", etq)
            self.pon(r, e, e2 - e + 1, f'=IF({evaluables}=0,"—",{sin})', fmt(font_size=11, border=1, border_color=BORDE, **grande))
            self.salud(r, e, r, e2, celda(r, e, True, True))

        def lista(r, t, valor, origen, otros, cual, error):
            """
            Menú que ocupa toda la celda. Si se muestra algo distinto de lo elegido en él (se cambió desde otra hoja o es un test de otra
            historia), `cual` da su número en `otros` y una regla lo escribe con su formato numérico. Google Sheets no admite formatos
            numéricos en las reglas y solo aplica el color de letra, que es el del fondo: ahí el menú se ve vacío, nunca con un dato falso.
            """
            ws.set_row_pixels(r, 32 if cabecera else 24)
            self.pon(r, 1, 3, t, rotulo)
            self.pon(r, 4, 4 if cabecera else 9, None, menu)
            ws.write_string(r, 4, valor, menu)
            ws.data_validation(r, 4, r, 4, {"validate": "list", "source": "=" + origen, "error_title": error[0], "error_message": error[1]})
            L.formula(ws, r, self.aux, cual)
            for k, texto in enumerate(otros, 1):
                literal = texto[:200].replace('"', "”")
                self.regla(r, 4, r, 4, f"${letra(self.aux)}${r + 1}={k}", font_color=amarillo["bg_color"], num_format=f';;;[Black]"{literal}"')

        columna = lambda bloque: letra(COL_MENUS + bloque * len(SECCIONES) + SECCIONES.index(nombre))
        menu_de = lambda bloque, filas: f"_Coordinar!${columna(bloque)}$2:${columna(bloque)}${filas + 1}"
        # Casilla: su texto es el formato de la celda, blanco sobre blanco; con las hojas coordinadas el fondo es azul y se lee
        ws.set_row_pixels(F_CASILLA, 24)
        self.pon(F_CASILLA, 1, 3, "Coordinar hojas", rotulo)
        casilla = fmt(bold=True, font_color="#FFFFFF", bg_color="#FFFFFF", border=2, border_color="#2563EB", align="center", valign="vcenter", num_format=';;;"✓  La misma historia en todas"')
        self.pon(F_CASILLA, 4, 4 if cabecera else 6, None, casilla)
        ws.write_string(F_CASILLA, 4, f"No {L.puntos(0)} cada hoja, su historia", casilla)
        ws.data_validation(F_CASILLA, 4, F_CASILLA, 4, {"validate": "list", "source": "=" + menu_de(0, 3), "error_title": "Coordinar hojas", "error_message": "Elige Sí o No en la lista."})
        L.formula(ws, F_CASILLA, self.aux, "QA_COORDINA")
        self.regla(F_CASILLA, 4, F_CASILLA, 4, f"${letra(self.aux)}${F_CASILLA + 1}=1", bg_color="#2563EB", font_color="#FFFFFF")
        self.r = F_CASILLA + 1
        if con_historia:
            activa = next((h for h in L.historias if h["id"] == L.datos.get("historiaActiva")), L.historias[0])
            L.selectores[nombre] = celda(F_HISTORIA, 4, True, True)
            comun = f'IF({v.ref["historia_n"]}=_Coordinar!$F${SECCIONES.index(nombre) + 2},0,{v.ref["historia_n"]})'
            lista(F_HISTORIA, f'=IF({letra(self.aux)}{F_HISTORIA + 1}=0,"Historia de usuario","Historia común: "&{v.historia("historia")})', L.opcion_historia(activa, 0 if len(L.selectores) > 1 else L.historias.index(activa)), menu_de(1, L.ns + 1),
                  [L.opcion_historia(h, 0) for h in L.historias], comun, ("Historia de usuario", "Elige una historia de la lista."))
            puntaje(F_HISTORIA, "Salud historia (pts) ", v.historia("salud"), v.historia("salud_sin_ajustes"), v.historia("evaluables"))
            self.r = F_HISTORIA + 1
        if con_test:
            nombres = [t["nombre"] for t in activa["tests"]]
            elegido = celda(F_TEST, 4, True, True)
            lista(F_TEST, "Test", L.datos.get("testActivo") if L.datos.get("testActivo") in nombres else nombres[0], v.menu,
                  [h["tests"][0]["nombre"] if h["tests"] else "" for h in L.historias], f'IF({v.test("test")}={elegido},0,{v.ref["historia_n"]})', ("Test", "Elige un test de la lista."))
            puntaje(F_TEST, "Salud test (pts) ", v.calc("etiqueta"), v.calc("salud_sin_ajustes"), v.calc("evaluable"))
            self.r = F_TEST + 1

        self.fijar()

    # ── Celdas ──

    def f8(self, **k):
        return self.libro.fmt(**{"valign": "vcenter", "font_size": 8, "font_color": "#1F2937", **k})

    def t8(self, **k):
        """Como f8, con borde de tabla."""
        return self.f8(**{"border": 1, "border_color": BORDE, **k})

    def pon_en(self, r, c, f, fmt):
        if isinstance(f, str) and f.startswith("="):
            self.libro.formula(self.ws, r, c, f, fmt)
        elif f is None:
            self.ws.write_blank(r, c, None, fmt)
        else:
            self.libro.dato(self.ws, r, c, f, fmt)

    def pon(self, r, c, w, f, fmt):
        """Celda de `w` columnas con una fórmula (`=...`), un texto o un número."""
        if w > 1:
            self.ws.merge_range(r, c, r, c + w - 1, "", fmt)
        self.pon_en(r, c, f, fmt)

    def alto(self, px):
        self.ws.set_row_pixels(self.r, px)

    def linea(self, f, alto=20, color="#4B5563", **formato):
        self.alto(alto)
        self.pon(self.r, 1, self.n, f, self.libro.fmt(font_size=9, font_color=color, valign="vcenter", **formato))
        self.r += 1

    def banda(self, f, hasta=0):
        """Banda de título. Se combina solo hasta `hasta` y el resto se colorea: Calc no repinta bien al cambiar una celda demasiado ancha."""
        self.alto(26)
        hasta = hasta or self.n
        self.pon(self.r, 1, hasta, f, self.f_banda)
        for c in range(hasta + 1, self.n + 1):
            self.ws.write_blank(self.r, c, None, self.f_banda)
        self.r += 1

    def encabezado(self, columnas, alto, izquierda=()):
        self.alto(alto)
        c = 1
        for t, w in columnas:
            self.pon(self.r, c, w, t, self.t8(bold=True, bg_color="#E5E7EB", text_wrap=True, align="left" if t in izquierda else "center"))
            c += w
        self.r += 1
        self.fijar()

    # ── Formato condicional ──

    def regla(self, r1, c1, r2, c2, criterio, **formato):
        self.ws.conditional_format(r1, c1, r2, c2, {"type": "formula", "criteria": "=" + criterio, "format": self.libro.cf(**formato)})

    def salud(self, r1, c1, r2, c2, ref=None, cond="", mas=()):
        colores_de_salud(self.libro, self.ws, r1, c1, r2, c2, ref, cond, mas)

    def tonos(self, r1, c1, r2, c2, celda_tono, cuantos, cond="", **formato):
        """Tono de azul del escalón persistente cuyo número está en `celda_tono`."""
        for i, (fondo, texto) in enumerate(AZULES[:cuantos]):
            n = f"MOD({celda_tono}-1,{len(AZULES)})={i}"
            self.regla(r1, c1, r2, c2, f"AND({celda_tono}>0,{n}{',' + cond if cond else ''})", bg_color=fondo, font_color=texto, **formato)

    def marcas(self, r1, c1, r2, c2, celda_marca, rojo_suave=False):
        for t, (fondo, texto) in MARCAS.items():
            formato = dict(bg_color="#FEE2E2") if t == "rojo" and rojo_suave else dict(bg_color=fondo, font_color=texto)
            self.regla(r1, c1, r2, c2, f'{celda_marca}="-{t}"', **formato)

    # ── Gráficos ──

    def grafico(self, ch, r, c, w, h, descripcion, x=0, y=0, posicion=2, fondo=True):
        ch.set_legend({"none": True})
        ch.set_title({"none": True})
        ch.set_chartarea({"border": {"none": True}, "fill": {"color": "#FFFFFF"} if fondo else {"none": True}})
        ch.show_hidden_data()
        ch.set_size({"width": w, "height": h})
        self.ws.insert_chart(r, c, ch, {"object_position": posicion, "description": descripcion, "x_offset": x, "y_offset": y})

    def barras(self, col, desde, n, r, c, w, descripcion, alto_fila=18):
        """Barras sin ejes, una por fila de la tabla de debajo; donde no hay barra se lee el texto de la celda."""
        hoja, ch = self.vista.nombre, self.libro.wb.add_chart({"type": "bar", "subtype": "stacked"})
        rango = lambda q: [hoja, R0 + desde, q, R0 + desde + n - 1, q]
        for q, color in enumerate([color_salud((a + b) / 2, True) for a, b in TRAMOS_BARRA] + ["#EEF0F3"]):
            ch.add_series({"name": [hoja, R0 - 1, col + 2 + q], "categories": rango(col), "values": rango(col + 2 + q), "fill": {"color": color}, "border": {"none": True}, "gap": 45, "overlap": 100})
        # El mínimo del eje evita la raya que dejan las barras de ancho 0
        ch.set_x_axis({"min": 0.4, "max": 100, "visible": False, "major_gridlines": {"visible": False}})
        ch.set_y_axis({"reverse": True, "visible": False, "major_gridlines": {"visible": False}})
        ch.set_plotarea({"layout": {"x": 0.03, "y": 0, "width": 0.87, "height": 1}, "fill": {"none": True}, "border": {"none": True}})
        self.grafico(ch, r, c, w, n * alto_fila, descripcion, posicion=1, fondo=False)

    # ── Cierre ──

    def fijar(self, columnas=0):
        """Deja fijo al desplazarse lo escrito hasta ahora y, si se indican, las primeras columnas."""
        self.ws.freeze_panes(self.r, columnas)
        self.fijas = self.r

    def cerrar(self, parte=0, alto=0):
        """Impresión: ajustada al ancho o, si se indica la columna `parte`, una página a cada lado de ella, con todo el `alto` (en px)."""
        ws = self.ws
        ws.set_landscape()
        ws.set_paper(8)
        ws.set_margins(.4, .4, .4, .4)
        if parte:
            ws.set_print_scale(max(10, min(100, int(100 * 10.7 * 96 / alto))))
            ws.set_v_pagebreaks([parte])
        else:
            ws.fit_to_pages(1, 0)
        ws.print_area(0, 0, self.r - 1, self.fin)
        ws.repeat_rows(0, self.fijas - 1)
        ws.set_tab_color("#2563EB")


# ══════════════════════════════════════════════════════════════════════
# 6 · Línea de órdenes
# ══════════════════════════════════════════════════════════════════════

def main():
    if len(sys.argv) != 2:
        sys.exit("Uso: libro_xlsx.py salida.xlsx < datos.json")
    try:
        Libro(json.load(sys.stdin.buffer), sys.argv[1]).escribir()
    except (ValueError, OSError) as e:
        sys.exit(str(e))


if __name__ == "__main__":
    main()

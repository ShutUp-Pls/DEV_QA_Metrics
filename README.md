# Arquitectura y Jerarquía del Proyecto

Este proyecto sigue una **arquitectura estricta por capas unidireccionales**. Ningún módulo puede importar de una capa superior ni crear dependencias circulares.

---

## Puesta en marcha

```bash
git clone <URL del repositorio>
cd <carpeta del repositorio>
python3 server.py            # --port para usar otro puerto (8080 por defecto)
```

Abre `http://127.0.0.1:8080/index.html`, elige la carpeta del proyecto a medir y pulsa «Establecer ruta». Tras actualizar el repositorio, reinicia `server.py`.

**Para ver métricas, editar y descargar informes:** Linux, Python 3.8 o superior (sin paquetes adicionales), `git` y un navegador actual. No necesita internet: las librerías van en `vendor/` y `features/report/vendor/`. El botón de la carpeta abre el selector con `zenity`, `kdialog` o tkinter; si no hay ninguno, escribe la ruta.

**Para medir desde la consola pytest**, además:

- systemd con cgroup v2, `sudo`, Docker Engine, bash 4.4 o superior y al menos 4 núcleos físicos.
- El aislador, instalado una vez por equipo y de nuevo cada vez que cambie `aislar.sh`: `sudo bash features/runner/aislar.sh --instalar`. Con 8 o más núcleos físicos reserva cuatro (tres para los tests y uno para PostgreSQL) y con menos, dos; levanta un PostgreSQL desechable; añade una regla de `sudoers` para que las mediciones no pidan clave.
- En el proyecto medido: un entorno virtual (`.venv` o `venv`) con sus dependencias, `pytest` y `pytest-django`; el `conftest.py` que escribe los `.csv`; y una conexión a la base que lea `DB_HOST`, `POSTGRES_DB`, `POSTGRES_USER` y `POSTGRES_PASSWORD` del entorno.

Los tiempos dependen del procesador: no mezcles en un mismo `.csv` mediciones de equipos distintos.

### La interfaz

El nombre de la esquina superior izquierda es el selector de vistas:

- **Proyecto, historias y tests**: a la izquierda, la ruta, la historia, la salud y la lista de tests; a la derecha, las pestañas «Resumen» (mapa de calor), «Workspace», «Métricas y gráficos», «Visión gráfica global» y «Medido hasta».
  - **Medido hasta** pone los commits de la rama en una línea de tiempo (por fecha o por commit) y, debajo, hasta cuál están medidos el proyecto, la historia y el test elegidos. Cuenta la fecha del commit, no la del día en que se ejecutó. Un test llega a un solo commit; una historia y el proyecto muestran la medición más vieja, la media, la mediana y la más nueva de sus tests, o un único punto si todos llegan al mismo. Los tests sin mediciones en la rama se cuentan aparte. El desglose lista las historias o los tests, primero lo más atrasado; con un clic se eligen, y con un clic en un commit se copia su hash.
- **Consola pytest**: el punto junto al nombre de la vista dice, desde cualquier vista, si hay una corrida en curso o cómo terminó la última.
- **Panel de administración**.
- **Mapa del repositorio**: `mapa-repo.html` con la carpeta del proyecto conectado ya abierta. Con el nombre de la carpeta, junto a «Actualizar», se elige otra. El panel de code smells muestra los del diagrama de la pestaña: todos en «Proyecto» y, en la de una relación, solo los suyos. El archivo también funciona solo, abierto directamente en el navegador.

Los informes PDF y Markdown (por test o por historia) y el libro XLSX están en «Descargar». El tema claro u oscuro es uno para toda la app, mapa incluido.

### Configuración

- **`config.json`** (en git): parámetros y reglas de cálculo, iguales para todos. `UNIDADES` da la unidad de cada métrica y qué mide: con ella rotulan sus valores la pantalla, los informes y el libro de Excel (`unidad`, `mide`, `labelU` y `fmtU` de `features/common.js`).
- **`config.local.json`** (ignorado por git; se crea solo): lo propio de cada equipo, la ruta del proyecto (`RUTAS_DEFECTO`), las preferencias de los informes (`REPORT_PREFS`) y si los datos se releen al terminar una corrida (`ACTUALIZAR_AL_TERMINAR`, sí por defecto; se cambia en el panel de administración).

`server.py` los une al leer (`GET /api/config`) y los reparte al guardar según `CONFIG_LOCAL_KEYS`; solo escribe el que cambia. Si esas claves siguen en un `config.json` antiguo, se respetan y pasan al local la próxima vez que se guarde algo.

---

## 1. Principio de encapsulación de componentes y features

Toda pieza reutilizable vive autocontenida en su propia carpeta (`components/<nombre>/` o `features/<nombre>/`), invocable tanto desde HTML (`<qa-*>`) como desde JavaScript (`create*()`):

- **`<nombre>.js`**: encapsula por completo comportamiento, estado, eventos y API pública (Web Component + fábrica JS).
- **`<nombre>.css`**: concentra tanto la apariencia neutra estructural (`theme="default"` u omitido) como sus propios temas integrados (`theme="light"`, `theme="dark"`), leyendo tokens `:root` del documento con *fallbacks* locales para funcionar tanto integrado como aislado.

La aplicación usa los mismos tokens que `mapa-repo.html` (colores, tipografía y medidas, en `src/styles.css`) para que las dos partes se vean como una. Todas las piezas llevan `theme="light"`, que lee esos tokens: el tema oscuro de la app no cambia el atributo, solo los tokens (`:root[data-tema=oscuro]`), así que en un tema integrado no se escriben colores fijos. La interfaz usa los iconos de `iconSvg`, no emojis.

---

## 2. Jerarquía interna de `components/`

### Nexo común
- **`components/common.js`**: cero imports. Concentra utilidades genéricas compartidas (`$`, `escapeHtml`, `escapeRegExp`, `median`, `mean`, `clamp`, `approxEq`, `fmt`, `rgb`, `scoreColor`, `readableTextColor`, manejo de atributos/temas, `resolveHostElement`, `setupFactory`), los iconos de línea (`iconSvg`), el cargador de estilos local (`createStyleManager`) y servicios globales de interfaz (`showToast`, `copiarAlPortapapeles`, `descargarBlob`).

### Niveles de herencia (directa, sin prefijos en los nombres)
- **Nivel 0** *(solo importan de `../common.js`)*:
  - `components/button/` (`<qa-button>`): `icon` e `icon-end` ponen un icono de `iconSvg`; sin texto, el botón queda cuadrado
  - `components/switch/` (`<qa-switch>`)
  - `components/badge/` (`<qa-badge>`): admite `icon`
  - `components/tabs/` (`<qa-tabs>`): con `fill` ocupa todo el alto disponible y con `hide-header` no muestra sus pestañas (las gobierna otro control, como el selector de vistas)
  - `components/score/` (`<qa-score>`): etiqueta de puntaje agnóstica (valor, rango, color y texto) con degradado continuo
  - `components/timeline/` (`<qa-timeline>`): línea de tiempo con una fila de sucesos y, sobre el mismo eje, filas con su alcance y sus marcas (`single`, o `min`, `mean`, `median` y `max`), a escala de fecha o de orden; emite `timeline-select` y `timeline-event`
- **Nivel 1** *(heredan al menos un componente de Nivel 0)*:
  - `components/selector/` (`<qa-selector>`) → hereda `<qa-button>`, `<qa-score>`; `variant="list"` lo muestra como una lista siempre abierta con su título (`heading`)
  - `components/table/` (`<qa-table>`) → hereda `<qa-button>`, `<qa-badge>`; en la tabla agrupada, una fila con `highlight: true` se pinta completa en amarillo (`--tbl-highlight-bg`) y `actionBadges` agrega, tras el botón de acción, insignias clicables (con `action`, color propio `bg`/`color`) que emiten `row-action`
  - `components/editor/` (`<qa-editor>`) → hereda `<qa-switch>`, `<qa-button>`
  - `components/chart/` (`<qa-chart>`) → hereda `<qa-switch>`, `<qa-button>`, `<qa-badge>`, `<qa-score>`
  - `components/modal/` (`<qa-modal>`) → hereda `<qa-button>`
  - `components/context-menu/` (`<qa-context-menu>`) → hereda `<qa-button>`; cada acción admite un texto a la derecha (`detail`) y la marca de la actual (`current`)
  - `components/checklist/` (`<qa-checklist>`) → hereda `<qa-button>`, `<qa-badge>`, `<qa-score>` (con `activatable`, un clic desde la leyenda hacia la derecha emite `checklist-activate` en vez de marcar; solo el check marca; un elemento con `numbers` lleva uno o varios campos numéricos propios que emiten `checklist-number`; con `fill` ocupa el alto de su contenedor)
- **Nivel 2** *(heredan al menos un componente de Nivel 1)*:
  - `components/sheet/` (`<qa-sheet>`) → hereda `<qa-button>`, `<qa-table>`, `<qa-context-menu>`
- **Nivel $N$**: cualquier componente que herede de un componente de Nivel $k$ adquiere el nivel $\max(k) + 1$.

### Único punto de salida
- **`components/index.js`**: único archivo autorizado para ser importado desde `features/` y `src/`.

---

## 3. Jerarquía interna de `features/`

- **`features/common.js`**: importa solo desde `../components/index.js`. Concentra utilidades, constantes y configuración propias del proyecto QA: rutas y escaneo (`SKIP_DIRS`, `normalizeRelPath`, `cleanInputPath`, `joinFsPath`, verificación local y selector nativo), adaptadores `ServerDirHandle`/`ServerFileHandle`, `IDB`/permisos, lectura/escritura y estado de la configuración, `config.json` + `config.local.json` (`FALLBACK_CFG`, `CFG`, `setCFG`, `loadConfig`, `readConfigJson`, `writeConfigJson`, `updateConfigJson`), constantes/predicados del dominio QA (`DUP`, `ABSOLUTE`, `label`, `piso`, `isSkip`, `isPass`, `isFail`, `metricaOculta`; las definiciones de las etiquetas del sistema van en `FALLBACK_CFG.ETIQUETAS` y `config.json`: `cuando_cero` para que la herramienta la escriba sola, `metricas` para dejarlas sin uso, `excluye_test` para sacar el test de la salud de la historia, `omite_test` para omitirlo (conserva sus métricas absolutas), `marca_skip` para añadir `@pytest.mark.skip` a su código, `resalta_fila` (`"amarillo"` o `"gris"`; `true` equivale a amarillo) para pintar su fila en el mapa de calor de la aplicación y del PDF, `corto`/`badge` para sus textos y `dinamica: "ajuste_salud"` para la etiqueta dinámica `<metrica>:sum_N` / `<metrica>:res_N`, que sube o baja la salud de una métrica un N % del tramo hasta 100 o hasta 0), el color continuo de la salud sin etiquetas por intervalos (`colorSalud`, `colorTest`, `colorMetrica`, `COLOR_SIN_DATOS`) y las etiquetas QA que el analista registra en el `.md` de la historia (`QA_PRIORIDADES`, `QA_ETIQUETA_OMITIDO`, `prioridadQaInfo`, `esEtiquetaOmitida`; `QA_OBS_COLUMN` solo se tolera como columna heredada del `.csv`).
- **`features/project-route/`** (`<qa-project-route>` / `createProjectRoute()`): búsqueda, validación, carga, bloqueo y persistencia de la ruta del proyecto en `config.local.json`, con sus temas integrados en `./project-route.css`. El botón «Actualizar» vive en la barra de la app, junto a «Descargar», para usarse desde cualquier vista; se vincula con `refreshTrigger` y la feature lo habilita, cambia su texto y emite `project-refresh`. Cada historia del selector muestra su salud global (`<qa-score>`), que publica la consola pytest en su estado (`storyHealth`) y llega mediante `runner:storyHealth->projectRoute` a `setStoryHealth()`.
- **`features/runner/`** (`<qa-runner>` / `createRunner()`): orquestación de `pytest_history_oev.sh` en su propia vista (con indicador en la barra de ejecución en curso o terminada). Tres cuadros simples (solo «Todos» y «Ninguno»): historias, commits y tests, en ese orden. El indicador del servidor va en el centro de la fila del título y «Ejecuciones por commit», en la fila del comando de la consola. «Copiar» se lleva ese comando y «Pegar» (o Ctrl+V en la vista, fuera de un campo de texto) hace lo contrario: `./comando.js` reconoce los comandos de `pytest_history_oev.sh` y la vista marca sus historias, tests, commits y ejecuciones. Es todo o nada: si algo no se reconoce, avisa del motivo y no cambia la selección; nunca ejecuta nada, y dice qué opciones del comando no puede reproducir la app. Al terminar una corrida sin errores se releen los datos, salvo que el panel de administración diga lo contrario (`ACTUALIZAR_AL_TERMINAR`). Cada historia guarda su propia selección de tests y commits; en el cuadro de historias, un clic en la fila desde la leyenda hacia la derecha cambia la historia que se ve (sincronizada con `projectRoute` mediante `runner:selectStory->projectRoute`) y el check la incluye en el lote sin cambiar la vista, con una etiqueta «x/y tests · a/b commits» y los puntos de salud global (`<qa-score>`, sin tests omitidos ni excluidos por etiqueta) de cada historia, que también publica en `storyHealth` para el selector de historias de `projectRoute`. Los tests y la salud de las historias no activas los entrega la aplicación con el hook `describeStory` (`estadoHistoriaSinActivar` analiza su CSV con su .md sin activarla, y de paso da hasta dónde está medida para «Medido hasta»); se releen al terminar una corrida de esa historia o con `refreshStories()` al cambiar la referencia. «Ejecutar» envía el lote a la cola de `server.py`, que lanza sus corridas en orden: las historias con todos sus tests y los mismos commits van juntas en una (`--us us01,us02`, `_batchRuns`), porque así pytest arranca una sola vez por commit para todas, y las demás, una por historia; con algo en curso el botón pasa a «Añadir a la cola», y «Detener» pausa la cola hasta «Reanudar cola». La cola se muestra en horizontal (flechas si desborda): una celda por corrida que se rellena según la línea `>> Progreso: hechas/total` del script (que `server.py` expone como `progress` en `/api/runner/status`) y desaparece al terminar. El comando lo arma solo `server.py` (`_build_run`) a partir de la selección y de `config.json` (rama, fuente, VENV y timeout), con todo en argumentos y rutas absolutas: la vista previa y «Copiar» lo piden a `/api/runner/command`, y es el mismo que se ejecuta y se ve en la consola, así que pegado en una terminal hace la misma corrida; la terminal SSE y sus temas están en `./runner.css`. El script mide con el motor (`qa_motor.py`): un solo pytest por commit, un proceso con su propia BD por test y repetición, y un test a la vez en cada CPU reservada. «Ejecuciones por commit» es el máximo: un test que pasa se repite hasta que sus dos mejores tiempos coinciden, y uno que falla se confirma una vez, o ninguna si ya fallaba igual en el commit anterior. `MOTOR=0` delante del comando vuelve al método anterior, con un pytest por repetición y todas las ejecuciones. Los plugins de pytest del script (`qa_motor.py`, `qa_bd.py`, `qa_fork.py`, `qa_deps.py`, `qa_memoria.py`) viven en la misma carpeta; `qa_memoria.py` hace crecer la tabla de cadenas internadas de CPython antes del primer test para que ese costo (1,88 MB) no se le atribuya a ninguno.
- **`features/workspace/`** (`<qa-workspace>` / `createWorkspace()`): espacio de trabajo dividido del test que integra la ficha (`<qa-sheet>`), el editor de documentación Markdown (`<qa-editor>`), el switch flotante Ficha/Editor `.md` (`<qa-switch>`), el botón y modal de Observación QA con «Etiquetas del sistema» (un switch siempre visible por etiqueta, con su descripción debajo: sin escribir, escrita o negada con `!`; se guarda al momento en la sección 8 del caso con el hook `onSystemTagChange`, y `omitido` añade o retira `@pytest.mark.skip` en el test), «Ajustes de salud por métrica» (una fila por ajuste: switch de estado y métrica; debajo, porcentaje, switch `sum`/`res` y botón de quitar; con «Añadir ajuste» para agregar; cada cambio llega a `src/` con el hook `onMetricAdjustChange({ prev, next, estado })`, que reemplaza la etiqueta en su lugar de la sección 8) y «Prioridad e importancia» con su comentario (persistidos por `src/` en los campos `Etiqueta QA` y `Observación QA` del caso de prueba en el `.md`), `openObservationEditor()` para abrir ese modal desde fuera (el mapa de calor de la pestaña «Resumen» lo usa en sus insignias de observación y de etiquetas; su botón `</>` se colorea con la trazabilidad de `verifyTestStepsInPython`: rojo si hay ✕, ámbar si hay ?, el color de acento si todo es ✓, gris si no se puede verificar), el divisor ajustable y el editor de código Python (`<qa-editor>`), junto con la resolución, localización y persistencia de archivos `.py`/`.md`.
- **`features/report/`** (`<qa-report>` / `createReport()`): única fuente de verdad del alcance, formato y descarga de informes: el botón «Descargar» de la barra (`trigger`) ofrece en un menú (`<qa-context-menu>`), en PDF y en Markdown, el informe **por test** (hoja introductoria, resumen de la historia activa y una hoja por test) o **por historia de usuario** (portada y resumen del proyecto y una hoja por historia). Los dos usan el mismo diálogo de selección de tests o historias (`<qa-modal>` + `<qa-checklist>`), opciones (gráficos, código, informes por separado), catálogo de bloques activables (sin alterar su contenido) con una vista de contenido que muestra una vista previa en vivo del PDF o Markdown (máx. 3 tests o historias), acotado del informe, generación PDF (jsPDF + autoTable) y Markdown, nombres de archivo y descarga, con sus temas integrados en `./report.css`. `REPORT_MODES` define qué hojas lleva cada informe y `REPORT_BLOCKS` los bloques de cada hoja. El resumen de una historia es el grupo `general` y lo dibujan `addStorySummarySheet` (PDF) y `mdStorySummary` (Markdown) en ambos informes: un bloque nuevo ahí aparece en los dos. En las opciones avanzadas cada hoja tiene su título editable (con `{test}`, `{historia}` o `{proyecto}`, que `sheetTitle` sustituye) y cada tabla del catálogo con `rows` su número de filas (`cutRows` recorta y lo dice en el título de la tabla) y de columnas (`pdfSplitTable` y `mdSplitTable` reparten las filas en varias tablas iguales, una al lado de la otra; `minW` limita cuántas caben y, en las estrechas, `fitWords` ajusta letra y anchos para no partir palabras). La hoja final (`closing`), desactivada por defecto, repite la metodología en su propia hoja. Las preferencias (bloques, orden, secciones que comparten fila, títulos, filas y columnas) se guardan en `config.local.json`, por separado en `REPORT_PREFS.test` y `REPORT_PREFS.story` (las antiguas, sin separar, se leen como las de «por test»). Recibe los datos del dominio mediante hooks (`getContext`, `getProject` (todas las historias; las no activas con `informeHistoriaSinActivar`), `getTestDoc`, `getTestObservations`, `chartSpecs`, `collectCode`). «Libro XLSX» no pasa por el diálogo: baja un libro de Excel con todas las historias, una hoja por sección («Resumen por historia», «Resumen por test», «Más débiles y duplicadas» y «Evolución e histórico»), una hoja «Metodología» con los parámetros, etiquetas y ajustes editables, en secciones plegables, y una hoja por `.csv`. «Resumen por test» es el mapa de calor, con dos filas por test: la salud de cada métrica con su valor debajo, entre paréntesis; el resto del detalle va en columnas plegadas y, al final, los avisos con sus escalones persistentes debajo (un tono de azul por commit, el mismo que tiñe el valor afectado). «Más débiles y duplicadas» deja fuera de las métricas más débiles los tests que nunca pasan, que van en su propia tabla, y ordena las consultas duplicadas por su salud con los ajustes del QA (`consultas_duplicadas:sum_N` y límites manuales): la que queda en 100 pts no sale. Toda salud lleva su color, también la que se calcula sin los ajustes sum/res. Las zonas de los gráficos usan los colores de `BAND_COLORS` (`components/chart/chart.js`): si cambian allí, hay que cambiarlos también en `libro_xlsx.py`. Google Sheets pinta siempre las áreas al 30 % de opacidad y descarta las series vacías (y entonces corre los colores de las siguientes), así que las zonas van apiladas y con el color compensado (`para_area`; en Excel y LibreOffice se ven más intensas que en la clave) y ninguna línea queda sin puntos. Tampoco respeta el color de los marcadores de una serie sin línea (usa uno del tema, naranja), así que los puntos de los commits, azules si el test pasa y rojos si no, llevan una línea de su mismo color que no se llega a ver: los rojos van en dos series, commits impares y pares, para que nunca haya dos seguidos en la misma. Cada hoja con selector elige su propia historia y, con la casilla «Coordinar hojas» marcada, todas muestran la misma: la última elegida en cualquiera. La casilla está en el mismo sitio en las cuatro secciones y su estado es común; no usa macros ni controles (LibreOffice los pierde al guardar en `.xlsx` y Google Sheets no los abre), sino la hoja oculta `_Coordinar`: el estado común es la suma de lo elegido en todas las hojas, y cada opción de los menús lleva en sus puntos separadores el número que deja esa suma donde debe. Google Sheets marca «No válido» si lo guardado en una celda deja de estar en su lista, así que cada lista incluye siempre lo guardado (al final, si ya no es lo que se muestra). Lo elegido se lee en el propio menú, que ocupa toda la celda; si la historia se cambió desde otra hoja, una regla con formato numérico la escribe en el menú, y en Google Sheets, que no admite esos formatos, el menú queda vacío y la historia común se lee en su rótulo. El libro debe abrir igual en Excel, LibreOffice y Google Sheets, así que se evita lo que Sheets no admite: menús con fórmula (solo rangos fijos), reglas de formato condicional que lean otra hoja, celdas combinadas que crucen los paneles fijos, figuras y hojas con columnas declaradas de más (cuentan para su límite de 10 millones de celdas). `libro-datos.js` reúne las series, etiquetas y ajustes (`qa` y `metodologia` de `getProject`) y los envía a `POST /api/report/xlsx`; `server.py` ejecuta `libro_xlsx.py` en un proceso aparte, que usa XlsxWriter incluida en `vendor/` (sin instalar nada). El libro recalcula la salud con fórmulas que replican `src/domain.js`: si cambia una regla de la salud allí, hay que cambiarla también en `libro_xlsx.py`.
- **`features/admin/`** (`<qa-admin>` / `createAdmin()`): panel de administración con los parámetros y reglas propios de la herramienta que no viven en el `.csv`, el `.md` ni el `.py` (unidad y significado de cada métrica, pisos y tolerancias mínimas de ruido, escala relativa del límite de 0 puntos, persistencia del mínimo especial y de los escalones, umbrales de los avisos de la medición, límites de duplicadas, reglas de "no aplica" y etiquetas QA). Edita en `config.json` los parámetros numéricos, y en `config.local.json` si los datos se releen al terminar una corrida, y notifica con `admin-config-change`; sus temas integrados están en `./admin.css`.
- **`features/repo-map/`** (`<qa-repo-map>` / `createRepoMap()`): vista del mapa del repositorio. Aloja `mapa-repo.html` en un `<iframe>` que se carga la primera vez que se abre la vista y luego conserva su estado. Le pasa por `iframe.anfitrion` las vistas de la app (el botón de su esquina es el mismo selector), la carpeta del proyecto conectado (`projectRoute:syncDir->repoMap`) y las notas de `mapa-repo.notas.json` que haya junto a la app, si son de ese proyecto. La página tiene prohibida la red por su CSP: las lecturas las hace la feature, con el tamaño y la fecha de `/api/fs/list` (para releer solo lo que cambió) y los bytes de `/api/fs/raw`. Sin anfitrión, `mapa-repo.html` se comporta como la página independiente que es.
- **`features/index.js`**: único punto de salida autorizado hacia `src/`.

---

## 4. Grafo estricto de dependencias

[Nexo común de components/]
components/common.js                  → (sin imports) ✓ autónomo

[Nivel 0 — Componentes base]
components/button/button.js           → ../common.js (+ ./button.css)
components/switch/switch.js           → ../common.js (+ ./switch.css)
components/badge/badge.js             → ../common.js (+ ./badge.css)
components/tabs/tabs.js               → ../common.js (+ ./tabs.css)
components/score/score.js             → ../common.js (+ ./score.css)
components/timeline/timeline.js       → ../common.js (+ ./timeline.css)

[Nivel 1 — Componentes compuestos]
components/selector/selector.js       → ../common.js, ../button/button.js, ../score/score.js (+ ./selector.css)
components/table/table.js             → ../common.js, ../button/button.js, ../badge/badge.js (+ ./table.css)
components/editor/editor.js           → ../common.js, ../switch/switch.js, ../button/button.js (+ ./editor.css)
components/chart/chart.js             → ../common.js, ../switch/switch.js, ../button/button.js, ../badge/badge.js,
                                        ../score/score.js (+ ./chart.css)
components/modal/modal.js             → ../common.js, ../button/button.js (+ ./modal.css)
components/context-menu/context-menu.js
                                      → ../common.js, ../button/button.js (+ ./context-menu.css)
components/checklist/checklist.js     → ../common.js, ../button/button.js, ../badge/badge.js,
                                        ../score/score.js (+ ./checklist.css)

[Nivel 2 — Componentes compuestos de Nivel 1]
components/sheet/sheet.js             → ../common.js, ../button/button.js, ../table/table.js,
                                        ../context-menu/context-menu.js (+ ./sheet.css)

[Puerta única de components/]
components/index.js                   → ./common.js, ./button/button.js, ./switch/switch.js, ./badge/badge.js,
                                        ./tabs/tabs.js, ./score/score.js, ./timeline/timeline.js, ./selector/selector.js, ./modal/modal.js, ./context-menu/context-menu.js,
                                        ./checklist/checklist.js, ./table/table.js, ./editor/editor.js,
                                        ./sheet/sheet.js, ./chart/chart.js

[Capa de features — features/]
features/common.js                    → ../components/index.js
features/interactions.js              → (sin imports) ✓ autónomo
features/project-route/project-route.js
                                      → ../common.js, ../interactions.js, ../../components/index.js (+ ./project-route.css)
features/runner/runner.js             → ../common.js, ../interactions.js, ../../components/index.js, ./comando.js (+ ./runner.css, ./config.json)
features/workspace/workspace.js       → ../common.js, ../interactions.js, ../../components/index.js (+ ./workspace.css)
features/report/report.js             → ../common.js, ../interactions.js, ../../components/index.js, ./libro-datos.js (+ ./report.css)
features/report/libro-datos.js        → ../common.js (el libro lo arma ./libro_xlsx.py + ./vendor/, vía server.py)
features/admin/admin.js               → ../common.js, ../../components/index.js (+ ./admin.css)
features/repo-map/repo-map.js         → ../common.js, ../interactions.js, ../../components/index.js (+ ./repo-map.css, /mapa-repo.html)
features/index.js                     → ./common.js, ./interactions.js, ./project-route/project-route.js,
                                        ./runner/runner.js, ./workspace/workspace.js, ./report/report.js, ./admin/admin.js,
                                        ./repo-map/repo-map.js

## 5. Reglas inviolables

* `src/` nunca importa directamente desde subcarpetas de `components/`, `features/` ni desde `runner/`; todo consumo entra exclusivamente por `components/index.js` y `features/index.js`.
* `features/` solo puede consumir `components/` a través de `components/index.js` y **nunca** puede importar desde `src/`.
* Ninguna feature importa directamente de otra feature ni de `features/index.js`: las capacidades compartidas viven en `features/common.js` y las reacciones de estado entre widgets se declaran en `features/interactions.js`.
* Ningún componente dentro de `components/` puede importar desde `features/`, `src/`, `components/index.js` ni desde un componente de su mismo nivel o de un nivel superior.
* `src/shell.js` gobierna la barra de la app (selector de vistas, panel lateral y tema) y solo importa de `components/index.js`; lo usa `src/app.js`.
* `src/medicion.js` prepara la pestaña «Medido hasta» con lo que resume `src/domain.js` (`medicionDe`, `resumirMedicion`); lo inicia `src/app.js`, que le entrega las historias ya analizadas para la consola, y `src/views.js` lo repinta.
* `src/domain.js` es la base de `src/`: concentra `state` y la lógica de dominio (salud, escalones ⤴ y avisos de la medición de cada test, `t.avisos`) sin tocar el DOM, consumiendo únicamente utilidades puras, constantes y configuración a través de `components/index.js` y `features/index.js`.
* Toda utilidad pura o lógica sin dependencias de capas superiores debe ubicarse en el nivel más bajo posible (menor número de importaciones).
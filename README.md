# Arquitectura y Jerarquía del Proyecto

Este proyecto sigue una **arquitectura estricta por capas unidireccionales**. Ningún módulo puede importar de una capa superior ni crear dependencias circulares.

---

## 1. Principio de encapsulación de componentes

Toda pieza reutilizable de interfaz que no dependa de la lógica de dominio vive en su propia carpeta dentro de `components/<nombre>/` con el objetivo de comportarse como un componente tipo React invocable tanto desde HTML (`<qa-*>`) como desde JavaScript (`create*()`):

- **`<nombre>.js`**: encapsula por completo el comportamiento, estado interno, eventos y API pública del componente (Web Component + fábrica JS).
- **`<nombre>.css`**: hoja de estilos **mínima / placeholder** encargada solo de la estructura funcional básica y una apariencia neutra por defecto.
- **Sistema de temas (`default` vs `components/themes.css`)**:
  - Si un componente se instancia sin atributo `theme` o con `theme="default"`, renderiza únicamente con su propio `<nombre>.css` interno.
  - Si se especifica cualquier otro tema (por ejemplo `theme="light"` o `theme="dark"`), el componente carga automáticamente `components/themes.css` dentro de su Shadow DOM a través del nexo común, aplicando los estilos unificados de ese tema.

---

## 2. Jerarquía interna de `components/`

La carpeta `components/` posee una **jerarquía interna por niveles de herencia**, coordinada por un nexo común y expuesta al exterior mediante un único punto de salida:

### Nexo común
- **`components/common.js`**: cero imports. Concentra utilidades compartidas entre componentes (`$`, `escapeHtml`, manejo de atributos/colores CSS, resolución de contenedores host), el gestor de temas (`createStyleManager`) y servicios globales de interfaz (`renderButton`, `showToast`, `copiarAlPortapapeles`, `descargarBlob`).
- **`components/themes.css`**: concentra los estilos globales de la aplicación y las definiciones de temas unificados para todos los componentes.

### Niveles de herencia (directa, sin prefijos en los nombres)
Los niveles se determinan por la profundidad de herencia de cada componente; un componente puede heredar directamente forma y comportamiento de componentes de niveles inferiores para evitar duplicar código o controles *fallback*:

- **Nivel 0** *(no heredan de ningún otro componente; solo pueden importar de `../common.js`)*:
  - `components/button/` (`<qa-button>`)
  - `components/switch/` (`<qa-switch>`)
- **Nivel 1** *(heredan al menos un componente de Nivel 0)*:
  - `components/table/` (`<qa-table>`) → hereda `<qa-button>`
  - `components/editor/` (`<qa-editor>`) → hereda `<qa-switch>`, `<qa-button>`
  - `components/chart/` (`<qa-chart>`) → hereda `<qa-switch>`, `<qa-button>`
- **Nivel $N$** *(regla general)*: cualquier componente que herede de un componente de Nivel $k$ adquiere automáticamente el nivel $\max(k) + 1$, incluso si no hereda nada de niveles inferiores a $k$.

### Único punto de salida
- **`components/index.js`**: único archivo autorizado para ser importado desde fuera de `components/` (por `src/`). Re-exporta las fábricas y servicios de `components/` y conecta el módulo autónomo `runner/console.js` con los servicios de `common.js`.

---

## 3. Grafo estricto de dependencias

```text
[Nexo común de components/]
components/common.js             → (sin imports) ✓ autónomo
components/themes.css            → estilos globales + temas unificados

[Nivel 0 — Componentes base]
components/button/button.js      → ../common.js (+ ./button.css)
components/switch/switch.js      → ../common.js (+ ./switch.css)

[Nivel 1 — Componentes compuestos]
components/table/table.js        → ../common.js, ../button/button.js (+ ./table.css)
components/editor/editor.js      → ../common.js, ../switch/switch.js, ../button/button.js (+ ./editor.css)
components/chart/chart.js        → ../common.js, ../switch/switch.js, ../button/button.js (+ ./chart.css)

[Módulo externo autónomo]
runner/console.js                → (sin imports) ✓ autónomo

[Puerta única hacia src/]
components/index.js              → ./common.js, ./button/button.js, ./switch/switch.js,
                                   ./table/table.js, ./editor/editor.js, ./chart/chart.js,
                                   ../runner/console.js

[Capa de aplicación — src/]
src/core.js                      → (sin imports)
src/domain.js                    → ./core.js
src/editor.js                    → ./core.js, ./domain.js, ../components/index.js
src/views.js                     → ./core.js, ./domain.js, ./editor.js, ../components/index.js
src/export.js                    → ./core.js, ./domain.js, ./views.js, ../components/index.js
src/app.js                       → ./core.js, ./domain.js, ./views.js, ./editor.js, ./export.js, ../components/index.js
```

## 4. Reglas inviolables

* src/ nunca importa directamente desde subcarpetas de components/ ni desde runner/; todo consumo entra exclusivamente por components/index.js.
* Ningún componente dentro de components/ puede importar desde src/, desde components/index.js ni desde un componente de su mismo nivel o de un nivel superior.
* src/core.js y src/domain.js no tocan el DOM ni dependen de components/.
* Toda utilidad pura o lógica sin dependencias de capas superiores debe ubicarse en el nivel más bajo posible (menor número de importaciones).
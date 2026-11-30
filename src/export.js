// src/export.js — exportación del informe: PDF (jsPDF + autoTable) y Markdown.
//
// CAPA: aplicación (src/).
// Es la única salida de datos de la aplicación: no toca el DOM salvo para leer la
// opción "incluir gráficos" y para descargar el archivo generado.
//
// Los gráficos del PDF son los mismos que los de la pantalla: se reutilizan
// los datos que prepara src/views.js y el componente los dibuja (js/app.js).
//
//   src/export.js ──► src/{core,domain,views}.js, js/app.js

import { CFG, state, label, fmt, DUP, SMALL_MARGIN } from './core.js';
import { mdInfoDe, descDe, buildSummaryData, metricaOculta } from './domain.js';
import { metricChartSpec, globalChartSpec } from './views.js';
import { descargarBlob, createLineChart, createBarChart, chartToPng } from '../components/index.js';

/** Diagnóstico de una métrica tal como se escribió en el .md (el estado "No aplica" ya va en su columna). */
const diagTxt = m => (m.ignored ? m.ignoredReason : m.diag) || '-';

const refLbl = m => (m === 'promedio' ? 'Promedio' : 'Mediana');
const targetKindLbl = m =>
  m.abs ? 'Absoluta'
  : m.targetKind === 'manual' ? 'Manual'
  : m.targetKind === 'min_especial' ? 'Mín. especial'
  : m.targetKind === 'promedio' ? 'Promedio'
  : m.targetKind === 'mediana' ? 'Mediana'
  : '-';

/** Aplica el color de estado a la celda de una tabla del PDF. */
const colorCell = d => { const c = CFG.COLOR[d.cell.raw?.estado]; if (c) d.cell.styles.fillColor = c; };

export function pdfSafe(s) {
  if (s == null) return '';
  return String(s).normalize('NFC').replace(/\*\*|__|`/g, '')
    .replace(/[^\x00-\x7F\xA0-\xFF]|\t|\r/g, ch => CFG.PDF_MAP[ch] ?? '')
    .replace(/ {2,}/g, ' ').trim();
}

function pdfSafeCode(s) {
  if (s == null) return '';
  return String(s)
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '    ')
    .replace(/[^\x00-\x7F\xA0-\xFF]/g, ch => CFG.PDF_MAP[ch] ?? '');
}

function mdCodeBlock(code, lang = 'python') {
  const clean = String(code ?? '').replace(/\r\n?/g, '\n');
  const runs = clean.match(/`+/g) || [];
  const maxLen = runs.reduce((m, r) => Math.max(m, r.length), 2);
  const fence = '`'.repeat(Math.max(3, maxLen + 1));
  return `${fence}${lang}\n${clean}\n${fence}`;
}

function scopeLabel(R) {
  const sc = R.scope;
  if (!sc || sc.mode === 'all') return '';
  if (sc.mode === 'single') return `1/${sc.totalTests} · ${sc.testName}`;
  return `${sc.selectedCount}/${sc.totalTests} seleccionados`;
}

function exportFileName(R, ext) {
  const base = state.pairs.activeKey || 'metricas';
  const sh = R.last?.hash ? R.last.hash.slice(0, 7) : 'sin_commits';
  const sc = R.scope;
  if (!sc || sc.mode === 'all') return `informe_${base}_${sh}.${ext}`;
  if (sc.mode === 'single') {
    const slug = String(sc.testName || 'test')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 60);
    return `informe_${base}_${slug || 'test'}_${sh}.${ext}`;
  }
  return `informe_${base}_${sc.selectedCount}tests_${sh}.${ext}`;
}

const histStateMeta = s =>
  s === 'fail' ? { text: 'Fallo', estado: 'Test fallando' }
  : s === 'skip' ? { text: 'Omitido', estado: 'Test omitido' }
  : { text: 'OK', estado: 'Saludable' };

/** Datos tabulares de evolución por commit para un test (excluye métricas no aplicables). */
function buildTestHistoryData(R, t) {
  const cols = R.cols.filter(c => !t.metrics[c].ignored);
  const rows = t.xs.map((ci, k) => {
    const cObj = R.commits[ci] || { hash: '', fecha: '' };
    const st = t.states[k];
    const stMeta = histStateMeta(st);
    const hashShort = String(cObj.hash || '').slice(0, 7) + (t.fixK === k ? ' (fix)' : '');
    const fechaShort = String(cObj.fecha || '').slice(0, 10);
    const vals = cols.map(c => {
      const m = t.metrics[c];
      if (st === 'skip' && !m.abs) return null;
      return m.vals[k];
    });
    return { hashShort, fechaShort, st, stMeta, vals };
  });
  return { cols, rows };
}

/** Datos tabulares de evolución global por commit (equivalente tabular del gráfico global). */
function buildGlobalHistoryRows(R) {
  return R.commits.map((c, i) => {
    const p = R.perCommit[i] || { n: 0, f: 0, s: 0 };
    const ok = Math.max(0, p.n - p.f - p.s);
    return {
      hashShort: String(c.hash || '').slice(0, 7),
      fechaShort: String(c.fecha || '').slice(0, 10),
      n: p.n,
      ok,
      f: p.f,
      s: p.s
    };
  });
}

export async function buildPDF(R, opts = {}) {
  const { jsPDF } = window.jspdf;
  const { includeCharts = false, includeCode = false, codeByTest = null } = opts;
  const A4_W = 297, A4_H = 210, sh = c => c.hash.slice(0, 7), withCharts = Boolean(includeCharts);
  const S = buildSummaryData(R);
  const scLbl = scopeLabel(R);
  const testsTxt = scLbl ? `${R.tests.length} (${scLbl})` : `${R.tests.length}`;
  let doc = null;

  function addFitted(renderFn, isCover = false) {
    const scratch = new jsPDF({ orientation: 'portrait', unit: 'mm', format: [A4_W, 5000] });
    const pageH = Math.max(isCover ? 60 : A4_H, Math.ceil(renderFn(scratch, 14, true)) + 20);
    const orient = A4_W > pageH ? 'landscape' : 'portrait';
    doc ? doc.addPage([A4_W, pageH], orient) : (doc = new jsPDF({ orientation: orient, unit: 'mm', format: [A4_W, pageH] }));
    renderFn(doc, 14, false);
  }

  if (state.md.usStory) addFitted((td, y) => {
    td.setFontSize(22); td.setTextColor(37, 99, 235); td.text(pdfSafe(state.md.usTitle) || 'Historia de Usuario', 8, y + 10);
    td.setFontSize(12); td.setTextColor(0); td.text('Descripción funcional vinculada a los tests analizados:', 8, y + 22);
    td.autoTable({ startY: y + 28, margin: SMALL_MARGIN, theme: 'plain', styles: { fontSize: 12, cellPadding: 2, textColor: [50, 50, 50], fontStyle: 'italic' }, body: [[pdfSafe(state.md.usStory)]] });
    return td.lastAutoTable.finalY + 10;
  }, true);

  // === Sección resumen ===
  addFitted((td, startY, measure) => {
    const W = td.internal.pageSize.getWidth();
    let y = startY;
    td.setFontSize(20); td.setTextColor(37, 99, 235); td.text('Informe de salud de métricas de ejecución', 8, y); y += 8;
    td.setFontSize(10); td.setTextColor(60);
    const metaLines = td.splitTextToSize(
      pdfSafe(`Commit: ${R.last?.hash || '-'} | Fecha: ${R.last?.fecha || '-'} | Commits: ${R.commits.length} | Tests: ${testsTxt} | Ref.: ${refLbl(R.refMode)}`),
      W - 16
    );
    td.text(metaLines, 8, y); y += metaLines.length * 4.5 + 3.5;
    td.autoTable({ startY: y, margin: SMALL_MARGIN, head: [['Estado', 'Tests']], body: Object.entries(S.cnt).map(([k, n]) => [{ content: k, estado: k }, n]), theme: 'grid', tableWidth: 70, styles: { fontSize: 9 }, headStyles: { fillColor: [55, 65, 81] }, didParseCell: colorCell });
    const yS = td.lastAutoTable.finalY;
    td.autoTable({ startY: y, margin: { ...SMALL_MARGIN, left: 86 }, tableWidth: 62, theme: 'grid', head: [['Salud global (sin omitidos)']], body: [[{ content: `${R.global}/100\n${R.estadoGlobal}`, estado: R.estadoGlobal }]], styles: { halign: 'center', valign: 'middle' }, headStyles: { fillColor: [55, 65, 81], fontSize: 9 }, bodyStyles: { fontSize: 15, fontStyle: 'bold', minCellHeight: Math.max(16, yS - y - 8) }, didParseCell: colorCell });
    y = Math.max(yS, td.lastAutoTable.finalY) + 6;

    td.setFontSize(12); td.setTextColor(0); td.text('Top 10 métricas más débiles (último commit)', 8, y); y += 4;
    td.autoTable({
      startY: y, margin: SMALL_MARGIN, styles: { fontSize: 8 }, headStyles: { fillColor: [55, 65, 81] }, theme: 'grid',
      head: [['Test', 'Métrica', 'Último', 'Obj. (100)', 'Tipo obj.', 'Máx. hist.', 'Score', 'Estado', 'Diagnóstico']],
      body: S.peores.length
        ? S.peores.slice(0, 10).map(p => [
            p.t.name,
            label(p.c),
            fmt(p.m.v),
            fmt(p.m.target),
            targetKindLbl(p.m),
            fmt(p.m.hMax),
            p.m.score,
            { content: p.m.estado, estado: p.m.estado },
            pdfSafe(diagTxt(p.m))
          ])
        : [['', 'Sin métricas evaluadas (tests omitidos)', '', '', '', '', '', '', '']],
      didParseCell: d => { if (d.section === 'body' && d.column.index === 7) colorCell(d); }
    });
    y = td.lastAutoTable.finalY + 10;

    td.text('Consultas duplicadas (top 10)', 8, y); y += 4;
    td.autoTable({ startY: y, margin: SMALL_MARGIN, styles: { fontSize: 8 }, headStyles: { fillColor: [55, 65, 81] }, theme: 'grid', head: [['#', 'Test', 'Estado', 'Duplicadas', 'Máx. hist.', 'Diagnóstico']], body: S.dups.length ? S.dups.slice(0, 10).map((t, i) => [String(i + 1), t.name, { content: t.estado, estado: t.estado }, { content: fmt(t.metrics[DUP].v), estado: t.metrics[DUP].estado }, fmt(t.metrics[DUP].hMax), pdfSafe(diagTxt(t.metrics[DUP]) === '-' ? '' : diagTxt(t.metrics[DUP]))]) : [['', 'Sin consultas duplicadas', '', '', '', '']], didParseCell: d => { if (d.section === 'body' && d.column.index >= 2 && d.column.index <= 3) colorCell(d); } });
    y = td.lastAutoTable.finalY + 10;

    if (R.failing > 0 || R.skipping > 0) {
      td.setFontSize(12); td.setTextColor(0); td.text('Descripciones de implementación (fallos y omitidos)', 8, y); y += 4;
      if (S.descs.length) {
        td.autoTable({ startY: y, margin: SMALL_MARGIN, styles: { fontSize: 8, cellPadding: 2, valign: 'middle' }, headStyles: { fillColor: [55, 65, 81] }, theme: 'grid', columnStyles: { 0: { cellWidth: 52, fontSize: 7.2 }, 1: { cellWidth: 34 }, 2: { cellWidth: 14, halign: 'center' } }, head: [['Test', 'Estado', 'Salud', 'Descripción']], body: S.descs.map(t => [t.name.replace(/^test_/, ''), { content: t.estado, estado: t.estado }, t.skipping ? '-' : String(t.score), pdfSafe(descDe(t)) || '-']), didParseCell: d => { if (d.section === 'body' && d.column.index === 1) colorCell(d); } });
        y = td.lastAutoTable.finalY + 8;
      } else {
        td.setFontSize(9); td.setTextColor(110); td.text('Sin descripciones para tests fallando u omitidos.', 8, y); y += 8;
      }
    }

    if (R.tests.length > 1 && R.commits.length) {
      const gHist = buildGlobalHistoryRows(R);
      td.setFontSize(12); td.setTextColor(0); td.text('Evolución de ejecuciones por commit', 8, y); y += 4;
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 7.5, halign: 'center', cellPadding: 1.5 },
        headStyles: { fillColor: [55, 65, 81] },
        columnStyles: { 0: { halign: 'left', font: 'courier' } },
        head: [['Commit', 'Fecha', 'Ejecutados', 'Exitosos', 'Fallando', 'Omitidos']],
        body: gHist.map(r => [r.hashShort, r.fechaShort, r.n, r.ok, r.f, r.s]),
        didParseCell: d => {
          if (d.section === 'body' && d.row.index === gHist.length - 1) d.cell.styles.fontStyle = 'bold';
        }
      });
      y = td.lastAutoTable.finalY + 8;
    }

    if (withCharts && window.Chart) {
      td.setFontSize(12); td.setTextColor(0); td.text('Visión gráfica global', 8, y + 2); y += 7;
      const gw = (W - 22) / 2, gh = gw * 340 / 700;
      if (!measure) ['salud', 'fallos'].forEach((k, j) => {
        const cv = document.createElement('canvas');
        const spec = { ...globalChartSpec(k, R), size: { w: 700, h: 340 } };
        const ch = spec.type === 'bar' ? createBarChart(cv, spec) : createLineChart(cv, spec);
        if (ch) td.addImage(chartToPng(cv, ch), 'PNG', 8 + j * (gw + 6), y, gw, gh);
      });
      y += gh + 3;
    }
    return y;
  });

  // === Mapa de calor ===
  if (R.tests.length > 1) {
    addFitted((td, y) => {
      td.setFontSize(14); td.setTextColor(0); td.text('Mapa de calor: salud por test y métrica', 8, y);
      td.autoTable({
        startY: y + 6, margin: SMALL_MARGIN, theme: 'grid', styles: { fontSize: 7, halign: 'center', cellPadding: 1.6 }, headStyles: { fillColor: [55, 65, 81] }, columnStyles: { 0: { halign: 'left', cellWidth: 48 } },
        head: [['Test', 'Salud', ...R.cols.map(label)]],
        body: R.tests.map(t => [
          { content: t.name.replace(/^test_/, '') },
          { content: (t.skipping || t.unexecuted) ? '-' : t.score, estado: t.estado },
          ...R.cols.map(c => {
            const m = t.metrics[c];
            const hide = metricaOculta(t, m);
            return { content: hide ? '-' : (m.abs ? fmt(m.v) : m.score), estado: hide ? 'Test omitido' : m.estado };
          })
        ]),
        didParseCell: d => { if (d.section === 'body' && d.column.index > 0) colorCell(d); }
      });
      return td.lastAutoTable.finalY + 5;
    });
  }

  // === Detalle por test ===
  R.tests.forEach(t => addFitted((td, startY, measure) => {
    const W = td.internal.pageSize.getWidth();
    let y = startY;
    td.setFontSize(14); td.setTextColor(0); td.text(t.name, 8, y); y += 6;
    td.setFontSize(9); td.setTextColor(60);
    const fx = t.fixCommit ? `solucionado en ${sh(t.fixCommit)} (${t.fixCommit.fecha})` : 'sin punto de solución';
    td.text(`Estado: ${t.estado}${(t.skipping || t.unexecuted) ? '' : ` (${t.score}/100)`} | Ciclo: ${t.fase}, ${fx} | Commits: ${t.nCommits}`, 8, y); y += 6;
    if (t.failing && t.errMsg) {
      td.setTextColor(185, 28, 28); td.setFont('courier', 'bold'); td.setFontSize(8.5);
      const L = td.splitTextToSize(pdfSafe(t.errMsg), W - 18).slice(0, 6);
      td.text(L, 10, y); td.setFont('helvetica', 'normal'); td.setTextColor(0); y += L.length * 3.7 + 3;
    }
    td.autoTable({
      startY: y, margin: SMALL_MARGIN, theme: 'grid', styles: { fontSize: 8, cellPadding: 1.8 }, headStyles: { fillColor: [55, 65, 81], halign: 'center' },
      head: [['Métrica', 'Último', 'Mín. hist.', 'Mediana (OK)', 'Promedio (OK)', 'Obj. (100)', 'Tipo obj.', 'Máx. hist.', 'Score', 'Estado', 'Diagnóstico']],
      body: R.cols.map(c => {
        const m = t.metrics[c];
        const hide = metricaOculta(t, m);
        const estado = hide ? 'Test omitido' : m.estado;
        return [
          label(c),
          hide ? '-' : fmt(m.v),
          fmt(m.hMin),
          fmt(m.passMed),
          fmt(m.passAvg),
          m.abs ? `0-${fmt(m.ok ?? CFG.DUP_OK)}` : fmt(m.target),
          targetKindLbl(m),
          fmt(m.hMax),
          (hide || m.abs) ? '-' : m.score,
          { content: m.ignored ? 'No aplica' : hide ? 'Omitido' : estado, estado },
          pdfSafe(diagTxt(m))
        ];
      }),
      didParseCell: d => {
        if (d.section === 'body' && d.column.index === 9) colorCell(d);
        if (d.section === 'body' && d.column.index > 0 && d.column.index < 9) d.cell.styles.halign = 'center';
      }
    });
    y = td.lastAutoTable.finalY + 4;
    const dData = mdInfoDe(t)?.data;
    if (dData && (dData.setup || dData.pasos || dData.oraculo || dData.teardown || dData.metricas || dData.ajustes)) {
      const docRows = [
        ['Setup', pdfSafe(dData.setup) || '-'],
        ['Ejecución', pdfSafe(dData.pasos) || '-'],
        ['Verificación', pdfSafe(dData.oraculo) || '-'],
        ['Teardown', pdfSafe(dData.teardown) || '-'],
        ['Métricas no aplicables', pdfSafe(dData.metricas) || '-']
      ];
      if (dData.ajustes) docRows.push(['Ajustes de gráficos', pdfSafe(dData.ajustes)]);
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 8.5, cellPadding: 2 },
        headStyles: { fillColor: [37, 99, 235] },
        columnStyles: { 0: { cellWidth: 50, fontStyle: 'bold', fillColor: [243, 244, 246] } },
        head: [['Documentación Funcional', 'Detalle']],
        body: docRows
      });
      y = td.lastAutoTable.finalY + 4;
    }
    const tDesc = descDe(t);
    if (tDesc) {
      const col = t.skipping ? [245, 158, 11] : t.failing ? [220, 38, 38] : [59, 130, 246];
      td.autoTable({ startY: y, margin: SMALL_MARGIN, theme: 'grid', styles: { fontSize: 8.5, fontStyle: 'italic' }, headStyles: { fillColor: col }, head: [['Nota (.md)']], body: [[pdfSafe(tDesc)]] });
      y = td.lastAutoTable.finalY + 4;
    }

    if (includeCode) {
      const codeInfo = codeByTest?.get(t.name) || null;
      const codeHeader = codeInfo
        ? `Código del test (${pdfSafe(codeInfo.path)} · líneas ${codeInfo.startLine}-${codeInfo.endLine})`
        : 'Código del test';
      td.autoTable({
        startY: y,
        margin: SMALL_MARGIN,
        theme: 'grid',
        headStyles: { fillColor: [30, 41, 59], fontSize: 8 },
        bodyStyles: codeInfo
          ? { font: 'courier', fontSize: 7.2, cellPadding: 2.4, fillColor: [248, 250, 252], textColor: [30, 41, 59] }
          : { fontSize: 8, fontStyle: 'italic', textColor: [107, 114, 128], cellPadding: 2.2 },
        head: [[codeHeader]],
        body: [[codeInfo ? pdfSafeCode(codeInfo.code) : 'Código no ubicado en el proyecto.']]
      });
      y = td.lastAutoTable.finalY + 4;
    }

    const hist = buildTestHistoryData(R, t);
    if (hist.rows.length) {
      y += 2;
      td.setFontSize(10); td.setTextColor(0); td.text('Histórico de métricas por commit', 8, y); y += 3.5;
      td.autoTable({
        startY: y, margin: SMALL_MARGIN, theme: 'grid',
        styles: { fontSize: 6.8, halign: 'center', cellPadding: 1.4 },
        headStyles: { fillColor: [55, 65, 81], halign: 'center' },
        columnStyles: { 0: { halign: 'left', font: 'courier' } },
        head: [['Commit', 'Fecha', 'Estado', ...hist.cols.map(label)]],
        body: hist.rows.map(r => [
          r.hashShort,
          r.fechaShort,
          { content: r.stMeta.text, estado: r.stMeta.estado },
          ...r.vals.map(v => v == null ? '-' : fmt(v))
        ]),
        didParseCell: d => {
          if (d.section === 'body') {
            if (d.column.index === 2) colorCell(d);
            if (d.row.index === hist.rows.length - 1) d.cell.styles.fontStyle = 'bold';
          }
        }
      });
      y = td.lastAutoTable.finalY + 5;
    }

    if (withCharts && window.Chart && !t.unexecuted && t.xs.length) {
      const chartCols = R.cols.filter(c => !t.metrics[c].ignored);
      if (chartCols.length) {
        const gw = (W - 25) / 4, gh = gw * 230 / 400;
        if (!measure) chartCols.forEach((c, k) => {
          const cv = document.createElement('canvas');
          const ch = createLineChart(cv, { ...metricChartSpec(t, c, R), size: { w: 400, h: 230 } });
          if (ch) td.addImage(chartToPng(cv, ch), 'PNG', 8 + (k % 4) * (gw + 3), y + Math.floor(k / 4) * (gh + 3), gw, gh);
        });
        y += Math.ceil(chartCols.length / 4) * (gh + 3) + 4;
      }
    }
    return y;
  }));

  // === Metodología ===
  addFitted((td, startY) => {
    let y = startY;
    const W = td.internal.pageSize.getWidth();
    td.setFontSize(14); td.setTextColor(0); td.text('Metodología', 8, y); y += 7;
    for (const sec of CFG.METODOLOGIA) {
      td.setFont(undefined, 'bold'); td.setFontSize(11); td.setTextColor(37, 99, 235); td.text(sec.title, 8, y); y += 5.5;
      td.setFont(undefined, 'normal'); td.setFontSize(9); td.setTextColor(40);
      for (const s of sec.items) { const L = td.splitTextToSize('- ' + pdfSafe(s), W - 20); td.text(L, 10, y); y += L.length * 4 + 1; }
      y += 2;
    }
    return y;
  });

  const n = doc.getNumberOfPages();
  for (let p = 1; p <= n; p++) { doc.setPage(p); doc.setFontSize(8); doc.setTextColor(120); doc.text(`Página ${p} de ${n}`, A4_W - 8, doc.internal.pageSize.getHeight() - 5, { align: 'right' }); }
  descargarBlob(doc.output('blob'), exportFileName(R, 'pdf'));
}

export function buildMarkdown(R, opts = {}) {
  const { includeCode = false, codeByTest = null } = opts;
  const S = buildSummaryData(R);
  const scLbl = scopeLabel(R);
  const testsTxt = scLbl ? `${R.tests.length} (${scLbl})` : `${R.tests.length}`;
  const cell = v => String(v ?? '').replace(/\r\n/g, '\n').replace(/\|/g, '\\|').replace(/\n/g, '<br>').trim();
  const quote = s => String(s ?? '').replace(/\r\n/g, '\n').split('\n').map(l => `> ${l}`).join('\n');
  const tbl = (h, rows) => `| ${h.map(cell).join(' | ')} |\n| ${h.map(() => '---').join(' | ')} |\n` + rows.map(r => `| ${r.map(cell).join(' | ')} |`).join('\n');

  const out = [];
  if (state.md.usStory) out.push(`# ${state.md.usTitle || 'Historia de Usuario'}`, '**Descripción funcional:**', quote(state.md.usStory), '---');
  out.push(state.md.usStory ? '## Informe de salud de métricas' : '# Informe de salud de métricas');
  out.push(`**Commit:** \`${R.last?.hash || '-'}\` | **Fecha:** ${R.last?.fecha || '-'} | **Commits:** ${R.commits.length} | **Tests:** ${testsTxt} | **Referencia:** ${refLbl(R.refMode)}`);
  out.push(`**Salud global (sin omitidos):** **${R.global}/100** (${R.estadoGlobal})`);
  out.push('### Resumen de estados', tbl(['Estado', 'Tests'], Object.entries(S.cnt)));
  out.push('### Top 10 métricas más débiles', S.peores.length ? tbl(
    ['Test', 'Métrica', 'Último', 'Obj. (100)', 'Tipo obj.', 'Máx. hist.', 'Score', 'Estado', 'Diagnóstico'],
    S.peores.slice(0, 10).map(p => [p.t.name, label(p.c), fmt(p.m.v), fmt(p.m.target), targetKindLbl(p.m), fmt(p.m.hMax), p.m.score, p.m.estado, diagTxt(p.m)])
  ) : '_Sin datos._');
  out.push('### Consultas duplicadas (top 10)', S.dups.length ? tbl(['#', 'Test', 'Estado', 'Duplicadas', 'Máx. hist.', 'Diagnóstico'], S.dups.slice(0, 10).map((t, i) => [i + 1, t.name, t.estado, `${fmt(t.metrics[DUP].v)} (${t.metrics[DUP].estado})`, fmt(t.metrics[DUP].hMax), diagTxt(t.metrics[DUP])])) : '_Sin consultas duplicadas._');
  if (R.failing > 0 || R.skipping > 0) {
    out.push(
      '### Descripciones de implementación (fallos y omitidos)',
      S.descs.length
        ? tbl(['Test', 'Estado', 'Salud', 'Descripción'], S.descs.map(t => [t.name.replace(/^test_/, ''), t.estado, t.skipping ? '—' : t.score, descDe(t)]))
        : '_Sin descripciones para tests fallando u omitidos._'
    );
  }
  if (R.tests.length > 1 && R.commits.length) {
    const gHist = buildGlobalHistoryRows(R);
    out.push('### Evolución de ejecuciones por commit', tbl(
      ['Commit', 'Fecha', 'Ejecutados', 'Exitosos', 'Fallando', 'Omitidos'],
      gHist.map(r => [`\`${r.hashShort}\``, r.fechaShort, r.n, r.ok, r.f, r.s])
    ));
  }
  if (R.tests.length > 1) {
    out.push('---', '## Mapa de calor', tbl(
      ['Test', 'Salud', ...R.cols.map(label)],
      R.tests.map(t => [
        t.name.replace(/^test_/, ''),
        (t.skipping || t.unexecuted) ? `— (${t.estado})` : `${t.score} (${t.estado})`,
        ...R.cols.map(c => {
          const m = t.metrics[c];
          return metricaOculta(t, m) ? '—' : (m.abs ? fmt(m.v) : m.score);
        })
      ])
    ));
  }
  out.push('---', '## Detalle por test');
  for (const t of R.tests) {
    out.push(`### \`${t.name}\``, `**Estado:** ${t.estado}${(t.skipping || t.unexecuted) ? '' : ` (${t.score}/100)`} | **Ciclo:** ${t.fase} | **Commits:** ${t.nCommits}`);
    if (t.failing && t.errMsg) out.push(`\`\`\`text\n${t.errMsg}\n\`\`\``);
    out.push(tbl(
      ['Métrica', 'Último', 'Mín. hist.', 'Mediana (OK)', 'Promedio (OK)', 'Obj. (100)', 'Tipo obj.', 'Máx. hist.', 'Score', 'Estado', 'Diagnóstico'],
      R.cols.map(c => {
        const m = t.metrics[c];
        const hide = metricaOculta(t, m);
        return [
          label(c),
          hide ? '—' : fmt(m.v),
          fmt(m.hMin),
          fmt(m.passMed),
          fmt(m.passAvg),
          m.abs ? `0–${fmt(m.ok ?? CFG.DUP_OK)}` : fmt(m.target),
          targetKindLbl(m),
          fmt(m.hMax),
          (hide || m.abs) ? '-' : m.score,
          m.ignored ? 'No aplica' : hide ? 'Omitido' : m.estado,
          diagTxt(m)
        ];
      })
    ));
    const dData = mdInfoDe(t)?.data;
    if (dData && (dData.setup || dData.pasos || dData.oraculo || dData.teardown || dData.metricas || dData.ajustes)) {
      const docRows = [
        ['Setup', dData.setup || '-'],
        ['Ejecución', dData.pasos || '-'],
        ['Verificación', dData.oraculo || '-'],
        ['Teardown', dData.teardown || '-'],
        ['Métricas no aplicables', dData.metricas || '-']
      ];
      if (dData.ajustes) docRows.push(['Ajustes de gráficos', dData.ajustes]);
      out.push('#### Documentación funcional', tbl(['Sección', 'Detalle'], docRows));
    }
    if (descDe(t)) out.push('#### Nota del test', quote(descDe(t)));
    if (includeCode) {
      const codeInfo = codeByTest?.get(t.name) || null;
      if (codeInfo) {
        out.push(
          '#### Código del test',
          `_Archivo: \`${codeInfo.path}\` (líneas ${codeInfo.startLine}–${codeInfo.endLine})_`,
          mdCodeBlock(codeInfo.code, 'python')
        );
      } else {
        out.push('#### Código del test', '_Código no ubicado en el proyecto._');
      }
    }
    const hist = buildTestHistoryData(R, t);
    if (hist.rows.length) {
      out.push('#### Histórico de métricas por commit', tbl(
        ['Commit', 'Fecha', 'Estado', ...hist.cols.map(label)],
        hist.rows.map(r => [
          `\`${r.hashShort}\``,
          r.fechaShort,
          r.stMeta.text,
          ...r.vals.map(v => v == null ? '—' : fmt(v))
        ])
      ));
    }
  }
  out.push('---', '## Metodología', ...CFG.METODOLOGIA.flatMap(sec => [`### ${sec.title}`, sec.items.map(i => `- ${i}`).join('\n')]));
  descargarBlob(new Blob([out.join('\n\n') + '\n'], { type: 'text/markdown;charset=utf-8' }), exportFileName(R, 'md'));
}
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { unavailable, type Comparison, type RealReturnsPeriodReport, type RealReturnsReport, type RealReturnsSubject } from '@/lib/real-returns';
import {
  availableBenchmarks,
  buildChartPoints,
  hasChartableHistory,
  keyFiguresForSubject,
  periodHasAnythingToShow,
  primarySubject,
} from '@/lib/real-returns-display';
import RealReturnsPanel from '@/components/dashboard/RealReturnsPanel';

function subject(overrides: Partial<RealReturnsSubject> = {}): RealReturnsSubject {
  return {
    id: 'liquid',
    label: 'Patrimonio líquido',
    startValue: null,
    endValue: null,
    currency: 'ARS',
    nominalPct: null,
    realVsInflationPct: null,
    vsMepPct: null,
    vsCclPct: null,
    startDate: null,
    endDate: null,
    ...overrides,
  };
}

function missing(id: string, label: string, reason: string): Comparison {
  return unavailable(id, label, reason);
}

function period(overrides: Partial<RealReturnsPeriodReport> = {}): RealReturnsPeriodReport {
  return {
    period: 'month',
    label: 'Mes',
    startISO: '2026-10-11',
    endISO: '2026-11-10',
    days: 30,
    liquid: subject(),
    investments: subject({ id: 'investments', label: 'Inversiones' }),
    inflation: missing('inflation', 'Inflación INDEC', 'No hay IPC para este período.'),
    mep: missing('mep', 'Dólar MEP', 'No hay serie histórica de Dólar MEP para este período. Cotización actual: 1.200 (vía argentinadatos.com).'),
    ccl: missing('ccl', 'Dólar CCL', 'No hay serie histórica de Dólar CCL.'),
    plazoFijo: missing('plazo_fijo', 'Plazo fijo', 'Sin tasa.'),
    caucion: missing('caucion', 'Caución', 'Configurá BENCHMARK_CAUCION_TNA. Zarix no inventa un índice.'),
    fciMm: missing('fci_mm', 'FCI money market', 'No hay serie histórica de cuotapartes.'),
    ...overrides,
  };
}

function report(overrides: Partial<RealReturnsReport> = {}): RealReturnsReport {
  return {
    todayISO: '2026-11-10',
    disclaimer: 'Información comparativa con las fuentes indicadas. No es recomendación de inversión ni de rebalanceo.',
    inflationSource: { source: 'INDEC vía argentinadatos.com', lastFecha: '2026-10-01' },
    quotes: {
      mep: { rate: 1200, source: 'vía argentinadatos.com', asOf: '2026-11-10' },
      ccl: { rate: 1210, source: 'vía argentinadatos.com', asOf: '2026-11-10' },
    },
    periods: [period()],
    history: { liquid: [], investments: [], inflation: [] },
    ...overrides,
  };
}

function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

describe('real-returns display helpers', () => {
  it('drops unavailable jargon rows and keeps only finite user figures', () => {
    expect(keyFiguresForSubject(subject())).toEqual([]);
    expect(keyFiguresForSubject(subject({ nominalPct: 10, realVsInflationPct: 4, vsMepPct: -2 }))).toEqual([
      expect.objectContaining({ label: 'En pesos', hint: 'Cuánto creció tu plata en pesos', value: 10 }),
      expect.objectContaining({ label: 'Vs inflación', value: 4 }),
      expect.objectContaining({ label: 'Vs dólares', value: -2 }),
    ]);
    expect(keyFiguresForSubject(subject({ nominalPct: Number.NaN, vsCclPct: 1.5 }))).toEqual([
      expect.objectContaining({ label: 'Vs dólares', hint: 'Comparado con haberlo pasado a dólares (CCL)' }),
    ]);
  });

  it('hides the benchmark grid when every item is unavailable', () => {
    expect(availableBenchmarks(period())).toEqual([]);
    const withInflation = period({
      inflation: {
        id: 'inflation',
        label: 'Inflación INDEC',
        status: 'available',
        pct: 3.2,
        source: 'INDEC vía argentinadatos.com',
        asOf: '2026-10-01',
      },
    });
    expect(availableBenchmarks(withInflation).map((item) => item.id)).toEqual(['inflation']);
  });

  it('prefers liquid figures and does not invent a chart from one snapshot', () => {
    const current = period({
      liquid: subject({ nominalPct: 8 }),
      investments: subject({ id: 'investments', label: 'Inversiones', nominalPct: 20 }),
    });
    expect(primarySubject(current)?.id).toBe('liquid');
    const empty = buildChartPoints(current, { liquid: [{ dateISO: '2026-11-01', value: 100 }], investments: [], inflation: [] }, () => 1);
    expect(hasChartableHistory(empty)).toBe(false);
    expect(periodHasAnythingToShow(period(), [])).toBe(false);
  });

  it('builds a two-point chart and overlays inflation only when the deflator actually moves', () => {
    const current = period();
    const history = {
      liquid: [
        { dateISO: '2026-10-11', value: 100 },
        { dateISO: '2026-11-10', value: 110 },
      ],
      investments: [] as Array<{ dateISO: string; value: number }>,
      inflation: [{ fecha: '2026-11-01', valor: 4 }],
    };
    const flat = buildChartPoints(current, history, () => 1);
    expect(flat.map((p) => p.liquid)).toEqual([100, 110]);
    expect(flat.every((p) => p.liquidReal == null)).toBe(true);

    const adjusted = buildChartPoints(current, history, (date) => (date === '2026-10-11' ? 1.04 : 1));
    expect(adjusted[0].liquidReal).toBeCloseTo(104);
    expect(adjusted[1].liquidReal).toBe(110);
  });
});

describe('RealReturnsPanel', () => {
  it('shows a friendly empty line and hides unavailable copy', () => {
    const html = renderToStaticMarkup(createElement(RealReturnsPanel, { report: report() }));
    const text = textOf(html);
    expect(text).toContain('Todavía no hay suficiente historial para este período');
    expect(text).not.toContain('No disponible');
    expect(text).not.toContain('Sin snapshots suficientes');
    expect(text).not.toContain('No hay serie histórica');
    expect(text).not.toContain('BENCHMARK_CAUCION_TNA');
    expect(text).not.toContain('argentinadatos.com');
    expect(text).not.toContain('Información comparativa');
    expect(text).not.toContain('Patrimonio líquido');
    expect(html).not.toMatch(/>—</);
  });

  it('renders key numbers and a chart when history exists, without empty rows', () => {
    const html = renderToStaticMarkup(createElement(RealReturnsPanel, {
      report: report({
        periods: [period({
          liquid: subject({
            nominalPct: 10,
            realVsInflationPct: 5.5,
            vsMepPct: -1.2,
            startValue: 100,
            endValue: 110,
          }),
        })],
        history: {
          liquid: [
            { dateISO: '2026-10-11', value: 100 },
            { dateISO: '2026-11-10', value: 110 },
          ],
          investments: [],
          inflation: [{ fecha: '2026-11-01', valor: 4 }],
        },
      }),
    }));
    const text = textOf(html);
    expect(text).toContain('Cómo le fue a tu plata');
    expect(text).toContain('En pesos');
    expect(text).toContain('Cuánto creció tu plata en pesos');
    expect(text).toContain('Vs inflación');
    expect(text).toContain('+10%');
    expect(text).toContain('Tu plata');
    expect(text).toContain('Ajustada por inflación');
    expect(text).not.toContain('No disponible');
    expect(text).not.toContain('Todavía no hay suficiente historial para este período');
    expect(text).not.toContain('vía argentinadatos.com');
  });

  it('does not crash with a missing history payload or empty periods', () => {
    const emptyPeriods = renderToStaticMarkup(createElement(RealReturnsPanel, {
      report: report({ periods: [], history: undefined }),
    }));
    expect(textOf(emptyPeriods)).toContain('Todavía no hay suficiente historial para este período');
  });
});

describe('dashboard order', () => {
  it('puts the spending analyzer above Rendimiento real', () => {
    const src = readFileSync('app/(authenticated)/dashboard/page.tsx', 'utf8');
    const grid = src.slice(src.indexOf('{/* Bento'));
    expect(grid.indexOf('DashboardSpendingAnalyzerSection')).toBeGreaterThan(-1);
    expect(grid.indexOf('<RealReturnsPanel')).toBeGreaterThan(-1);
    expect(grid.indexOf('DashboardSpendingAnalyzerSection')).toBeLessThan(grid.indexOf('<RealReturnsPanel'));
  });
});

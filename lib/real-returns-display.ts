/**
 * Presentation helpers for the Rendimiento real card.
 * No new financial math: only filters and labels for numbers the report already computed.
 */

import {
  isFiniteNumber,
  seriesInWindow,
  type Comparison,
  type DatedValue,
  type RealReturnsPeriodReport,
  type RealReturnsReport,
  type RealReturnsSubject,
} from '@/lib/real-returns';

export interface KeyFigure {
  id: string;
  label: string;
  hint: string;
  value: number;
}

export interface ChartPoint {
  date: string;
  liquid?: number;
  investments?: number;
  liquidReal?: number;
}

const EMPTY_HISTORY = {
  liquid: [] as DatedValue[],
  investments: [] as DatedValue[],
  inflation: [] as Array<{ fecha: string; valor: number }>,
};

export function reportHistory(report: RealReturnsReport) {
  return report.history ?? EMPTY_HISTORY;
}

export function keyFiguresForSubject(subject: RealReturnsSubject): KeyFigure[] {
  const figures: KeyFigure[] = [];
  if (isFiniteNumber(subject.nominalPct)) {
    figures.push({
      id: `${subject.id}-nominal`,
      label: 'En pesos',
      hint: 'Cuánto creció tu plata en pesos',
      value: subject.nominalPct,
    });
  }
  if (isFiniteNumber(subject.realVsInflationPct)) {
    figures.push({
      id: `${subject.id}-real`,
      label: 'Vs inflación',
      hint: 'Cuánto ganaste o perdiste descontando la inflación',
      value: subject.realVsInflationPct,
    });
  }
  if (isFiniteNumber(subject.vsMepPct)) {
    figures.push({
      id: `${subject.id}-mep`,
      label: 'Vs dólares',
      hint: 'Comparado con haberlo pasado a dólares (MEP)',
      value: subject.vsMepPct,
    });
  } else if (isFiniteNumber(subject.vsCclPct)) {
    figures.push({
      id: `${subject.id}-ccl`,
      label: 'Vs dólares',
      hint: 'Comparado con haberlo pasado a dólares (CCL)',
      value: subject.vsCclPct,
    });
  }
  return figures.slice(0, 3);
}

export function primarySubject(period: RealReturnsPeriodReport): RealReturnsSubject | null {
  const liquidFigures = keyFiguresForSubject(period.liquid);
  const investmentFigures = keyFiguresForSubject(period.investments);
  if (liquidFigures.length > 0) return period.liquid;
  if (investmentFigures.length > 0) return period.investments;
  return null;
}

export function availableBenchmarks(period: RealReturnsPeriodReport): Comparison[] {
  return [period.inflation, period.mep, period.ccl, period.plazoFijo, period.caucion, period.fciMm]
    .filter((item) => item.status === 'available' && isFiniteNumber(item.pct));
}

export function benchmarkHint(item: Comparison): string {
  switch (item.id) {
    case 'inflation':
      return 'Qué tanto subieron los precios';
    case 'mep':
    case 'ccl':
      return 'Cómo se movió el dólar';
    case 'plazo_fijo':
      return 'Si lo hubieras dejado en el banco';
    case 'caucion':
      return 'Si lo hubieras puesto a muy corto plazo';
    case 'fci_mm':
      return 'Un fondo de dinero de muy corto plazo';
    default:
      return 'Referencia del período';
  }
}

export function plainBenchmarkLabel(item: Comparison): string {
  switch (item.id) {
    case 'inflation':
      return 'Inflación';
    case 'mep':
      return 'Dólar MEP';
    case 'ccl':
      return 'Dólar CCL';
    case 'plazo_fijo':
      return 'Plazo fijo';
    case 'caucion':
      return 'Caución';
    case 'fci_mm':
      return 'Fondo de dinero';
    default:
      return item.label;
  }
}

export function buildChartPoints(
  period: RealReturnsPeriodReport,
  history: ReturnType<typeof reportHistory>,
  deflator: (dateISO: string) => number
): ChartPoint[] {
  const liquid = seriesInWindow(history.liquid, period.startISO, period.endISO);
  const investments = seriesInWindow(history.investments, period.startISO, period.endISO);
  const byDate = new Map<string, ChartPoint>();

  const ensure = (date: string): ChartPoint => {
    const existing = byDate.get(date);
    if (existing) return existing;
    const point: ChartPoint = { date };
    byDate.set(date, point);
    return point;
  };

  for (const point of liquid) {
    const row = ensure(point.dateISO);
    row.liquid = point.value;
  }
  for (const point of investments) {
    const row = ensure(point.dateISO);
    row.investments = point.value;
  }

  const rows = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const canAdjust = history.inflation.length > 0 && rows.some((row) => row.liquid != null);
  if (canAdjust) {
    let moved = false;
    for (const row of rows) {
      if (row.liquid == null) continue;
      const factor = deflator(row.date);
      if (!Number.isFinite(factor) || factor <= 0) continue;
      row.liquidReal = row.liquid * factor;
      if (Math.abs(factor - 1) > 0.001) moved = true;
    }
    if (!moved) {
      for (const row of rows) delete row.liquidReal;
    }
  }
  return rows;
}

export function hasChartableHistory(points: ChartPoint[]): boolean {
  if (points.length < 2) return false;
  const liquidCount = points.filter((p) => p.liquid != null).length;
  const investmentCount = points.filter((p) => p.investments != null).length;
  return liquidCount >= 2 || investmentCount >= 2;
}

export function periodHasAnythingToShow(
  period: RealReturnsPeriodReport,
  points: ChartPoint[]
): boolean {
  return hasChartableHistory(points)
    || keyFiguresForSubject(period.liquid).length > 0
    || keyFiguresForSubject(period.investments).length > 0;
}

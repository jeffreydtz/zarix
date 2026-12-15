'use client';

import { useId, useMemo, useState } from 'react';
import { Info } from 'lucide-react';
import { Area, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import ChartTooltip from '@/components/ui/ChartTooltip';
import { axisProps, chartColors, gridProps } from '@/lib/chart-theme';
import {
  REAL_RETURN_PERIODS,
  type RealReturnPeriodId,
  type RealReturnsPeriodReport,
  type RealReturnsReport,
} from '@/lib/real-returns';
import {
  availableBenchmarks,
  benchmarkHint,
  buildChartPoints,
  hasChartableHistory,
  keyFiguresForSubject,
  periodHasAnythingToShow,
  plainBenchmarkLabel,
  primarySubject,
  reportHistory,
  type ChartPoint,
  type KeyFigure,
} from '@/lib/real-returns-display';
import { deflatorToToday } from '@/lib/services/inflacion';

const EMPTY_PERIOD_COPY = 'Todavía no hay suficiente historial para este período';

function fmtPct(value: number): string {
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toLocaleString('es-AR', { maximumFractionDigits: 1 })}%`;
}

function fmtPctClass(value: number): string {
  if (value > 0.05) return 'text-success';
  if (value < -0.05) return 'text-destructive';
  return 'text-foreground';
}

function fmtDateShort(iso: string): string {
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('es-AR', { day: 'numeric', month: 'short' });
}

function fmtDateFull(iso: string): string {
  const d = new Date(`${iso}T12:00:00`);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('es-AR', { day: 'numeric', month: 'long', year: 'numeric' });
}

function formatCompactArs(value: number): string {
  const abs = Math.abs(value);
  let num = value;
  let suffix = '';
  if (abs >= 1_000_000) {
    num = value / 1_000_000;
    suffix = 'M';
  } else if (abs >= 1_000) {
    num = value / 1_000;
    suffix = 'K';
  }
  return `$${num.toLocaleString('es-AR', { maximumFractionDigits: suffix ? 1 : 0 })}${suffix}`;
}

function formatMoneyArs(value: number): string {
  return `$ ${value.toLocaleString('es-AR', { maximumFractionDigits: 0 })}`;
}

function Hint({ text }: { text: string }) {
  return (
    <span className="inline-flex text-muted-foreground" title={text}>
      <Info className="h-3.5 w-3.5" aria-hidden="true" />
      <span className="sr-only">{text}</span>
    </span>
  );
}

function KeyFigureCard({ figure }: { figure: KeyFigure }) {
  return (
    <div className="rounded-control border border-border/70 bg-surface-soft/50 px-3 py-2">
      <p className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
        {figure.label}
        <Hint text={figure.hint} />
      </p>
      <p className={`mt-0.5 text-lg font-semibold tabular-nums ${fmtPctClass(figure.value)}`}>
        {fmtPct(figure.value)}
      </p>
      <p className="text-[11px] text-muted-foreground leading-snug">{figure.hint}</p>
    </div>
  );
}

function MoneyChart({ data }: { data: ChartPoint[] }) {
  const gradientId = useId();
  const showLiquid = data.some((p) => p.liquid != null);
  const showInvestments = data.some((p) => p.investments != null);
  const showReal = data.some((p) => p.liquidReal != null);

  return (
    <div className="h-[180px] w-full md:h-[220px]">
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="rgb(var(--primary))" stopOpacity={0.35} />
              <stop offset="100%" stopColor="rgb(var(--primary))" stopOpacity={0} />
            </linearGradient>
          </defs>
          <CartesianGrid {...gridProps} />
          <XAxis
            dataKey="date"
            {...axisProps}
            interval="preserveStartEnd"
            minTickGap={32}
            dy={4}
            tickFormatter={fmtDateShort}
          />
          <YAxis
            width={44}
            {...axisProps}
            tickCount={3}
            allowDecimals={false}
            tickFormatter={(v) => formatCompactArs(Number(v))}
          />
          <Tooltip
            cursor={{ stroke: 'rgb(var(--primary))', strokeOpacity: 0.3 }}
            content={
              <ChartTooltip
                labelFormatter={(label) => fmtDateFull(String(label))}
                formatter={(value, name) => {
                  const labels: Record<string, string> = {
                    liquid: 'Tu plata',
                    investments: 'Inversiones',
                    liquidReal: 'Ajustada por inflación',
                  };
                  return [formatMoneyArs(Number(value)), labels[name] ?? name];
                }}
              />
            }
          />
          {showLiquid ? (
            <Area
              type="monotone"
              dataKey="liquid"
              name="liquid"
              stroke="rgb(var(--primary))"
              strokeWidth={2}
              fill={`url(#${gradientId})`}
              connectNulls
              isAnimationActive={false}
            />
          ) : null}
          {showReal ? (
            <Line
              type="monotone"
              dataKey="liquidReal"
              name="liquidReal"
              stroke={chartColors.accent}
              strokeWidth={2}
              strokeDasharray="5 4"
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
          ) : null}
          {showInvestments ? (
            <Line
              type="monotone"
              dataKey="investments"
              name="investments"
              stroke={chartColors.roi}
              strokeWidth={2}
              dot={false}
              connectNulls
              isAnimationActive={false}
            />
          ) : null}
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

function ChartLegend({ data }: { data: ChartPoint[] }) {
  const items = [
    data.some((p) => p.liquid != null) ? { color: 'rgb(var(--primary))', label: 'Tu plata' } : null,
    data.some((p) => p.liquidReal != null)
      ? { color: chartColors.accent, label: 'Ajustada por inflación' }
      : null,
    data.some((p) => p.investments != null)
      ? { color: chartColors.roi, label: 'Inversiones' }
      : null,
  ].filter((item): item is { color: string; label: string } => item != null);

  if (items.length === 0) return null;

  return (
    <ul className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
      {items.map((item) => (
        <li key={item.label} className="inline-flex items-center gap-1.5">
          <span className="h-2 w-2 rounded-full" style={{ background: item.color }} />
          {item.label}
        </li>
      ))}
    </ul>
  );
}

export default function RealReturnsPanel({ report }: { report: RealReturnsReport }) {
  const [period, setPeriod] = useState<RealReturnPeriodId>('month');
  const current: RealReturnsPeriodReport | undefined = useMemo(
    () => report.periods.find((p) => p.period === period) ?? report.periods[0],
    [report.periods, period]
  );
  const history = reportHistory(report);

  const chartPoints = useMemo(() => {
    if (!current) return [];
    return buildChartPoints(current, history, (dateISO) => deflatorToToday(history.inflation, dateISO));
  }, [current, history]);

  const showChart = hasChartableHistory(chartPoints);
  const figures = current ? keyFiguresForSubject(primarySubject(current) ?? current.liquid) : [];
  const benchmarks = current ? availableBenchmarks(current) : [];
  const hasAnything = current ? periodHasAnythingToShow(current, chartPoints) : false;
  const subjectLabel = current && primarySubject(current)?.id === 'investments'
    ? 'de tus inversiones'
    : 'de tu plata';

  return (
    <section className="card p-4 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-semibold text-foreground">Rendimiento real</h3>
          <p className="text-xs text-muted-foreground mt-1 max-w-2xl">
            Cómo le fue a tu plata en este período.
          </p>
        </div>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Período">
          {REAL_RETURN_PERIODS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => setPeriod(p.id)}
              className={`rounded-full px-3 py-1 text-xs font-medium ${
                current?.period === p.id
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-secondary text-muted-foreground'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      {!hasAnything ? (
        <p className="text-sm text-muted-foreground">{EMPTY_PERIOD_COPY}</p>
      ) : (
        <>
          {figures.length > 0 ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {figures.map((figure) => (
                <KeyFigureCard key={figure.id} figure={figure} />
              ))}
            </div>
          ) : null}

          {showChart ? (
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">
                Evolución {subjectLabel}
              </p>
              <MoneyChart data={chartPoints} />
              <ChartLegend data={chartPoints} />
            </div>
          ) : null}

          {benchmarks.length > 0 ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 pt-2 border-t border-border">
              {benchmarks.map((item) => (
                <div key={item.id}>
                  <p className="flex items-center gap-1 text-xs text-muted-foreground">
                    {plainBenchmarkLabel(item)}
                    <Hint text={benchmarkHint(item)} />
                  </p>
                  <p className={`text-sm font-semibold tabular-nums ${fmtPctClass(item.pct!)}`}>
                    {fmtPct(item.pct!)}
                  </p>
                  <p className="text-[11px] text-muted-foreground">{benchmarkHint(item)}</p>
                </div>
              ))}
            </div>
          ) : null}

          <p className="text-[11px] text-muted-foreground">
            Números informativos, no una recomendación de inversión.
          </p>
        </>
      )}
    </section>
  );
}

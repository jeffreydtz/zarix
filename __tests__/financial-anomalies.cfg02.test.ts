import { describe, expect, it } from 'vitest';
import {
  calculateFinancialAnomalies,
  type AnomalyTransaction,
} from '@/lib/financial-anomalies';

/**
 * CFG 02 (CU-003 A04, RF11): caminos del grafo de calculateFinancialAnomalies.
 * C01 a C11 son el conjunto básico ejecutable; C12 a C16 completan bucles,
 * condiciones simples, valores por defecto y fronteras.
 * Reloj fijo: 06/10/2026 12:00 de Argentina. Ventana: 01/07 a 06/10; mes actual desde 01/10.
 * Cada caso usa importes que cambiarían la salida si su decisión fallara.
 */
const ahora = new Date('2026-10-06T15:00:00.000Z');

function gasto(importe: number, fecha: string, categoria = 'food'): AnomalyTransaction {
  return {
    type: 'expense',
    amountArs: importe,
    transaction_date: fecha,
    category_id: categoria,
    category: { name: 'Alimentos', icon: '🍴' },
  };
}

/** RF11: gastos de los tres meses anteriores que suman 3.000 (promedio 1.000). */
const tresMeses = [gasto(1000, '2026-07-10'), gasto(1000, '2026-08-10'), gasto(1000, '2026-09-10')];

describe('CFG 02 · calculateFinancialAnomalies', () => {
  it('C01 lista vacía: ningún bucle itera', () => {
    expect(calculateFinancialAnomalies([], ahora)).toEqual([]);
  });

  it('C02 un ingreso se descarta en S2', () => {
    expect(calculateFinancialAnomalies([{ ...gasto(99999, '2026-10-06'), type: 'income' }], ahora)).toEqual([]);
  });

  it('C03 fecha civil futura se descarta en S5', () => {
    expect(calculateFinancialAnomalies([gasto(99999, '2026-11-01')], ahora)).toEqual([]);
  });

  it('C04 fecha ilegible deja el día vacío y se descarta en S5', () => {
    expect(calculateFinancialAnomalies([gasto(99999, 'invalid')], ahora)).toEqual([]);
  });

  it('C05 instante de mañana en Argentina se descarta en S5', () => {
    expect(calculateFinancialAnomalies([gasto(99999, '2026-10-07T03:00:00.000Z')], ahora)).toEqual([]);
  });

  it('C06 sólo historia: no hay categoría actual que evaluar', () => {
    expect(calculateFinancialAnomalies([gasto(99999, '2026-09-01')], ahora)).toEqual([]);
  });

  it('C07 categoría nueva con 5000 exactos no alerta', () => {
    expect(calculateFinancialAnomalies([gasto(5000, '2026-10-06')], ahora)).toEqual([]);
  });

  it('C08 categoría nueva con 5000,01 alerta con ratio desconocido', () => {
    expect(calculateFinancialAnomalies([gasto(5000.01, '2026-10-06')], ahora)).toEqual([
      {
        categoryId: 'food',
        categoryName: 'Alimentos',
        categoryIcon: '🍴',
        currentAmount: 5000.01,
        historicalAvg: 0,
        ratio: null,
        extraAmount: 5000.01,
      },
    ]);
  });

  it('C09 ratio 1,999 no alerta', () => {
    expect(calculateFinancialAnomalies([...tresMeses, gasto(1999, '2026-10-06')], ahora)).toEqual([]);
  });

  it('C10 ratio 2 exacto alerta', () => {
    expect(calculateFinancialAnomalies([...tresMeses, gasto(2000, '2026-10-06')], ahora)).toEqual([
      {
        categoryId: 'food',
        categoryName: 'Alimentos',
        categoryIcon: '🍴',
        currentAmount: 2000,
        historicalAvg: 1000,
        ratio: 2,
        extraAmount: 1000,
      },
    ]);
  });

  it('C11 dos gastos actuales de una categoría se suman antes de comparar', () => {
    expect(
      calculateFinancialAnomalies([gasto(3000, '2026-10-06'), gasto(2001, '2026-10-05')], ahora)
    ).toEqual([
      {
        categoryId: 'food',
        categoryName: 'Alimentos',
        categoryIcon: '🍴',
        currentAmount: 5001,
        historicalAvg: 0,
        ratio: null,
        extraAmount: 5001,
      },
    ]);
  });

  it('C12 varias categorías: el segundo bucle itera tres veces y ordena con ratio desconocido primero', () => {
    const resultado = calculateFinancialAnomalies(
      [
        gasto(3000, '2026-09-01', 'a'),
        gasto(6000, '2026-10-06', 'a'),
        gasto(5000.01, '2026-10-06', 'b'),
        gasto(7000, '2026-10-06', 'c'),
      ],
      ahora
    );
    expect(resultado.map((a) => [a.categoryId, a.ratio])).toEqual([
      ['b', null],
      ['c', null],
      ['a', 6],
    ]);
  });

  it('C13 sin categoría ni etiqueta usa los valores por defecto', () => {
    expect(
      calculateFinancialAnomalies(
        [{ type: 'expense', amountArs: 6000, transaction_date: '2026-10-06', category_id: null }],
        ahora
      )
    ).toEqual([
      {
        categoryId: 'uncategorized',
        categoryName: 'Sin categoría',
        categoryIcon: '🔁',
        currentAmount: 6000,
        historicalAvg: 0,
        ratio: null,
        extraAmount: 6000,
      },
    ]);
  });

  it('C14 importes no finitos, cero o negativos y un gasto anterior a la ventana no cuentan', () => {
    const resultado = calculateFinancialAnomalies(
      [
        gasto(0, '2026-10-06', 'b'), // el cero no abre la categoría b antes que a
        gasto(6000, '2026-10-06', 'a'),
        gasto(NaN, '2026-10-06', 'a'),
        gasto(Infinity, '2026-10-06', 'a'),
        gasto(-9000, '2026-10-06', 'a'),
        gasto(99999, '2026-06-30', 'a'), // anterior a la ventana: no es historia de a
        gasto(6000, '2026-10-06', 'b'),
      ],
      ahora
    );
    expect(resultado.map((a) => [a.categoryId, a.currentAmount, a.ratio])).toEqual([
      ['a', 6000, null],
      ['b', 6000, null],
    ]);
  });

  it('C15 fronteras de la ventana: 01/07 entra a la historia, 30/06 no, y 01/10 es mes actual', () => {
    expect(
      calculateFinancialAnomalies([gasto(3000, '2026-07-01'), gasto(2000, '2026-10-01')], ahora)
    ).toMatchObject([{ historicalAvg: 1000, currentAmount: 2000, ratio: 2 }]);
    expect(
      calculateFinancialAnomalies([gasto(3000, '2026-06-30'), gasto(2000, '2026-10-01')], ahora)
    ).toEqual([]);
  });

  it('C16 con historia decide el ratio y no el monto: 19.990 contra promedio 10.000 no alerta', () => {
    expect(
      calculateFinancialAnomalies([gasto(30000, '2026-09-01'), gasto(19990, '2026-10-06')], ahora)
    ).toEqual([]);
  });
});

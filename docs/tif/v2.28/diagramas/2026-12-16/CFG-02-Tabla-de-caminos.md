# CFG 02 · Anomalías por categoría

Caja blanca de CU-003 A04 (RF11). Sigue el formato de 10.5.11.3 (CFG 01) para que se pueda pegar como subsección nueva a continuación, con las dos vistas como figuras después de las Figuras 46 y 47.

Archivos: `CFG-02-Clasificacion.puml`, `CFG-02-Deteccion.puml` y `financial-anomalies.cfg02.test.ts`.

## Unidad

Unidad real: `calculateFinancialAnomalies`, archivo `lib/financial-anomalies.ts`, líneas 44 a 89. Firma inspeccionada:

```ts
calculateFinancialAnomalies(transactions: AnomalyTransaction[], now: Date = new Date()): FinancialAnomaly[]
```

La función es pura: no lee la base de datos, no escribe y no llama a Gemini. El reloj entra por `now`. Las pruebas lo fijan en el 06/10/2026 a las 12:00 de Argentina (`2026-10-06T15:00:00.000Z`), así que la ventana va del 01/07/2026 al 06/10/2026 y el mes actual empieza el 01/10/2026. El archivo es idéntico en `dbd77ac` y en `c9a8906`.

## Grafo

CFG derivado del código. Las dos vistas conectadas, Clasificación y Detección, conservan los identificadores S0, S1 a S11, B1 a B3 y SR. Clasificación continúa en S7 cuando S1 es no; Detección parte de esa misma ejecución.

| Nodo | Línea | Código | Tipo |
|---|---|---|---|
| S0 | 48–50 | ventana de fechas y los dos acumuladores | entrada |
| S1 | 52 | `for (const t of transactions)` | decisión (bucle) |
| S2 | 53 | `t.type !== 'expense' \|\| !Number.isFinite(t.amountArs) \|\| t.amountArs <= 0` | decisión |
| S3 | 55 | `isCivilYmd(t.transaction_date)` | decisión |
| S4 | 56 | `Number.isNaN(instant.getTime())` | decisión |
| S5 | 57 | `!day \|\| day < startYmd \|\| day > todayYmd` | decisión |
| S6 | 59 | `day < currentMonthStartYmd` | decisión |
| B1 | 60 | suma el importe a la historia de la categoría | bloque |
| B2 | 62–68 | suma el importe al mes actual de la categoría | bloque |
| S7 | 73 | `for (const [id, category] of current)` | decisión (bucle) |
| S8 | 75 | `average > 0` | decisión |
| S9 | 76 | `ratio !== null` | decisión |
| S10 | 76 | `ratio >= 2` | decisión |
| S11 | 76 | `category.total > 5000` | decisión |
| B3 | 77–85 | agrega la anomalía | bloque |
| SR | 88 | devuelve las anomalías ordenadas por ratio | salida |

## Complejidad ciclomática

Sobre el grafo de las dos vistas, S1 a S11 son decisiones de dos salidas: hay 11 decisiones y V(G) = 11 + 1 = 12. El resultado coincide con la fórmula de McCabe V(G) = E − N + 2: con 26 aristas y 16 nodos da 26 − 16 + 2 = 12. Las condiciones compuestas de S2 y de S5 se cuentan como un nodo cada una, igual que en CFG 01; sus condiciones simples se informan aparte.

La unidad tiene como máximo 12 caminos linealmente independientes, pero sólo 11 se pueden ejecutar. S9 pregunta si `ratio` es `null`, y `ratio` es `null` exactamente cuando S8 es no; por eso «S8 sí, S9 no» y «S8 no, S9 sí» son imposibles. El camino que falta no se marca como ejecutado (10.5.11.9: «una condición imposible por precondiciones se justifica»).

Un conjunto básico ejecutable es:

1. camino base: ninguna transacción y ninguna categoría;
2. S2 sí;
3. S3 sí y S5 sí;
4. S3 no, S4 sí y S5 sí;
5. S3 no, S4 no y S5 sí;
6. S5 no y S6 sí;
7. S6 no, con S8 no y S11 no;
8. S6 no, con S8 no y S11 sí;
9. S6 sí y S6 no en la misma categoría, con S8 sí y S10 no;
10. lo mismo con S10 sí;
11. dos vueltas por S6 no en la misma categoría.

Se comprobó con los contadores de la corrida: cada camino de la lista agrega una dirección nueva (el rango de los vectores de aristas sube de 1 a 11) y ningún caso complementario lo lleva a 12.

## Tabla de caminos

Hoy es 06/10/2026 en todos los casos. Salvo indicación, los gastos son de la categoría `food` («Alimentos», 🍴). Cada importe se eligió para que la salida cambie si la decisión del camino falla.

| Caso | Entrada concreta | Camino | Esperado | Obtenido |
|---|---|---|---|---|
| C01 | lista vacía | S0 → S1 no → S7 no → SR | `[]` | aprobado |
| C02 | un ingreso de 99.999 del 06/10 | S0 → S1 sí → S2 sí → S1 no → S7 no → SR | `[]` | aprobado |
| C03 | gasto de 99.999 con fecha 01/11/2026 | S0 → S1 sí → S2 no → S3 sí → S5 sí → S1 no → S7 no → SR | `[]` | aprobado |
| C04 | gasto de 99.999 con fecha `invalid` | S0 → S1 sí → S2 no → S3 no → S4 sí → S5 sí → S1 no → S7 no → SR | `[]` | aprobado |
| C05 | gasto de 99.999 con instante `2026-10-07T03:00:00.000Z` (07/10 a las 00:00 de Argentina) | S0 → S1 sí → S2 no → S3 no → S4 no → S5 sí → S1 no → S7 no → SR | `[]` | aprobado |
| C06 | gasto de 99.999 del 01/09 | S0 → S1 sí → S2 no → S3 sí → S5 no → S6 sí → B1 → S1 no → S7 no → SR | `[]` | aprobado |
| C07 | gasto de 5.000 del 06/10 | S0 → S1 sí → S2 no → S3 sí → S5 no → S6 no → B2 → S1 no → S7 sí → S8 no → S9 no → S11 no → S7 no → SR | `[]` | aprobado |
| C08 | gasto de 5.000,01 del 06/10 | como C07 hasta S9 no; después S11 sí → B3 → S7 no → SR | una anomalía: `currentAmount` 5000,01; `historicalAvg` 0; `ratio` null; `extraAmount` 5000,01 | aprobado |
| C09 | gastos de 1.000 el 10/07, el 10/08 y el 10/09, y gasto de 1.999 del 06/10 | S0; tres vueltas S1 sí → S2 no → S3 sí → S5 no → S6 sí → B1 y una con S6 no → B2; S1 no → S7 sí → S8 sí → S9 sí → S10 no → S7 no → SR | `[]` | aprobado |
| C10 | los mismos tres gastos y uno de 2.000 del 06/10 | como C09 hasta S9 sí; después S10 sí → B3 → S7 no → SR | una anomalía: `currentAmount` 2000; `historicalAvg` 1000; `ratio` 2; `extraAmount` 1000 | aprobado |
| C11 | gastos de 3.000 del 06/10 y de 2.001 del 05/10 | S0; dos vueltas S1 sí → S2 no → S3 sí → S5 no → S6 no → B2; S1 no → S7 sí → S8 no → S9 no → S11 sí → B3 → S7 no → SR | una anomalía: `currentAmount` 5001; `ratio` null | aprobado |

C01 a C11 son el conjunto básico, en el orden de la lista anterior. C09 y C10 usan los valores del criterio de aceptación de RF11 (tres meses que suman 3.000, promedio 1.000; 2.000 alerta y 1.999 no); C07 y C08, los de categoría nueva (5.000 no alerta y 5.000,01 sí).

Casos complementarios:

| Caso | Entrada concreta | Camino | Esperado | Obtenido |
|---|---|---|---|---|
| C12 | categoría `a`: 3.000 del 01/09 y 6.000 del 06/10; `b`: 5.000,01 del 06/10; `c`: 7.000 del 06/10 | una vuelta por B1 y tres por B2; S7 tres veces: `a` por S10 sí, `b` y `c` por S11 sí | orden `b` (null), `c` (null), `a` (6) | aprobado |
| C13 | gasto de 6.000 del 06/10 con `category_id` null y sin `category` | igual a C08 | `uncategorized`, «Sin categoría», 🔁, `ratio` null, `extraAmount` 6000 | aprobado |
| C14 | 0 en `b`; en `a`: 6.000, NaN, Infinity y −9.000 del 06/10 y 99.999 del 30/06; 6.000 en `b` | S2 sí cuatro veces; S5 sí una vez; dos vueltas por B2; S7 dos veces por S11 sí | `a` con 6000 y `b` con 6000, en ese orden | aprobado |
| C15 | (a) 3.000 del 01/07 y 2.000 del 01/10; (b) 3.000 del 30/06 y 2.000 del 01/10 | (a) B1, B2 y S10 sí; (b) S5 sí, B2 y S11 no | (a) `historicalAvg` 1000 y `ratio` 2; (b) `[]` | aprobado |
| C16 | 30.000 del 01/09 y 19.990 del 06/10 | B1 y B2; S8 sí → S9 sí → S10 no | `[]` | aprobado |

## Condiciones simples y valores por defecto

| Decisión | Condición simple | Verdadera en | Falsa en |
|---|---|---|---|
| S2 | `t.type !== 'expense'` | C02 | C03 a C16 |
| S2 | `!Number.isFinite(t.amountArs)` | C14 (NaN e Infinity) | C03 a C16 |
| S2 | `t.amountArs <= 0` | C14 (0 y −9.000) | C03 a C16 |
| S5 | `!day` | C04 | C03 |
| S5 | `day < startYmd` | C14 y C15 (30/06) | C03, C15 (01/07) |
| S5 | `day > todayYmd` | C03 y C05 | C06 a C16 |

| Valor por defecto | Línea | Se usa en | No se usa en |
|---|---|---|---|
| `t.category_id \|\| 'uncategorized'` | 58 | C13 | el resto |
| `t.category?.name \|\| 'Sin categoría'` | 63 | C13 | el resto |
| `t.category?.icon \|\| '🔁'` | 64 | C13 | el resto |
| `historical.get(id) ?? 0` | 60 y 74 | C06 (primera suma), C07 (categoría sin historia) | C09 (segunda y tercera suma), C10 |
| `current.get(id) ?? {…}` | 62 | C07 (categoría nueva) | C11 (segundo gasto) |
| `b.ratio ?? 99` y `a.ratio ?? 99` | 88 | C12 (`b` y `c`) | C12 (`a`) |

`!day` es redundante: con el día vacío, `day < startYmd` ya es verdadero. No cambia el resultado y queda anotado como observación del código.

## Bucles

| Bucle | Cero vueltas | Una vuelta | Varias vueltas |
|---|---|---|---|
| S1, transacciones | C01 | C02 a C08, C13 | C09 a C12, C14 a C16 |
| S7, categorías con gasto actual | C01 a C06 | C07 a C11, C13, C15, C16 | C12 (tres), C14 (dos) |

## Cobertura medida

| Conjunto de pruebas | Aprobadas | Sentencias | Ramas | Funciones | Líneas |
|---|---|---|---|---|---|
| Las 8 que ya existen (`financial-anomalies.test.ts`) | 8/8 | 28/29 | 33/40 (82,5 %) | 2/3 | 26/26 |
| C01 a C11 | 11/11 | 28/29 | 33/40 (82,5 %) | 2/3 | 26/26 |
| C01 a C16 | 16/16 | 29/29 | 40/40 | 3/3 | 26/26 |
| Las 24 juntas | 24/24 | 29/29 | 40/40 | 3/3 | 26/26 |

La primera fila reproduce los números de 10.5.11.9. Recorrer los 11 caminos básicos no alcanza para el 100 % de las ramas que instrumenta V8, porque V8 cuenta también cada operando de `||` y de `??`. Lo que faltaba eran los tres valores por defecto de las líneas 58, 63 y 64 y la función de comparación de la línea 88, que sólo corre cuando hay dos anomalías o más; C12 y C13 los cubren.

Sentencias, ramas, condiciones y caminos se informan por separado. No se afirma cobertura de todos los caminos: con dos bucles son infinitos. La ruta `app/api/ai/anomalies/route.ts` sigue sin invocarse desde estas pruebas.

## Defectos sembrados

Para comprobar que los casos detectan errores y no sólo recorren el código, se cambió la unidad de a una decisión o un cálculo por vez y se corrieron los 16 casos. De 28 cambios, 27 hacen fallar al menos un caso. El que no falla quita `!day` de S5 y es equivalente al original, por lo dicho arriba.

| Cambio sembrado | Casos que fallan |
|---|---|
| S2 acepta lo que no es gasto | C02 |
| S2 acepta importes no finitos | C14 |
| S2 acepta el cero | C14 |
| S2 acepta negativos y cero | C14 |
| S3 ignora la fecha civil | C15 |
| S4 no detecta el instante inválido | C04 |
| S5 sin la condición de día vacío | ninguno (equivalente) |
| S5 sin el piso de la ventana | C14, C15 |
| S5 sin el tope de hoy | C03, C05 |
| S5 excluye el primer día de la ventana | C15 |
| S5 excluye el día de hoy | C08, C10, C11, C12, C13, C14 |
| S6 manda el primer día del mes a la historia | C15 |
| S8 toma promedio cero como historia | C07, C08, C11, C12, C13, C14, C15 |
| S10 con `ratio > 2` | C10, C15 |
| S10 con umbral 1,9 | C09, C16 |
| S11 con `total >= 5000` | C07 |
| S11 con umbral 5000,01 | C08, C12 |
| S9: con historia también alerta por monto | C16 |
| B1 no acumula la historia | C09, C10 |
| B2 no acumula el mes actual | C11 |
| Promedio sobre dos meses | C10, C12, C15 |
| Promedio sin valor por defecto | C08, C11, C13 |
| `extraAmount` sin restar el promedio | C10 |
| Orden invertido | C12 |
| Ratio desconocido ordena último | C12 |
| Otra clave para «sin categoría» | C13 |
| Otro nombre por defecto | C13 |
| Otro ícono por defecto | C13 |

## Cómo se obtuvo y cómo repetirlo

La columna «Obtenido» y la tabla de cobertura salen de una corrida del 16/12/2026 con Vitest 5.0.3, `@vitest/coverage-v8` 5.0.3 y Node 22.23.5 en Linux, sobre copias de `lib/financial-anomalies.ts`, `lib/transaction-date.ts` y `__tests__/financial-anomalies.test.ts` del commit `c9a8906`, con una configuración mínima equivalente a la del repositorio (entorno node, alias `@`, cobertura V8). No es una corrida dentro del repositorio completo. Para la tesis corresponde registrar la tuya, con runtime, versión y fecha como pide 10.5.11.1:

```bash
cp financial-anomalies.cfg02.test.ts __tests__/
npx vitest run __tests__/financial-anomalies.test.ts __tests__/financial-anomalies.cfg02.test.ts \
  --coverage --coverage.include=lib/financial-anomalies.ts
```

El resultado esperado es 24 pruebas aprobadas y 29/29, 40/40, 3/3 y 26/26.

## Qué cambia en la tesis

- 10.5.11.3: sumar esta subsección y las dos figuras de CFG 02.
- 10.5.11.8, fila RF11: sumar CFG 02 y `financial-anomalies.cfg02.test.ts` a la evidencia.
- 10.5.11.9: «La unidad académica seleccionada para caja blanca es el calendario real» pasa a nombrar las dos unidades; «28/29 sentencias y 33/40 ramas (82,5 %)» pasa a los números de tu corrida; fila nueva en la tabla de métricas para el helper de anomalías.
- 10.5.11.1, tabla de evidencia real: fila nueva con la corrida.
- Anexo C, filas test-1 a test-3: citar CFG 02 junto a CFG 01.
- Anexo E: sumar `CFG-02-Clasificacion` y `CFG-02-Deteccion` a las fuentes.
- CSV de casos: 16 filas, C01 a C16.

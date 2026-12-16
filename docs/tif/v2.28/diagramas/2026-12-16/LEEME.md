# Diagramas ZARIX · tanda del 16/12/2026

Contenido tomado de la tesis v2.45 (fichas y tablas de 10.5) y contrastado con el código de `jeffreydtz/zarix` en el commit `c9a8906` (el último de `main`). El archivo de la unidad de CFG 02 es idéntico en `dbd77ac`.

## Archivos

| Archivo (`.puml` y `.png`) | Qué es | Dónde va |
|---|---|---|
| `Fig08-UC-General` | Fig. 8 con Programador externo vinculado a CU-001, CU-003 y CU-004 | 10.5.2, reemplaza a la Fig. 8 |
| `Fig23-ROB-CU001-Registro` | Fig. 23 con el control ConvertirMoneda y la entidad Cotización | 10.5.7, reemplaza a la Fig. 23 |
| `Fig30-SEC-CU001-Crear` | Fig. 30 con las dos salidas de E01 | 10.5.8, reemplaza a la Fig. 30 |
| `Fig32-SEC-CU003-Dashboard` | Fig. 32 con `composeLiquidNetWorth` | 10.5.8, reemplaza a la Fig. 32 |
| `ROB-CU001-A12-BandejaWallet`, `SEC-CU001-A12-BandejaWallet` | CU-001 A12 | 10.5.7 y 10.5.8, figuras nuevas |
| `ROB-CU001-A13-McpRest`, `SEC-CU001-A13-McpRest` | CU-001 A13 | ídem |
| `ROB-CU002-A08-TokensAcceso`, `SEC-CU002-A08-TokensAcceso` | CU-002 A08 | ídem |
| `ROB-CU002-A09-Vault`, `SEC-CU002-A09-Vault` | CU-002 A09 | ídem |
| `ROB-CU003-A06-LecturaMcpRest`, `SEC-CU003-A06-LecturaMcpRest` | CU-003 A06 | ídem |
| `ROB-CU004-A05-ImportarPortafolio`, `SEC-CU004-A05-ImportarPortafolio` | CU-004 A05 | ídem |
| `CFG-02-Clasificacion`, `CFG-02-Deteccion` | Grafo de flujo de control de `calculateFinancialAnomalies`, en dos vistas | 10.5.11.3, después de las Figuras 46 y 47 |
| `CFG-02-Tabla-de-caminos.md` | Texto y tablas de CFG 02, con el formato de 10.5.11.3 | 10.5.11.3 |
| `financial-anomalies.cfg02.test.ts` | Los 16 casos de la tabla | `__tests__/` del repositorio |
| `ARQ-Componentes-Integraciones` | Componentes Next.js/API y proveedores externos reales (Supabase, Telegram, MCP/REST, Gemini, cron Vercel, Mercado Pago, cotizaciones y mercados) | Anexo E |
| `ER-CU001-Idempotencia-Auditoria` | Tablas del alta de movimiento con idempotencia (`transaction_requests`, `pending_inbox_items.idempotency_key`) y auditoría (`transaction_deletion_audit`, `integration_audit_log`) | Anexo E |

Cada `.puml` empieza con un comentario que dice de dónde sale cada elemento, qué función del código realiza cada control y qué pruebas del repositorio cubren el escenario.

Los fuentes de la tesis en el repositorio son Graphviz DOT (robustez, clases, casos de uso, CFG) y Mermaid (secuencias). Estos archivos reproducen ese aspecto en PlantUML. Los dos de CFG 02 usan `@startdot` porque el grafo es DOT, igual que CFG 01.

## Trazabilidad de los seis escenarios

| Escenario | Código | Pruebas que ya existen |
|---|---|---|
| CU-001 A12 | `app/api/ingest/wallet/route.ts`, `app/api/pending-inbox/**`, `lib/services/pending-inbox.ts` (`ingestWalletItem`, `listPendingItems`, `confirmPendingItem`, `discardPendingItem`) | `wallet-ingest-http-decimals`, `pending-confirm-atomic`, `registry-confirm-union` |
| CU-001 A13 | `app/api/v1/tools/[name]/route.ts`, `app/api/mcp/route.ts`, `lib/integrations/invoke-registry.ts`, `lib/ai/registry/execute.ts`, `pending-inbox` (`parkRegistryWrite`, `confirmPendingItem`, `confirmPendingItems`) | `mcp-rest-v1`, `park-full-payload`, `mcp-confirm-authenticated` |
| CU-002 A08 | `app/api/user/tokens/**`, `lib/services/personal-access-tokens.ts` | `personal-access-tokens`, `pat-user-scope` |
| CU-002 A09 | `app/api/user/integrations/route.ts`, `app/api/telegram/webhook/u/[secret]/route.ts`, `lib/secrets/user-secrets.ts` | `user-secrets-fail-closed`, `channel-secrets-routes` |
| CU-003 A06 | `app/api/v1/tools/route.ts`, `lib/ai/registry/execute.ts`, `lib/services/accounts.ts`, `lib/services/cotizaciones.ts` | `mcp-rest-v1`, `pat-user-scope` |
| CU-004 A05 | `app/api/import/investments/route.ts`, `lib/broker-import/iol-portfolio.ts`, `lib/services/investments.ts`, `lib/market-data/quote-refresh.ts`, `lib/market-data/cafci-client.ts` | `iol-import-route`, `fci-ars-usd-mep-paths`, `stale-mep-persistence` |

Las pruebas están en `__tests__/<nombre>.test.ts`. Sirven para completar los identificadores de prueba de RF17 a RF19 y de RF05 en la matriz de 10.5.11.8.

## Diferencias entre la tesis y el código

1. **E01 y E02 de CU-001 (Fig. 30).** La ruta rechaza con 400 y motivo. Las reglas que valida `TransactionsService.create` (cuotas fuera de 1 a 36, cuotas en un ingreso, cuentas iguales, cuenta inexistente o archivada) lanzan `Error` y no `ApiError`: si esos datos llegan al servidor, la respuesta es un 500 genérico y no «señala el campo».
2. **P13 no confirma por lote.** La pantalla confirma y descarta de a un ítem. El lote existe sólo por MCP o REST (`create_transactions` con `pendingIds`). La fila de P13 en la matriz de prototipos dice «confirmación por lote».
3. **A09 está en otra pantalla.** El formulario del token del bot y de la clave Gemini está en Configuración (`SettingsForm`, P06), no en Integraciones (P14). Quedó dibujado P14, como dice la ficha.
4. **A09.3 falla cerrado sin explicar.** `setUserSecret` lanza `Error`: el usuario ve un 500 genérico.
5. **A05 exige Premium.** `requirePremium` se agregó después de `dbd77ac` y la ficha no lo dice. Además, «MEP ejecutable» vale para guardar el precio: en pantalla el refresco estima con un MEP vencido y no lo guarda.
6. **A08 no rechaza permisos ni vencimientos inválidos.** Un permiso desconocido cae en `read`, un vencimiento inválido cae en un año y un nombre largo se recorta a 60 caracteres.
7. **A09 no tiene requisito funcional propio.** Ninguna fila de RF lo nombra en su columna de casos de uso; ADR10 lo ata a RF16 (cuya fila dice CU-002 A05) y a RNF03.

## Nombres para registrar en 10.5.7 y en el Anexo G.4

- Fronteras nuevas: **Ingest Wallet** (`POST /api/ingest/wallet`) y **MCP / REST v1** (`/api/mcp` y `/api/v1/tools`).
- Controles nuevos: **EjecutarHerramienta** (el «Registro» de la tabla de 10.5.9, con verbo), **ConsultarPAT** y **RevocarPAT** (los otros dos verbos de RF17), **GuardarSecreto** y **LeerSecreto** (reemplazan a «Vault», que es un sustantivo).
- ROB-CU001 suma **ConvertirMoneda** y **Cotización** (Fig. 23 corregida); G.4, fila ConvertirMoneda: figuras 23 y 25; 30.
- **TokenAcceso** sigue sin estar en el dominio (Figuras 9 a 13).
- Módulos que las secuencias usan y que no están en las figuras de clases (39 a 45): `user-secrets`, `invoke-registry`, `iol-portfolio`, `quote-refresh` y `cafci-client`. No se agregaron como participantes nuevos salvo `user-secrets`, que la tabla de 10.5.9 ya nombra; el resto se dibuja como mensaje de la entrada o del servicio que lo llama.
- La numeración de pasos (A12.1, A12.2, …) es de estas figuras: conviene copiarla a las tablas de escenarios de 10.5.3.

## Para volver a generar los PNG

```bash
java -jar plantuml.jar -tpng *.puml
```

Hecho con PlantUML 1.2024.7 y Graphviz 2.43. La tipografía es Arial; sin Arial instalada cambian apenas los anchos.

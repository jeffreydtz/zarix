<p align="center">
  <img src="public/logo-formats/logo.svg" alt="Zarix" width="120" height="120">
</p>

<h1 align="center">Zarix</h1>

<p align="center">
  <strong>Tu patrimonio real, con cotización, fecha y fuente.</strong><br>
  PWA de finanzas personales para Argentina.
</p>

<p align="center">
  <a href="https://zarix-phi.vercel.app">zarix-phi.vercel.app</a>
  ·
  <a href="https://t.me/zarixjdbot">@zarixjdbot</a>
</p>

<p align="center">
  <a href="https://github.com/jeffreydtz/zarix/actions/workflows/ci.yml"><img src="https://github.com/jeffreydtz/zarix/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/Next.js-15.5.28-black?logo=nextdotjs&logoColor=white" alt="Next.js">
  <img src="https://img.shields.io/badge/TypeScript-5.5-3178C6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/Supabase-Postgres-3FCF8E?logo=supabase&logoColor=white" alt="Supabase">
  <img src="https://img.shields.io/badge/Tailwind_CSS-3.4-06B6D4?logo=tailwindcss&logoColor=white" alt="Tailwind CSS">
  <a href="https://zarix-phi.vercel.app"><img src="https://img.shields.io/badge/Vercel-gru1-black?logo=vercel&logoColor=white" alt="Vercel"></a>
  <a href="https://t.me/zarixjdbot"><img src="https://img.shields.io/badge/Telegram-%40zarixjdbot-26A5E4?logo=telegram&logoColor=white" alt="Telegram"></a>
</p>

## Qué es y qué problema resuelve

En Argentina la plata está partida: pesos, dólares, blue / MEP / CCL, banco, Mercado Pago, tarjeta en cuotas e inversiones. Zarix junta movimientos, cuentas, presupuestos e inversiones en un solo panel y muestra el patrimonio con la cotización, la fecha y la fuente de cada importe. No custodia fondos ni da asesoramiento: es un libro de cuentas, no un banco ni un bróker.

## Funciones

| | Qué | Cómo |
| :---: | --- | --- |
| 🏠 | **Dashboard** | Patrimonio líquido, flujo del mes, últimos movimientos, tarjetas (cierre, cuotas, deuda) y rendimiento real frente a inflación, MEP, CCL y benchmarks. No recomienda inversiones. |
| 💸 | **Gastos y presupuestos** | Alta, edición y baja de gastos, ingresos y transferencias (ARS, USD, EUR). Presupuestos por categoría y mes, con aviso al umbral y al 100 %. |
| 📈 | **Inversiones** | Portafolio (acciones ARG, CEDEAR, USA, FCI, plazos, crypto) con P&L. Si falta la serie de comparación, esa métrica se muestra como no disponible. |
| 💱 | **Mercados** | Dólar (blue, oficial, MEP, CCL), crypto y cotizaciones de activos vía CriptoYa, DolarApi, CoinGecko y Yahoo Finance (Stooq como respaldo en algunos caminos de UI). |
| 💬 | **Bot de Telegram** | Texto, foto de ticket y nota de voz. Vinculación por código de un solo uso desde Configuración. Bot de producción: [@zarixjdbot](https://t.me/zarixjdbot). |
| 📄 | **Carga de resúmenes** | PDF o CSV del extracto o de la cuenta (`/api/ingest/statement`). También hay ingest por correo y por Wallet si están configurados. |
| 🔔 | **Alertas** | Crons de presupuesto y vencimientos; resúmenes semanal y mensual; recurrentes; snapshot de patrimonio; actualización de precios. |

También: cuentas (tarjetas bi-moneda), categorías, planes recurrentes, gastos compartidos por link (el invitado no necesita cuenta), análisis, importación/exportación, PWA instalable y cola local si se corta internet.

## Arquitectura

El navegador (PWA) y Telegram hablan con la misma app Next.js. Las páginas y las rutas `app/api/**` corren en Vercel (`gru1`). El estado vive en Supabase. Las cotizaciones salen de APIs externas y se persisten. Los crons pegan a `/api/cron/*` con `CRON_SECRET`.

La UI no decide saldos: valida formato y muestra. La lógica está en `lib/services/*`. El saldo de cada cuenta lo aplica el trigger SQL `update_account_balance` en la misma transacción del movimiento.

```mermaid
flowchart TB
  subgraph clientes ["Clientes"]
    PWA["Navegador / PWA"]
    TG["Telegram"]
  end

  subgraph nextjs ["Next.js en Vercel"]
    Pages["app/ páginas"]
    API["app/api"]
    Cron["Vercel Cron"]
  end

  subgraph datos ["Datos"]
    SB[("Supabase Postgres + Auth")]
  end

  subgraph externos ["Externos"]
    FX["CriptoYa, DolarApi, CoinGecko, Yahoo"]
  end

  PWA --> Pages
  PWA --> API
  TG --> API
  Cron --> API
  Pages --> SB
  API --> SB
  API --> FX
  Pages --> FX
```

## Stack

| Pieza | En el repo |
| --- | --- |
| Next.js 15.5.28 (App Router), React 18 | `app/`, `components/` |
| TypeScript 5.5, Tailwind CSS 3.4, Recharts, Framer Motion | UI, gráficos, motion |
| Supabase (Postgres + Auth + RLS) | `supabase/schema.sql`, `supabase/migrations/` |
| Vercel (región `gru1`) | hosting + crons en `vercel.json` |
| Telegraf | bot de Telegram |
| Zod | validación |
| Vitest + PGlite | tests unitarios y SQL aislados |
| Node.js ≥ 22 y < 25 | CI usa Node 22 |

<details>
<summary><strong>Carpetas</strong></summary>

```text
app/            páginas (App Router) y rutas API
components/     UI: dashboard, gastos, inversiones, landing, settings
lib/            dominio: auth, FX, cron, bot, cotizaciones
lib/services/   cuentas, movimientos, presupuestos, patrimonio, inversiones
lib/telegram/   webhook, handlers, alta de movimientos desde el bot
lib/ai/         interpretación de texto/foto/voz y tools del bot
middleware.ts   sesión Supabase y rutas privadas
supabase/       schema, migraciones, seed
__tests__/      Vitest (lógica monetaria, FX, rutas, bot)
scripts/        test:db (PGlite) y utilidades
public/         PWA: manifest, íconos, service worker
.github/        CI (GitHub Actions)
docs/           ADR, testing, material TIF
```

</details>

<details>
<summary><strong>Correrlo en local</strong></summary>

Requisitos: Node.js ≥ 22 y < 25, npm, un proyecto Supabase.

```bash
cp .env.example .env.local   # completar nombres; nunca commitear valores
npm install
npm run dev
```

Nombres de variables (ver [`.env.example`](./.env.example); no hay valores reales en el repo):

- **App:** `NEXT_PUBLIC_APP_URL`
- **Supabase (requeridas):** `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
- **Crons (requerida en prod):** `CRON_SECRET`
- **Telegram:** `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_MEDIA_TIMEOUT_MS`, `TELEGRAM_SEND_TIMEOUT_MS`, `TELEGRAM_ADMIN_CHAT_ID`
- **Gemini (opcional; el usuario puede cargar su propia key):** `GEMINI_API_KEY`, `GEMINI_MODEL_FULL`, `GEMINI_MODEL_LITE`, `GEMINI_MODEL_FALLBACK`, `GEMINI_TIMEOUT_MS`, `GEMINI_MEDIA_TIMEOUT_MS`
- **Mercado Pago:** `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `MP_API_BASE_URL`, `MP_SUBSCRIPTION_AMOUNT`, `MP_SUBSCRIPTION_CURRENCY`, `MP_SUBSCRIPTION_REASON`, `MP_SUBSCRIPTION_BACK_URL`, `MP_SUBSCRIPTION_PLANS_JSON`
- **Benchmarks (opcionales):** `BENCHMARK_PLAZO_FIJO_TNA`, `BENCHMARK_CAUCION_TNA`, `BENCHMARK_FCI_MM_TICKER`
- **Mercado / FX (opcionales, hay defaults en código):** `DOLARAPI_URL`, `CRIPTOYA_API_URL`, `COINGECKO_API_URL`, `EXCHANGE_RATE_CACHE_TTL`, `EXCHANGE_RATE_MAX_AGE_SECONDS`, `EXCHANGE_RATE_MARKET_MAX_AGE_SECONDS`, `MARKET_DATA_TIMEOUT_MS`
- **Solo desarrollo:** `ALLOW_DEV_LOGIN`, `DEV_LOGIN_SECRET`
- **Otras:** `COMPARE_USER_ID`, `SUPABASE_JWT_SECRET`, `ZARIX_SECRETS_MASTER_KEY`, `ZARIX_AUDIT_IP_PEPPER`, `INBOUND_EMAIL_WEBHOOK_SECRET`, `INBOUND_EMAIL_DOMAIN`, `ZARIX_MCP_OAUTH_ENABLED`, `ZARIX_OAUTH_ISSUER`

`NEXT_PUBLIC_*` va al bundle del navegador: no pongas secretos ahí. En producción, `NEXT_PUBLIC_APP_URL` tiene que ser `https://zarix-phi.vercel.app`; si falta, `/auth/callback` falla y los metadatos OG apuntan a localhost. Sin `CRON_SECRET`, `/api/cron/*` responde 401.

Webhook de Telegram (cuando la URL pública ya es real): `npm run telegram:webhook`.

</details>

## Scripts

```bash
npm run lint        # ESLint (next lint)
npm run typecheck   # tsc --noEmit
npm test            # Vitest
npm run test:db     # regresión SQL aislada (PGlite)
npm run build       # build de producción
```

También: `npm run dev`, `npm start`, `npm run test:coverage`, `npm run test:bot` (smoke manual del bot).

## Testing y CI

Estrategia **basada en riesgo** ([ADR 0005](docs/adr/0005-estrategia-testing-risk-based.md)): se prioriza la aritmética monetaria (saldos, conversión, waterfall bi-moneda, gastos compartidos) sobre una pirámide completa de UI. Los unitarios están en `__tests__/` (Vitest, dobles de Supabase). `test:db` corre el trigger de saldo y otras invariantes SQL contra PGlite.

GitHub Actions ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)), en cada push a `main` y en cada pull request, con Node 22:

1. `npm run lint`
2. `npm run typecheck`
3. `npm run test:coverage`
4. `npm run test:db`
5. `npm run build`

Un PR no se mergea con esos checks en rojo.

## Deploy

Hosting en **Vercel** (región `gru1`). `main` va a [https://zarix-phi.vercel.app](https://zarix-phi.vercel.app). Los crons están en `vercel.json` (UTC) y pegan a `/api/cron/*` con bearer `CRON_SECRET`. El esqueleto común (auth, cliente, errores, alerta al admin) está en `lib/cron/cron-job.ts`.

| Ruta | Cron |
| --- | --- |
| `/api/cron/weekly-summary` | `0 9 * * 1` |
| `/api/cron/monthly-summary` | `0 9 1 * *` |
| `/api/cron/recurring` | `0 8 * * *` |
| `/api/cron/maturity-alerts` | `0 9 * * *` |
| `/api/cron/update-prices` | `0 10 * * *` |
| `/api/cron/net-worth-snapshot` | `30 10 * * *` |
| `/api/cron/subscription-grace` | `15 7 * * *` |
| `/api/cron/budget-alerts` | `30 10 * * *` |
| `/api/cron/rate-limit-purge` | `20 7 * * *` |

/** Thesis 6.5.1: Free 3 active accounts; Premium 20. OCR/IA cupos apply on Premium. */
export const PLAN_LIMITS = {
  free: { accounts: 3, ocr: 0, ai: 0 },
  premium: { accounts: 20, ocr: 20, ai: 40 },
} as const;
export type PlanName = keyof typeof PLAN_LIMITS;
export type MeteredFeature = 'ocr' | 'ai';
export interface PlanState {
  status: string;
  current_period_end: string | null;
  grace_period_end: string | null;
}

function future(value: string | null, now: Date): boolean {
  return value !== null && Number.isFinite(Date.parse(value)) && Date.parse(value) > now.getTime();
}

/**
 * Grandfathering: ACTIVE / GRACE_PERIOD keep Premium even without a paid period.
 * New signups are CANCELED with no period, so they resolve as Free.
 * A canceled renewal keeps already-paid Premium until current_period_end.
 */
export function effectivePlan(state: PlanState | null, now = new Date()): PlanName {
  if (!state) return 'free';
  if (state.status === 'ACTIVE' || state.status === 'GRACE_PERIOD') return 'premium';
  if (state.status === 'CANCELED' && future(state.current_period_end, now)) {
    return 'premium';
  }
  return 'free';
}

export const PLAN_ERROR_MESSAGES: Readonly<Record<string, { status: number; message: string }>> = {
  plan_account_limit: {
    status: 403,
    message:
      'Alcanzaste el límite de cuentas activas de tu plan (3 en Free, 20 en Premium). Archivá una cuenta o pasate a Premium.',
  },
  plan_premium_required: {
    status: 403,
    message: 'Esta función es de Premium. Pasate a Premium para usarla.',
  },
  plan_quota_exhausted: {
    status: 429,
    message: 'Alcanzaste el cupo de esta función para tu ciclo. Se renueva con el próximo período abonado.',
  },
  plan_request_in_progress: { status: 409, message: 'Esta solicitud ya está en proceso. Esperá antes de reintentar.' },
  plan_invalid_selection: { status: 400, message: 'La solicitud no corresponde a tu usuario.' },
  plan_request_conflict: { status: 409, message: 'La clave de esta solicitud ya se usó con otro contenido.' },
};

export function planError(error: unknown) {
  const message = typeof error === 'object' && error !== null && 'message' in error ? String(error.message) : '';
  if (PLAN_ERROR_MESSAGES[message]) return PLAN_ERROR_MESSAGES[message];
  for (const [key, value] of Object.entries(PLAN_ERROR_MESSAGES)) {
    if (message.includes(key)) return value;
  }
  return undefined;
}

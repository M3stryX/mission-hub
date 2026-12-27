/**
 * Contrat v3.5 — revue indépendante (`review_report`).
 *
 * Schémas Zod partagés REST/MCP et fonctions pures (configuration budget,
 * backoff exponentiel, calcul du coût réel, règles de périmètre §8.3).
 * Aucune dépendance à la base ici : testable unitairement.
 */
import * as z from 'zod/v4';

export const REVIEW_REPORT_SCHEMA_VERSION = 'review_report/v1';

export const REVIEW_MAX_VERDICTS_PER_REVISION = 3;
export const REVIEW_MAX_INCIDENTS_PER_REVISION = 3;
export const REVIEW_BACKOFF_BASE_SECONDS = 300;
export const REVIEW_BACKOFF_MAX_SECONDS = 3600;

export const DEFAULT_REVIEW_DAILY_BUDGET_USD = 5.0;
export const REVIEW_MAX_RESERVATION_USD = 0.6;

export const REVIEW_DAILY_BUDGET_ENV = 'MISSION_HUB_REVIEW_DAILY_BUDGET_USD';
export const REVIEW_MAX_RESERVATION_ENV = 'MISSION_HUB_REVIEW_MAX_RESERVATION_USD';

export const REVIEW_REPORT_USE = 'POST /api/v1/missions/:id/review-report';

/** Arrondi au millionième (NUMERIC(12,6)). */
export function round6(value: 
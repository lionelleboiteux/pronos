/**
 * POST /v1/predictions/batch — a whole gameweek's picks in one request.
 *
 * The single-prediction endpoint is rate-limited per IP (10/min), and the
 * frontend used to send one request per match, so saving one 10-match
 * gameweek spent the entire budget and a second league (or a retry) within
 * the minute got 429s. This endpoint charges the rate limiter ONCE per batch
 * and then runs every item through the exact same handler as
 * `POST /v1/predictions` — same kickoff lock, same upsert, same telemetry —
 * so there is no second implementation of the lock to drift (NFR-LOCK-01).
 *
 * Items are independent: a locked or unknown match is reported in its own
 * result row and never blocks the others, mirroring how the per-match calls
 * behaved when fired in parallel.
 */

import { z } from 'zod';
import { errorResponse, type ApiResponse } from './errors.ts';
import { handleSubmitPrediction, type SubmitDeps } from './submitPrediction.ts';

/** Largest gameweek in the five supported leagues is 10 matches; leave headroom for double gameweeks. */
export const MAX_BATCH_PREDICTIONS = 20;

export type SubmitBatchRequest = {
  league_id: string;
  pseudo: string;
  predictions: Array<{
    game_id: string;
    predicted_home_score: number;
    predicted_away_score: number;
  }>;
  client_ip: string;
};

const BatchBody = z.object({
  league_id: z.uuid(),
  pseudo: z.string().min(1).max(60),
  predictions: z
    .array(
      z.object({
        game_id: z.uuid(),
        predicted_home_score: z.int().min(0).max(99),
        predicted_away_score: z.int().min(0).max(99),
      }),
    )
    .min(1)
    .max(MAX_BATCH_PREDICTIONS),
});

export async function handleSubmitPredictionsBatch(
  req: SubmitBatchRequest,
  deps: SubmitDeps,
): Promise<ApiResponse> {
  const { allowed, limit } = deps.rateLimiter.check(req.client_ip, deps.now());
  if (!allowed) {
    return errorResponse(429, 'CONFLICT', 'Too many prediction submissions from this address.', {
      limit_per_minute: limit,
    });
  }

  const parsed = BatchBody.safeParse(req);
  if (!parsed.success) {
    return errorResponse(400, 'VALIDATION_FAILED', 'Request failed validation.', {
      fields: parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message })),
    });
  }

  // Already charged above; the per-item handler must not charge again.
  const itemDeps: SubmitDeps = {
    ...deps,
    rateLimiter: { check: () => ({ allowed: true, limit }) },
  };

  const results: Array<Record<string, unknown>> = [];
  for (const item of parsed.data.predictions) {
    const res = await handleSubmitPrediction(
      {
        league_id: parsed.data.league_id,
        pseudo: parsed.data.pseudo,
        game_id: item.game_id,
        predicted_home_score: item.predicted_home_score,
        predicted_away_score: item.predicted_away_score,
        client_ip: req.client_ip,
      },
      itemDeps,
    );
    if (res.status === 200) {
      results.push({ game_id: item.game_id, status: 'saved' });
    } else {
      const err = (res.body as { error?: { code?: string; message?: string } }).error;
      results.push({
        game_id: item.game_id,
        status: res.status === 409 ? 'locked' : 'error',
        error_code: err?.code ?? 'UNEXPECTED',
        message: err?.message ?? 'Prediction could not be saved.',
      });
    }
  }

  return {
    status: 200,
    body: {
      league_id: parsed.data.league_id,
      pseudo: parsed.data.pseudo,
      saved_count: results.filter((r) => r.status === 'saved').length,
      results,
    },
  };
}

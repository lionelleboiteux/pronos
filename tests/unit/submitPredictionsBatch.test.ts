import { describe, it, expect } from 'vitest';
import { handleSubmitPredictionsBatch } from '../../src/api/submitPredictionsBatch.ts';
import { buildSubmitDeps, fakeRateLimiter } from '../support/fakes.js';
import { GAME_ASM_LOSC, LEAGUE_LIGUE_1, gameRecord, t } from '../support/fixtures.js';

const NOW = t('2026-08-09T09:12:03Z');
const OPEN = gameRecord({ starts_at: t('2026-08-10T19:00:00Z') });
const OTHER_GAME = '4d4d4d4d-0000-4a2b-9c3d-888888888888';

const body = (predictions: Array<{ game_id: string }>) => ({
  league_id: LEAGUE_LIGUE_1,
  pseudo: 'Lio_92',
  client_ip: '203.0.113.7',
  predictions: predictions.map((p) => ({ ...p, predicted_home_score: 2, predicted_away_score: 1 })),
});

describe('POST /v1/predictions/batch', () => {
  it('saves every item and spends one rate-limit hit, not one per match', async () => {
    const { deps, upserts } = buildSubmitDeps(OPEN, { now: NOW });
    let hits = 0;
    deps.rateLimiter = { check: () => ({ allowed: ++hits <= 10, limit: 10 }) };

    const res = await handleSubmitPredictionsBatch(body([{ game_id: GAME_ASM_LOSC }]), deps as never);

    expect(res.status).toBe(200);
    expect((res.body as any).saved_count).toBe(1);
    expect(upserts).toHaveLength(1);
    expect(hits).toBe(1);
  });

  it('a locked match is reported on its own row and does not block the others', async () => {
    const locked = gameRecord({ starts_at: t('2026-08-09T09:00:00Z') });
    const { deps } = buildSubmitDeps(locked, { now: NOW });

    const res = await handleSubmitPredictionsBatch(body([{ game_id: GAME_ASM_LOSC }, { game_id: OTHER_GAME }]), deps as never);

    expect(res.status).toBe(200);
    expect((res.body as any).results.map((r: any) => r.status)).toEqual(['locked', 'error']);
    expect((res.body as any).saved_count).toBe(0);
  });

  it('429s the whole batch when the caller is over the limit, saving nothing', async () => {
    const { deps, upserts } = buildSubmitDeps(OPEN, { now: NOW, rateLimit: 0 });
    deps.rateLimiter = fakeRateLimiter(0);

    const res = await handleSubmitPredictionsBatch(body([{ game_id: GAME_ASM_LOSC }]), deps as never);

    expect(res.status).toBe(429);
    expect(upserts).toHaveLength(0);
  });

  it('rejects an empty or oversized batch with 400', async () => {
    const { deps } = buildSubmitDeps(OPEN, { now: NOW });
    expect((await handleSubmitPredictionsBatch(body([]), deps as never)).status).toBe(400);
    const many = Array.from({ length: 21 }, () => ({ game_id: GAME_ASM_LOSC }));
    expect((await handleSubmitPredictionsBatch(body(many), deps as never)).status).toBe(400);
  });
});

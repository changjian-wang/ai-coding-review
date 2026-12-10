import { describe, expect, it } from 'vitest';
import { fixtures } from './fixtures';
import { replay } from './replay';
import { evaluateOffline, inspectApplicability, runOfflineCase, scoreCase } from './runner';

function fixture(id: string) {
  const item = fixtures.find((entry) => entry.id === id);
  if (!item) throw new Error(`Unknown fixture: ${id}`);
  return item;
}

describe('offline evaluation of the reusable business review engine', () => {
  it('separates evidence discovery, refutation, required questions, and incomplete coverage', async () => {
    const report = await evaluateOffline();
    expect(report.regressions).toEqual([]);
    expect(report.summary).toMatchObject({
      expectedDefects: 4, diffHits: 3, chainHits: 4, confirmedHits: 4, falseConfirmations: 0, unresolved: 1, partiallyReviewed: 1,
    });
    const protectedCase = report.cases.find(({ id }) => id === 'billing-upstream-guard');
    expect(protectedCase?.findings[0]).toMatchObject({
      status: 'dismissed', counterEvidence: expect.arrayContaining([expect.objectContaining({ path: 'billing/on-renewal.ts' })]),
    });
    const missingCaller = report.cases.find(({ id }) => id === 'billing-missing-caller');
    expect(missingCaller?.findings[0]).toMatchObject({ status: 'unresolved', critical: { dependsOn: '同一账单只扣费一次' } });
    expect(missingCaller?.blockers.length).toBeGreaterThan(0);
    const unreadable = report.cases.find(({ id }) => id === 'unreadable-change');
    expect(unreadable).toMatchObject({ status: 'partial', covered: 1, scopeSides: 2 });
  });

  it('does not infer a distributed business path from unrelated deployments or skip checks on unknown topology', () => {
    const { input } = fixture('retry-order-lost');
    expect(inspectApplicability({
      ...input, deployment: { source: 'fixture:separate-apps', workloads: ['api', 'worker'], internalEdges: [], scope: {} },
    }).topology).toBe('separate-workloads');
    const unknown = inspectApplicability({ ...input, deployment: null });
    expect(unknown.rules.find(({ id }) => id === 'queue-handoff')?.state).toBe('unknown');
    expect(inspectApplicability(fixture('copy-only').input).rules.find(({ id }) => id === 'queue-handoff')?.state).toBe('not-applicable');
  });

  it('pinpoints missing evidence, attention failures and invalid adjudication without exposing label IDs', async () => {
    const { id, input, truth } = fixture('retry-order-lost');
    const inaccessible = await runOfflineCase(id, { ...input, unreadableHead: ['worker/retry.ts'] });
    expect(scoreCase(inaccessible, truth).misses).toEqual([{ root: 'queue-handoff', stage: 'evidence' }]);
    const missed = await runOfflineCase(id, input, (phase, payload, rules) => {
      expect(JSON.stringify(payload)).not.toContain(id);
      if (phase === 'global') return { summary: '人为注入的漏报', candidates: [], requests: [] };
      return replay(phase, payload, rules);
    });
    expect(scoreCase(missed, truth).misses).toEqual([{ root: 'queue-handoff', stage: 'discovery' }]);
    const invalid = await runOfflineCase(id, input, (phase, payload, rules) =>
      phase === 'verify' ? { decisions: [] } : replay(phase, payload, rules));
    expect(invalid.run.status).toBe('partial');
    expect(scoreCase(invalid, truth).misses).toEqual([{ root: 'queue-handoff', stage: 'verification' }]);
    expect(scoreCase(invalid, truth).final.hits).toBe(0);
  });

  it('does not award a hit for the expected root label without the decisive evidence', async () => {
    const { id, input, truth } = fixture('billing-replay');
    const observation = await runOfflineCase(id, input);
    observation.run.findings[0].evidence = observation.run.findings[0].evidence.filter((ref) => ref.path !== 'billing/on-renewal.ts');
    const score = scoreCase(observation, truth);
    expect(score.final).toEqual({ hits: 0, extra: 1 });
    expect(score.misses).toEqual([{ root: 'payment-replay', stage: 'verification' }]);
  });
});

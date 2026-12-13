// Golden protocol fixture contract tests executed directly against the
// extension's production runtime validators (doc 21 §9), preventing wire-shape
// drift between Go HTTP DTOs and extension/src/core/protocol.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseReconciliationEnvelope,
  parseServerSnapshot,
  parseServerSnapshotPage,
  parseSteps,
  parseSyncResponse,
} from './validate';
import { isProtocolErrorCode } from './types';

const fixtureDir = path.resolve(
  fileURLToPath(new URL('.', import.meta.url)),
  '../../../../fixtures/protocol',
);

function golden(name: string): unknown {
  return JSON.parse(readFileSync(path.join(fixtureDir, name), 'utf8'));
}

describe('extension protocol validators against Go golden fixtures', () => {
  it('validates sync-response-v1.json', () => {
    const resp = parseSyncResponse(golden('sync-response-v1.json'));
    expect(resp.protocol_version).toBe(1);
    expect(resp.server_revision).toBe(130);
    expect(resp.changes).toHaveLength(2);
    expect(resp.operation_results[0]!.status).toBe('APPLIED');
  });

  it('validates sync-response-empty-v1.json with iterable arrays', () => {
    const resp = parseSyncResponse(golden('sync-response-empty-v1.json'));
    expect(resp.operation_results).toEqual([]);
    expect(resp.changes).toEqual([]);
  });

  it('recognizes error-epoch-mismatch.json as a protocol error code', () => {
    const body = golden('error-epoch-mismatch.json') as { error: { code: string } };
    expect(isProtocolErrorCode(body.error.code)).toBe(true);
    expect(body.error.code).toBe('EPOCH_MISMATCH');
  });

  it('validates reconciliation snapshot and paged node fixtures', () => {
    const snap = parseServerSnapshot(golden('reconcile-server-snapshot-v1.json'));
    expect(snap.snapshot_id).toBe('0198c0de-7000-7000-8000-000000000100');
    expect(snap.node_count).toBe(4);

    const page = parseServerSnapshotPage(golden('reconcile-snapshot-nodes-v1.json'));
    expect(page.total).toBe(4);
    expect(page.nodes).toHaveLength(2);
    expect(page.next_cursor).toBe('2');
  });

  it('validates planned, steps, and completed reconciliation fixtures', () => {
    const planned = parseReconciliationEnvelope(golden('reconcile-session-planned-v1.json'));
    expect(planned.session.state).toBe('waiting_user');
    expect(planned.issues).toHaveLength(1);
    expect(planned.plan!.stats.creates).toBe(1);
    expect(planned.plan!.warnings).toEqual([]);

    const steps = parseSteps(golden('reconcile-steps-v1.json'));
    expect(steps.steps.map((s) => s.kind)).toEqual(['assign_identity', 'create']);

    const done = parseReconciliationEnvelope(golden('reconcile-session-completed-v1.json'));
    expect(done.session.commit_revision).toBe(121);
    expect(done.issues).toEqual([]);
    expect(done.binding!.state).toBe('active');
  });
});

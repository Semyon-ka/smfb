import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Outbox } from '../dist/platform/outbox.js';
import { transaction } from '../dist/database/transaction.js';
import { fixture, enqueue, context, definitions, kind, row, expire } from './outbox-fixture.mjs';
import { assign, assignment, command, tenantId, otherTenant, staffId, itemId } from './access-fixture.mjs';

test('outbox: command fact and reference-only job commit together; replay does not enqueue twice', t => {
  const f = fixture(t), first = enqueue(f);
  assert.equal(first.result.outcome, 'applied');
  const job = row(f.db, first.cmd.commandId);
  assert.equal(job.state, 'queued');
  assert.equal(job.object_version, 2);
  assert.equal(job.actor_id, staffId);
  assert.equal(job.assignment_id, f.assignmentId);
  assert.equal(job.assignment_version, 1);
  assert.equal(enqueue(f, { command: first.cmd }).result.outcome, 'applied');
  assert.equal(f.db.prepare('SELECT count(*) n FROM outbox_jobs').get().n, 1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM outbox_events').get().n, 1);
  assert.ok(!JSON.stringify(job).includes('synthetic queued edit'));
});

test('outbox: business failure, projection failure and orphan source receipt roll back the job', t => {
  const f = fixture(t);
  assert.throws(() => enqueue(f, { afterEnqueue() { throw Error('synthetic failure'); } }));
  assert.throws(() => enqueue(f, { project() { throw Error('synthetic projection failure'); } }));
  assert.equal(f.db.prepare('SELECT count(*) n FROM outbox_jobs').get().n, 0);
  assert.equal(f.db.prepare('SELECT version FROM policy_test_items WHERE tenant_id=? AND id=?').get(tenantId, itemId).version, 1);
  const actor = { ...context, actorId: staffId }, cmd = command('stock.test.edit', itemId, 0, {});
  assert.throws(() => f.outbox.enqueue(actor, cmd, kind, 'synthetic-route-v1'));
  assert.throws(() => transaction(f.db, () => f.outbox.enqueue(actor, cmd, kind, 'synthetic-route-v1')), /FOREIGN KEY constraint failed/);
  assert.equal(f.db.prepare('SELECT count(*) n FROM outbox_jobs').get().n, 0);
});

test('outbox: scoped claims and an empty handler registry fail closed', t => {
  const f = fixture(t), { cmd } = enqueue(f);
  assert.equal(new Outbox(f.db, { ...context, locationId: 'store-2' }, definitions).claim(randomUUID()), null);
  assert.equal(new Outbox(f.db, { ...context, tenantId: otherTenant }, definitions).claim(randomUUID()), null);
  const empty = new Outbox(f.db, context);
  const lease = empty.claim(randomUUID());
  assert.equal(empty.admit(lease), null);
  assert.equal(row(f.db, cmd.commandId).state, 'blocked');
  assert.equal(f.outbox.claim(randomUUID()), null);
});

test('outbox: expired preparation can be reclaimed, stale owner and repeated admission cannot dispatch', t => {
  const f = fixture(t), { cmd } = enqueue(f), first = f.outbox.claim(randomUUID());
  assert.equal(f.outbox.claim(randomUUID()), null);
  expire(f.db, cmd.commandId);
  const second = f.outbox.claim(randomUUID());
  assert.equal(second.generation, first.generation + 1);
  assert.equal(f.outbox.admit(first), null);
  const admission = f.outbox.admit(second);
  assert.equal(admission.attempt, 1);
  assert.equal(f.outbox.admit(second), null);
  assert.equal(row(f.db, cmd.commandId).state, 'sending');
});

test('outbox: revoke then restore cannot resurrect previously queued intent', t => {
  const f = fixture(t), { cmd } = enqueue(f);
  assign(f.db, f.sessions.admin, assignment(staffId, 'florist', [], ['stock.correct']), f.assignmentId, 1);
  assign(f.db, f.sessions.admin, assignment(staffId), f.assignmentId, 2);
  assert.equal(f.outbox.admit(f.outbox.claim(randomUUID())), null);
  assert.equal(row(f.db, cmd.commandId).state, 'blocked');
  assert.equal(f.outbox.claim(randomUUID()), null);
});

test('outbox: admission expiry becomes unknown, never retry; late confirmed acknowledgement resolves same attempt', t => {
  const f = fixture(t), { cmd } = enqueue(f), attempt = f.outbox.admit(f.outbox.claim(randomUUID()));
  expire(f.db, cmd.commandId);
  assert.equal(f.outbox.claim(randomUUID()), null);
  assert.equal(row(f.db, cmd.commandId).state, 'unknown');
  assert.equal(f.outbox.settle(attempt, { outcome: 'accepted', externalRef: 'synthetic-ack-1' }), 'accepted');
  assert.equal(f.outbox.settle(attempt, { outcome: 'accepted', externalRef: 'synthetic-ack-1' }), 'accepted');
  assert.equal(f.outbox.settle(attempt, { outcome: 'accepted', externalRef: 'different-ack' }), null);
  assert.equal(f.outbox.claim(randomUUID()), null);
});

test('outbox: only proven no-effect retries back off, bounded attempts reach dead letter', t => {
  const f = fixture(t), { cmd } = enqueue(f);
  for (let n = 1; n <= 3; n++) {
    const attempt = f.outbox.admit(f.outbox.claim(randomUUID())), started = Date.now();
    assert.equal(attempt.attempt, n);
    assert.equal(f.outbox.settle(attempt, { outcome: 'not_sent_retryable' }), n < 3 ? 'retry_wait' : 'dead_letter');
    assert.equal(f.outbox.claim(randomUUID()), null);
    if (n < 3) {
      assert.ok(row(f.db, cmd.commandId).available_at >= started + 1000);
      f.db.prepare('UPDATE outbox_jobs SET available_at=1 WHERE tenant_id=? AND id=?').run(tenantId, cmd.commandId);
    }
  }
});

test('outbox: history is append-only even with recursive triggers off', t => {
  const f = fixture(t), { cmd } = enqueue(f);
  f.outbox.admit(f.outbox.claim(randomUUID()));
  f.db.pragma('recursive_triggers=OFF');
  assert.throws(() => f.db.prepare('DELETE FROM outbox_events WHERE job_id=?').run(cmd.commandId));
  assert.throws(() => f.db.prepare("UPDATE outbox_events SET reason='changed'").run());
  assert.throws(() => f.db.exec('INSERT OR REPLACE INTO outbox_events SELECT * FROM outbox_events'));
  assert.equal(f.db.prepare('SELECT count(*) n FROM outbox_events WHERE job_id=?').get(cmd.commandId).n, 3);
});

test('outbox: mismatched receipt, invalid route and duplicate job in same transaction cannot commit', t => {
  const f = fixture(t);
  assert.throws(() => enqueue(f, { sourceCommand: cmd => ({ ...cmd, type: 'synthetic.wrong.source' }) }));
  assert.throws(() => enqueue(f, { routeRevision: 'unconfirmed-route-v2' }));
  assert.equal(f.db.prepare('SELECT count(*) n FROM outbox_jobs').get().n, 0);
  const cmd = command('stock.test.edit', itemId, 1, {});
  assert.throws(() => enqueue(f, { command: cmd, afterEnqueue() {
    f.outbox.enqueue({ ...context, actorId: staffId }, cmd, kind, 'synthetic-route-v1');
  } }));
  assert.equal(f.db.prepare('SELECT count(*) n FROM outbox_jobs').get().n, 0);
});

for (const change of ['object', 'route', 'account_epoch']) test(`outbox: changed ${change} blocks rather than sending under stale authorization`, t => {
  const f = fixture(t), { cmd } = enqueue(f);
  if (change === 'object') f.db.prepare('UPDATE policy_test_items SET version=version+1 WHERE tenant_id=? AND id=?').run(tenantId, itemId);
  if (change === 'account_epoch') f.db.prepare('UPDATE staff_accounts SET session_epoch=session_epoch+2 WHERE tenant_id=? AND id=?').run(tenantId, staffId);
  const service = change === 'route' ? new Outbox(f.db, context, [{ ...definitions[0], authorize: () => false }]) : f.outbox;
  assert.equal(service.admit(service.claim(randomUUID())), null);
  assert.equal(row(f.db, cmd.commandId).state, 'blocked');
});

test('outbox: failed history write rolls back admission and cannot grant permission', t => {
  const f = fixture(t), { cmd } = enqueue(f), lease = f.outbox.claim(randomUUID());
  f.db.exec("CREATE TEMP TRIGGER history_fault BEFORE INSERT ON outbox_events WHEN NEW.state='sending' BEGIN SELECT RAISE(ABORT,'SYNTHETIC_HISTORY_FAILURE'); END;");
  assert.throws(() => f.outbox.admit(lease), /SYNTHETIC_HISTORY_FAILURE/);
  assert.equal(row(f.db, cmd.commandId).state, 'leased');
  assert.equal(row(f.db, cmd.commandId).attempt, 0);
  f.db.exec('DROP TRIGGER history_fault');
  assert.equal(f.outbox.admit(lease).attempt, 1);
});

test('outbox: late/stale result cannot complete a new attempt; unknown never accepts retry evidence', t => {
  const f = fixture(t), { cmd } = enqueue(f), first = f.outbox.admit(f.outbox.claim(randomUUID()));
  f.outbox.settle(first, { outcome: 'not_sent_retryable' });
  f.db.prepare('UPDATE outbox_jobs SET available_at=1 WHERE id=?').run(cmd.commandId);
  const second = f.outbox.admit(f.outbox.claim(randomUUID()));
  assert.equal(f.outbox.settle(first, { outcome: 'accepted', externalRef: 'stale' }), null);
  assert.equal(f.outbox.settle(second, { outcome: 'unknown' }), 'unknown');
  assert.equal(f.outbox.settle(second, { outcome: 'not_sent_retryable' }), null);
  assert.throws(() => f.outbox.settle(second, { outcome: 'accepted', externalRef: '', body: 'untrusted' }));
  assert.equal(f.outbox.claim(randomUUID()), null);
});

test('outbox: invalid/async policies are rejected, accidental thenable rolls back instead of admitting', async t => {
  const f = fixture(t), { cmd } = enqueue(f), lease = f.outbox.claim(randomUUID());
  assert.throws(() => new Outbox(f.db, context, [{ ...definitions[0], permissions: [] }]));
  assert.throws(() => new Outbox(f.db, context, [{ ...definitions[0], authorize: async () => true }]));
  const invalid = new Outbox(f.db, context, [{ ...definitions[0], authorize: () => Promise.reject(Error('synthetic')) }]);
  assert.throws(() => invalid.admit(lease), /INTERNAL_ERROR/);
  await Promise.resolve();
  assert.equal(row(f.db, cmd.commandId).state, 'leased');
  assert.throws(() => f.outbox.claim('not-a-worker-uuid'));
  assert.equal(f.outbox.admit({ ...lease, tenantId: otherTenant }), null);
});

test('outbox: authorization cannot extend a preparation lease that expired during its DB checks', t => {
  const f = fixture(t), { cmd } = enqueue(f), lease = f.outbox.claim(randomUUID());
  const deadline = Date.now() + 500; let enteredAt = null, finishedAt = null;
  f.db.prepare('UPDATE outbox_jobs SET lease_until=? WHERE id=?').run(deadline, cmd.commandId);
  const slow = new Outbox(f.db, context, [{ ...definitions[0], authorize(...args) {
    enteredAt = Date.now();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, deadline - Date.now() + 25));
    finishedAt = Date.now();
    return definitions[0].authorize(...args);
  } }]);
  assert.equal(slow.admit(lease), null);
  assert.ok(enteredAt !== null && enteredAt < deadline);
  assert.ok(finishedAt > deadline);
  assert.equal(row(f.db, cmd.commandId).attempt, 0);
});

test('outbox: proven no-effect before recovery may retry; unknown after recovery may not', t => {
  const f = fixture(t), { cmd } = enqueue(f), first = f.outbox.admit(f.outbox.claim(randomUUID()));
  expire(f.db, cmd.commandId);
  assert.equal(f.outbox.settle(first, { outcome: 'not_sent_retryable' }), 'retry_wait');
  f.db.prepare('UPDATE outbox_jobs SET available_at=1 WHERE id=?').run(cmd.commandId);
  const second = f.outbox.admit(f.outbox.claim(randomUUID()));
  expire(f.db, cmd.commandId);
  assert.equal(f.outbox.claim(randomUUID()), null);
  assert.equal(f.outbox.settle(second, { outcome: 'not_sent_retryable' }), null);
  assert.equal(row(f.db, cmd.commandId).state, 'unknown');
});

test('outbox: definite permanent rejection reaches dead letter without retry', t => {
  const f = fixture(t); enqueue(f);
  const attempt = f.outbox.admit(f.outbox.claim(randomUUID()));
  assert.equal(f.outbox.settle(attempt, { outcome: 'not_sent_permanent' }), 'dead_letter');
  assert.equal(f.outbox.claim(randomUUID()), null);
});

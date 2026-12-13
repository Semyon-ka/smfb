import type {Database} from 'better-sqlite3';
import {requireTransaction} from '../../access/policy.js';

export function enqueueContactRecoveryMarker(db: Database, scope: {tenantId:string;locationId:string},
  orderId: string, recipientVersion: number, kind: 'deleted'|'revoked' = 'deleted') {
  requireTransaction(db);
  db.prepare(`INSERT INTO recipient_contact_recovery_markers(sequence,tenant_id,location_id,order_id,recipient_version,kind)
    SELECT (SELECT COALESCE(MAX(sequence),0)+1 FROM recipient_contact_recovery_markers
      WHERE tenant_id=@tenantId AND location_id=@locationId),@tenantId,@locationId,@orderId,@recipientVersion,@kind
    WHERE NOT EXISTS (SELECT 1
    FROM recipient_contact_recovery_markers WHERE tenant_id=@tenantId AND location_id=@locationId
      AND order_id=@orderId AND recipient_version=@recipientVersion)`)
    .run({tenantId:scope.tenantId,locationId:scope.locationId,orderId,recipientVersion,kind});
}

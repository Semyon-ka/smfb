import {enqueueContactRecoveryMarker} from './contact-marker.js';
import type {Database} from 'better-sqlite3';
import {transaction} from '../../database/transaction.js';
import type {CommandContext} from '../../platform/commands.js';

// Only a trusted maintenance caller supplies scope and clock. No phone enters the result.
export function expireRecipientContacts(db: Database,
  {tenantId,locationId}: Pick<CommandContext,'tenantId'|'locationId'>, now = Date.now()): number {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('INVALID_CONTACT_EXPIRY_CLOCK');
  return transaction(db, () => {
    const rows=db.prepare(`DELETE FROM order_recipient_contacts
    WHERE tenant_id=@tenantId AND location_id=@locationId AND expires_at<=@now
      AND (order_id,recipient_version) IN (
        SELECT order_id,recipient_version FROM order_recipient_contacts
        WHERE tenant_id=@tenantId AND location_id=@locationId AND expires_at<=@now
        ORDER BY expires_at,order_id LIMIT 100
      ) RETURNING order_id,recipient_version`).all({tenantId,locationId,now}) as {order_id:string;recipient_version:number}[];
    for (const row of rows) enqueueContactRecoveryMarker(db,{tenantId,locationId},row.order_id,row.recipient_version);
    db.prepare(`UPDATE order_customer_contacts SET phone=NULL,expires_at=NULL
      WHERE tenant_id=@tenantId AND location_id=@locationId AND order_id IN (
        SELECT order_id FROM order_customer_contacts WHERE tenant_id=@tenantId AND location_id=@locationId
          AND expires_at<=@now ORDER BY expires_at,order_id LIMIT 100
      )`).run({tenantId,locationId,now});
    db.prepare(`UPDATE order_customer_phone_corrections SET phone=NULL,expires_at=NULL
      WHERE tenant_id=@tenantId AND location_id=@locationId AND order_id IN (
        SELECT order_id FROM order_customer_phone_corrections WHERE tenant_id=@tenantId AND location_id=@locationId
          AND expires_at<=@now ORDER BY expires_at,order_id LIMIT 100
      )`).run({tenantId,locationId,now});
    return rows.length;
  });
}

import {CommandError} from '../../platform/commands.js';
import type {CommandDefinition} from '../../platform/commands.js';
import {requirePermissions} from '../../access/policy.js';
import {exact} from '../../customers/schema.js';
import {customerContact,readCustomer} from '../../customers/store.js';
import {readOrder} from '../store.js';
import {readOrderCompleteness} from './requirements-store.js';
import {RECIPIENT_CONTACT_COMMAND} from './recipient-store.js';

export function finishCommand(now = Date.now, protectedContact = false): CommandDefinition {
 return Object.freeze({type:'order.finish',validate:payload=>exact(payload,[]),
 authorize(db,ctx,command){requirePermissions(db,ctx,['section.orders','orders.read','orders.write']);readOrder(db,ctx,command.objectId);return true;},
 read(db,ctx,command){return readOrder(db,ctx,command.objectId);},
 apply(db,ctx,command,current){
  if(!current||current.data.stage!=='draft')throw new CommandError('VALIDATION_ERROR');
  // Only a new effect revalidates current producer facts. Replay remains a historical receipt
  // after live authorization, even when CRM/contact/settings changed after the original commit.
  const at=now();
  const completeness=readOrderCompleteness(db,ctx,command.objectId,at,protectedContact);
  if(!completeness.checksComplete)
   throw new CommandError('VALIDATION_ERROR');
  const customer=readCustomer(db,ctx,current.data.customerId as string),phones=customer.data.phones as readonly string[];
  // Existing immutable revisions already contain raw/resolved recipient, requirements and applied
  // items/calculation. Exact protected references avoid duplicating them or repricing today's settings.
  const versions=db.prepare<{tenant:string;id:string;location:string},{recipient:number;recipientType:string;requirements:number;pricing:number}>(`SELECT
   r.version recipient,c.type recipientType,
   (SELECT max(version) FROM order_requirements_revisions WHERE tenant_id=@tenant AND order_id=@id) requirements,
   (SELECT max(version) FROM order_price_applications WHERE tenant_id=@tenant AND order_id=@id) pricing
   FROM order_recipient_revisions r JOIN commands c ON c.tenant_id=r.tenant_id AND c.command_id=r.command_id
   WHERE r.tenant_id=@tenant AND r.location_id=@location AND r.order_id=@id ORDER BY r.version DESC LIMIT 1`)
   .get({tenant:ctx.tenantId,location:ctx.locationId,id:command.objectId});
  if(!versions)throw new CommandError('INTERNAL_ERROR');
  const frozenCustomer={id:customer.data.id,version:customer.version,firstName:customer.data.firstName,lastName:customer.data.lastName,
   phones:protectedContact || versions.recipientType === RECIPIENT_CONTACT_COMMAND ? [] : phones,
   contactKind:phones.length?'phone':'telegram',telegramDialogIds:phones.length?[]:customerContact(db,ctx,customer.data.id as string).telegramDialogIds};
  const changed=db.prepare(`UPDATE orders SET version=version+1 WHERE tenant_id=? AND location_id=? AND id=? AND version=? AND stage='draft'`)
   .run(ctx.tenantId,ctx.locationId,command.objectId,command.expectedVersion);
  if(changed.changes!==1)throw new CommandError('INTERNAL_ERROR');
  db.prepare(`INSERT INTO order_finalizations(tenant_id,location_id,order_id,version,recipient_version,requirements_version,pricing_version,customer_snapshot,command_id,actor_id,occurred_at)
   VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,command.objectId,command.expectedVersion+1,
    versions.recipient,versions.requirements,versions.pricing,JSON.stringify(frozenCustomer),command.commandId,ctx.actorId,new Date(at).toISOString());
 },
 project(db,ctx,command,data){readOrder(db,ctx,command.objectId);return data;},
 } satisfies CommandDefinition);
}
export const finishCommands:Readonly<Record<string,CommandDefinition>>=Object.freeze({'order.finish':finishCommand()});

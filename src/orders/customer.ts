import {requirePermissions} from '../access/policy.js';
import {exact,isUuid} from '../customers/schema.js';
import {readCustomer} from '../customers/store.js';
import {CommandError} from '../platform/commands.js';
import type {CommandDefinition} from '../platform/commands.js';
import {readOrder} from './store.js';

const update:CommandDefinition=Object.freeze({type:'order.customer.update',
 validate:payload=>exact(payload,['customerId'])&&(payload.customerId===null||isUuid(payload.customerId)),
 authorize(db,ctx,command){
  requirePermissions(db,ctx,['section.orders','orders.read','orders.write']);readOrder(db,ctx,command.objectId);
  if(command.payload.customerId!==null)readCustomer(db,ctx,command.payload.customerId as string);
  return true;
 },
 read:(db,ctx,command)=>readOrder(db,ctx,command.objectId),
 apply(db,ctx,command,current){
  if(!current||current.data.stage!=='draft')throw new CommandError('VALIDATION_ERROR');
  const changed=db.prepare(`UPDATE orders SET customer_id=?,version=version+1
   WHERE tenant_id=? AND location_id=? AND id=? AND version=? AND stage='draft'`)
   .run(command.payload.customerId,ctx.tenantId,ctx.locationId,command.objectId,command.expectedVersion);
  if(changed.changes!==1)throw new CommandError('INTERNAL_ERROR');
  db.prepare(`INSERT INTO order_customer_revisions(tenant_id,location_id,order_id,version,previous_customer_id,customer_id,command_id,actor_id,occurred_at)
   VALUES(?,?,?,?,?,?,?,?,?)`).run(ctx.tenantId,ctx.locationId,command.objectId,command.expectedVersion+1,
    current.data.customerId,command.payload.customerId,command.commandId,ctx.actorId,new Date().toISOString());
 },
 // A replay remains historical; it cannot undo a later selection/cancellation or grant access.
 project(db,ctx,command,data){readOrder(db,ctx,command.objectId);return data;},
});
export const customerCommands:Readonly<Record<string,CommandDefinition>>=Object.freeze({'order.customer.update':update});

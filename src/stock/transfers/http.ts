import type { Database } from 'better-sqlite3';
import type { FastifyInstance } from 'fastify';
import { withSessionAccess } from '../../access/policy.js';
import { executeSessionCommand } from '../../access/sessions.js';
import { CommandError } from '../../platform/commands.js';
import type { DiagnosticSink } from '../../platform/logging.js';
import { dispatchLotPage, readTransfer, transferDiscrepancyList, transferHistory, transferList, transferOptions, transferCommands } from './store.js';
import { listTransferSurpluses, transferSurplusCommand } from './surplus.js';
import {readReadyTransfer,readyDispatchPage,readyTransferCommands,readyTransferHistory,readyTransferList} from './ready.js';
import {placedInstanceHistory,readOrderLocations,readPlacedInstance} from './instances.js';

export function installStockTransfers(api:FastifyInstance,db:Database,locationId:string,diagnosticSink?:DiagnosticSink):void{
  const afterVersion=(query:Record<string,unknown>):number=>{
    const after=query['after']??'0';if(Object.keys(query).some(k=>k!=='after')||typeof after!=='string'||!/^(0|[1-9][0-9]{0,15})$/.test(after)||!Number.isSafeInteger(Number(after)))throw new CommandError('VALIDATION_ERROR');return Number(after);
  };
  const afterId=(query:Record<string,unknown>):string=>{
    if(Object.keys(query).some(k=>k!=='after')||(query['after']!==undefined&&typeof query['after']!=='string'))throw new CommandError('VALIDATION_ERROR');return query['after'] as string|undefined??'';
  };
  api.get<{Querystring:Record<string,unknown>}>('/stock/transfers/bouquets',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>readyTransferList(db,ctx,afterId(request.query))));
  api.get<{ Querystring: Record<string, unknown> }>('/stock/transfers/bouquets/dispatch-options', request => {
    if (Object.keys(request.query).some(key => key !== 'search' && key !== 'after'))
      throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx =>
      readyDispatchPage(db, ctx, request.query.search ?? '', request.query.after ?? ''));
  });
  api.get<{Params:{id:string}}>('/stock/transfers/bouquets/:id',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readReadyTransfer(db,ctx,request.params.id));
  });
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/stock/transfers/bouquets/:id/history',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>readyTransferHistory(db,ctx,request.params.id,afterVersion(request.query))));
  api.get<{Params:{id:string}}>('/stock/transfers/instances/:id',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readPlacedInstance(db,ctx,request.params.id));
  });
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/stock/transfers/instances/:id/history',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>placedInstanceHistory(db,ctx,request.params.id,afterVersion(request.query))));
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/orders/:id/locations',request=>{
    const {view,...cursor}=request.query;
    if(view!==undefined&&view!=='placement')throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>
      readOrderLocations(db,ctx,request.params.id,afterId(cursor),view==='placement'));
  });
  api.get<{Querystring:{after?:string}}>('/stock/transfers',request=>{
    if(Object.keys(request.query).some(k=>k!=='after'))throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>transferList(db,ctx,request.query.after??''));
  });
  api.get<{ Querystring: Record<string, unknown> }>('/stock/transfers/dispatch-lots', request => {
    if (Object.keys(request.query).some(key => key !== 'search' && key !== 'after' && key !== 'ids'))
      throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db, request.session.sessionId, locationId, ctx =>
      dispatchLotPage(db, ctx, request.query.search ?? '', request.query.after ?? '', request.query.ids));
  });
  api.get('/stock/transfers/options',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>transferOptions(db,ctx));
  });
  api.get<{Querystring:Record<string,unknown>}>('/stock/transfers/discrepancies',request=>{
    if(Object.keys(request.query).some(k=>k!=='after'))throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>
      transferDiscrepancyList(db,ctx,request.query.after));
  });
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/stock/transfers/:id/surpluses',request=>
    withSessionAccess(db,request.session.sessionId,locationId,ctx=>
      listTransferSurpluses(db,ctx,request.params.id,afterId(request.query))));
  api.get<{Params:{id:string}}>('/stock/transfers/:id',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readTransfer(db,ctx,request.params.id));
  });
  api.get<{Params:{id:string};Querystring:{after?:string}}>('/stock/transfers/:id/history',request=>{
    const after=request.query.after??'0';if(Object.keys(request.query).some(k=>k!=='after')||!/^(0|[1-9][0-9]{0,15})$/.test(after))throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>transferHistory(db,ctx,request.params.id,Number(after)));
  });
  api.post('/stock/transfers/commands',(request,reply)=>{
    const type=(request.body as {type?:unknown}|null)?.type;
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    const definitions={...transferCommands,...readyTransferCommands,[transferSurplusCommand.type]:transferSurplusCommand};
    const definition=typeof type==='string'&&Object.hasOwn(definitions,type)?definitions[type]:undefined;
    if(!definition)throw new CommandError('VALIDATION_ERROR');
    const result=executeSessionCommand(db,request.session.sessionId,locationId,request.body,definition,{correlationId:request.id,...(diagnosticSink?{diagnosticSink}:{})});
    return reply.code(result.outcome==='version_conflict'?409:200).send(result);
  });
}

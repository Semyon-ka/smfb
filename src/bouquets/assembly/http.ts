import type {Database} from 'better-sqlite3';
import type {FastifyInstance} from 'fastify';
import {withSessionAccess} from '../../access/policy.js';
import {executeSessionCommand} from '../../access/sessions.js';
import {CommandError} from '../../platform/commands.js';
import type {DiagnosticSink} from '../../platform/logging.js';
import {returnBouquetFromCustomer} from './customer-return.js';
import {assemblyCommand,assemblyMaterialOptions,componentEditCommand,disassemblyCommand,markdownCommand,orderAssemblyCommand,previewAssembly,previewComponentEdit,previewOrderAssembly,readAssembly,readOrderAssemblies,readBouquetPriceNotices,storefrontAssemblies} from './store.js';

export function installAssembly(api:FastifyInstance,db:Database,locationId:string,diagnosticSink?:DiagnosticSink):void{
  api.get<{Querystring:Record<string,unknown>}>('/bouquets/assembly/storefront',request=>{
    if(Object.keys(request.query).some(key=>key!=='after'))throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>storefrontAssemblies(db,ctx,request.query.after??''));
  });
  api.get<{Params:{id:string};Querystring:Record<string,unknown>}>('/bouquets/assembly/orders/:id',request=>{
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(Object.keys(request.query).some(key=>key!=='after')||(request.query['after']!==undefined&&typeof request.query['after']!=='string'))throw new CommandError('VALIDATION_ERROR');
      return readOrderAssemblies(db,ctx,request.params.id,request.query['after'] as string|undefined);
    });
  });
  api.get<{Querystring:Record<string,unknown>}>('/bouquets/assembly/price-notices',request=>{
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>{
      if(Object.keys(request.query).some(key=>key!=='after')||
        (request.query['after']!==undefined&&typeof request.query['after']!=='string'))throw new CommandError('VALIDATION_ERROR');
      return readBouquetPriceNotices(db,ctx,request.query['after'] as string|undefined);
    });
  });
  api.post('/bouquets/assembly/preview',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>previewAssembly(db,ctx,request.body));
  });
  api.get<{Params:{productId:string};Querystring:Record<string,unknown>}>('/bouquets/assembly/material-options/:productId',request=>{
    if(Object.keys(request.query).some(key=>key!=='after'))throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>
      assemblyMaterialOptions(db,ctx,request.params.productId,request.query.after??''));
  });
  api.post('/bouquets/assembly/commands',(request,reply)=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    const definition=(request.body as {type?:unknown}|null)?.type===orderAssemblyCommand.type?orderAssemblyCommand:assemblyCommand;
    const result=executeSessionCommand(db,request.session.sessionId,locationId,request.body,definition,
      {correlationId:request.id,...(diagnosticSink?{diagnosticSink}:{})});
    return reply.code(result.outcome==='version_conflict'?409:200).send(result);
  });
  api.post('/bouquets/assembly/order-preview',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>previewOrderAssembly(db,ctx,request.body));
  });
  api.post('/bouquets/assembly/customer-return/commands',(request,reply)=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    const result=executeSessionCommand(db,request.session.sessionId,locationId,request.body,returnBouquetFromCustomer,
      {correlationId:request.id,...(diagnosticSink?{diagnosticSink}:{})});
    return reply.code(result.outcome==='version_conflict'?409:200).send(result);
  });
  api.post('/bouquets/disassembly/commands',(request,reply)=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    const result=executeSessionCommand(db,request.session.sessionId,locationId,request.body,disassemblyCommand,
      {correlationId:request.id,...(diagnosticSink?{diagnosticSink}:{})});
    return reply.code(result.outcome==='version_conflict'?409:200).send(result);
  });
  api.post<{Params:{id:string}}>('/bouquets/component-edit/:id/preview',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>previewComponentEdit(db,ctx,request.params.id,request.body));
  });
  api.post('/bouquets/component-edit/commands',(request,reply)=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    const result=executeSessionCommand(db,request.session.sessionId,locationId,request.body,componentEditCommand,
      {correlationId:request.id,...(diagnosticSink?{diagnosticSink}:{})});
    return reply.code(result.outcome==='version_conflict'?409:200).send(result);
  });
  api.post('/bouquets/markdown/commands',(request,reply)=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    const result=executeSessionCommand(db,request.session.sessionId,locationId,request.body,markdownCommand,
      {correlationId:request.id,...(diagnosticSink?{diagnosticSink}:{})});
    return reply.code(result.outcome==='version_conflict'?409:200).send(result);
  });
  api.get<{Params:{id:string}}>('/bouquets/assembly/:id',request=>{
    if(Object.keys(request.query as object).length)throw new CommandError('VALIDATION_ERROR');
    const includeMarkdown=request.headers['x-smfb-bouquet-view']==='markdown-v1';
    return withSessionAccess(db,request.session.sessionId,locationId,ctx=>readAssembly(db,ctx,request.params.id,includeMarkdown));
  });
}

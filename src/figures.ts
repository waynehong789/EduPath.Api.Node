import express from 'express';
import {randomUUID,createHash} from 'node:crypto';
import {mkdir,writeFile,readFile,access} from 'node:fs/promises';
import {resolve} from 'node:path';
import sharp from 'sharp';
import {z} from 'zod';
import {db} from './db.js';

const folder=(owner:string)=>resolve(process.env.PDF_STORE||'.private-pdf','figures',
 createHash('sha256').update(owner).digest('hex'));
const file=(owner:string,id:string)=>resolve(folder(owner),z.uuid().parse(id)+'.png');
const invalid=()=>Object.assign(new Error('Check figure references and alternative text.'),{httpStatus:400});

export function figures(fields:string[]){
 const result:{id:string;altText:string}[]=[];
 for(const field of fields){
  const rest=field.replace(/!\[([^\]\r\n]{1,200})\]\(asset:([a-f0-9-]{36})\)/g,(_,altText:string,id:string)=>{
   if(!altText.trim()||!z.uuid().safeParse(id).success)throw invalid();
   result.push({id,altText});
   return '';
  });
  if(/!\[|asset:/i.test(rest)||result.length>24)throw invalid();
 }
 return result;
}
export async function checkFiles(owner:string,ids:string[]){
 await Promise.all([...new Set(ids)].map(id=>access(file(owner,id)).catch(()=>{throw invalid()})));
}

export const figureRoutes=express.Router();
figureRoutes.post('/',(req,res,next)=>{
 if(req.actor?.role!=='TEACHER')return res.sendStatus(403);
 next();
},(req,res,next)=>{
 express.raw({type:'image/png',limit:'2mb'})(req,res,error=>{
  if(error)return res.status(413).json({error:'Choose a PNG up to 2 MB.'});
  next();
 });
},async(req,res,next)=>{
 try{
  const owner=req.actor!.id;
  if(!Buffer.isBuffer(req.body)||req.body.length<8||req.body.readUInt32BE(0)!==0x89504e47)return res.sendStatus(400);
  const image=sharp(req.body,{limitInputPixels:8000000,failOn:'warning'});
  const meta=await image.metadata().catch(()=>null);
  if(meta?.format!=='png'||(meta.pages??1)>1)return res.sendStatus(400);
  const bytes=await image.flatten({background:'white'}).png().toBuffer().catch(()=>null);
  if(!bytes)return res.sendStatus(400);
  const id=randomUUID();
  await mkdir(folder(owner),{recursive:true,mode:0o700});
  await writeFile(file(owner,id),bytes,{flag:'wx',mode:0o600});
  res.status(201).json({id});
 }catch(error){next(error)}
});

// Each download is authorised again. Original documents have no route here.
figureRoutes.get('/:questionId/:id',async(req,res,next)=>{
 try{
  res.set('Cache-Control','private, no-store');
  const {questionId,id}=req.params;
  if(!z.uuid().safeParse(id).success)return res.sendStatus(404);
  const actor=req.actor!;
  if(!['TEACHER','STUDENT','PARENT'].includes(actor.role??''))return res.sendStatus(404);
  const asset=await db.questionAsset.findFirst({where:{questionId,storageKey:{startsWith:questionId+'/'+id+'/'},
   kind:'STUDENT_PNG',documentId:null,question:{is:actor.role==='TEACHER'?{ownerId:actor.id}:
    {items:{some:{attempt:{is:{
     assignmentRecipient:{is:{membership:{is:{approvedAt:{not:null}}}}},
     OR:[{status:{in:['SUBMITTED','EXPIRED']}},{assignmentRecipient:{is:{assignment:{deletedAt:null}}}}],
     ...(actor.role==='STUDENT'?{userId:actor.id}:{
      status:{in:['SUBMITTED','EXPIRED']},user:{is:{parentLinks:{some:{parentId:actor.id,approvedAt:{not:null}}}}}
     })
    }}}}}
  }},select:{teacherId:true}});
  if(!asset)return res.sendStatus(404);
  const bytes=await readFile(file(asset.teacherId,id)).catch(()=>null);
  if(!bytes)return res.sendStatus(404);
  res.type('png').send(bytes);
 }catch(error){next(error)}
});

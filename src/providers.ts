import {z} from 'zod';
import {format,GenerationError,instruction,openAI,type Provider} from './ai-provider.js';

const names=z.enum(['openai','gemini','ollama']);

export function providerSettings(){
 const selected=names.safeParse((process.env.AI_PROVIDER??'openai').trim().toLowerCase());
 if(!selected.success)throw Error('AI_PROVIDER must be openai, gemini or ollama.');
 const provider=selected.data;
 const model={
  openai:process.env.OPENAI_MODEL?.trim()||'gpt-4.1-mini',
  gemini:process.env.GEMINI_MODEL?.trim()||'gemini-3.8-flash',
  ollama:process.env.OLLAMA_MODEL?.trim()||'llama3.2'
 }[provider];
 return {provider,model};
}

function localEndpoint(){
 let parsed:URL;
 try{parsed=new URL(process.env.OLLAMA_BASE_URL||'http://127.0.0.1:11434')}
 catch{throw new GenerationError('NOT_CONFIGURED')}
 if(!parsed||!['http:','https:'].includes(parsed.protocol)||
    !['localhost','127.0.0.1','[::1]'].includes(parsed.hostname)||
    parsed.username||parsed.password||parsed.pathname!=='/'||parsed.search||parsed.hash)
  throw new GenerationError('NOT_CONFIGURED');
 return parsed.origin+'/api/chat';
}

// Unversioned jobs from Phase 04 were all OpenAI jobs. Never route them by today's default.
export function createProvider(provider:string|undefined,model:string|null):Provider{
 if(!model)throw new GenerationError('NOT_CONFIGURED');
 if(provider===undefined||provider==='openai')return openAI(model);
 if(provider!=='gemini'&&provider!=='ollama')throw new GenerationError('INVALID_PROVIDER');
 return async(step,data,usage)=>{
  const schema=z.toJSONSchema(format[step],{target:'draft-7'});
  delete schema.$schema;
  const system=instruction(step),input=JSON.stringify(data);
  const headers:Record<string,string>={'Content-Type':'application/json'};
  let url:string,body:unknown;
  if(provider==='gemini'){
   const key=process.env.GEMINI_API_KEY?.trim();
   if(!key)throw new GenerationError('NOT_CONFIGURED');
   headers['x-goog-api-key']=key;
   url='https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent';
   body={systemInstruction:{parts:[{text:system}]},contents:[{role:'user',parts:[{text:input}]}],
    generationConfig:{responseMimeType:'application/json',responseJsonSchema:schema,maxOutputTokens:8000}};
  }else{
   url=localEndpoint();
   body={model,stream:false,format:schema,options:{temperature:0,num_predict:8000},
    messages:[{role:'system',content:system},{role:'user',content:input}]};
  }
  usage.calls++;
  const response=await fetch(url,{method:'POST',headers,redirect:'error',signal:AbortSignal.timeout(60000),
   body:JSON.stringify(body)});
  if(!response.ok)throw new GenerationError('HTTP_'+response.status);
  const result=await response.json() as {
   candidates?:Array<{finishReason:string;content?:{parts?:Array<{thought?:boolean;text?:string}>}}>;
   usageMetadata?:{totalTokenCount:number};
   done?:boolean;done_reason?:string;message?:{content:string};prompt_eval_count?:number;eval_count?:number;
  };
  let content:string|undefined;
  if(provider==='gemini'){
   usage.tokens+=result.usageMetadata?.totalTokenCount??0;
   const candidate=result.candidates?.[0];
   if(candidate?.finishReason==='STOP')
    content=candidate.content?.parts?.filter(part=>!part.thought).map(part=>part.text).join('');
  }else{
   usage.tokens+=(result.prompt_eval_count??0)+(result.eval_count??0);
   if(result.done&&result.done_reason!=='length')content=result.message?.content;
  }
  if(!content)throw new GenerationError('INCOMPLETE_RESPONSE');
  return JSON.parse(content);
 };
}

import {createHash} from 'node:crypto';
import {InputError} from './store.mjs';

export function reviewRequired(label) {
  return Object.assign(new InputError(label+'의 처리 결과를 먼저 확인해 주세요. 같은 동작을 자동으로 반복하지 않습니다.'),{code:'ENTRUSTED_REVIEW'});
}

// This object never enters a model prompt or an HTTP response. Its hooks are synchronous:
// publication of a checkpoint and ownership of the run are checked by the same queue lease.
export class WorkRecovery {
  constructor(runId, options) {
    this.id=runId;
    this.hooks=options;
    this.data=options.checkpoint || {};
  }
  check() {
    try {this.hooks.assertActive();}
    catch(error) {error.entrustedInterrupted=true;throw error;}
  }
  save(fields) {
    this.check();
    const next={...this.data,...fields};
    try {this.hooks.save(next);}
    catch(error) {error.entrustedInterrupted=true;throw error;}
    this.data=next;
  }
  markEffect(label) {this.save({effect:label});}
  slot(group,index) {
    const bytes=createHash('sha256').update(this.id+'|'+group+'|'+index).digest().subarray(0,16);
    bytes[6]=(bytes[6]&15)|64;
    bytes[8]=(bytes[8]&63)|128;
    const hex=bytes.toString('hex');
    return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
  }
  slots(group,count) {return Array.from({length:count},(_,index)=>this.slot(group,index));}

  // An edit transaction can outlive this process. Record its start before dispatch.
  // Export URLs expire and must never be written to the database.
  canva(client) {
    if (!client) return;
    return {...client,
      prepareTextEdit:(...args)=>{
        this.markEffect('Canva 편집 초안');
        return client.prepareTextEdit(...args);
      },
      exportDesign:(target,options)=>{
        this.check();this.exportSource={target,options};
        return client.exportDesign(target,options);
      },
    };
  }
  savePlan(plan,state) {
    let stored=plan;
    if (plan.canvaExport) {
      const {title,format,urls}=plan.canvaExport;
      stored={...plan,canvaExport:{title,format,count:urls.length,source:this.exportSource}};
    }
    this.save({plan:stored,teamWork:null,effect:null,activity:[...state.activity],surface:state.surface});
  }
  async restorePlan(canva) {
    const plan=this.data.plan;
    if (!plan?.canvaExport) return plan;
    const {title,format,count,source}=plan.canvaExport;
    if (!source) throw reviewRequired('Canva 파일 내보내기');
    const {urls}=await canva.exportDesign(source.target,source.options);
    if (urls.length!==count) throw reviewRequired('Canva 내보내기 페이지 수');
    return {...plan,canvaExport:{title,format,urls}};
  }
  teamResult(key) {return this.data.teamWork?.[key];}
  saveTeamResult(key,result) {this.save({teamWork:{...this.data.teamWork,[key]:result}});}
}

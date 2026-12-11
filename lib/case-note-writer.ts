/** Keep unsaved notes bound to their originating case and serialize writes. */
export class CaseNoteWriter {
  private pending = new Map<string, {caseId:string;type:string;text:string}>();
  private running: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private save: (caseId:string,type:string,text:string)=>Promise<void>;
  constructor(save:(caseId:string,type:string,text:string)=>Promise<void>) { this.save=save; }
  edit(caseId:string,type:string,text:string,onError:()=>void) {
    this.pending.set(JSON.stringify([caseId,type]),{caseId,type,text});
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>{void this.flush().catch(onError);},700);
  }
  async flush():Promise<void> {
    clearTimeout(this.timer);
    if(this.running) { await this.running; return this.flush(); }
    this.running=this.drain();
    try { await this.running; } finally { this.running=undefined; }
  }
  private async drain() {
    while(this.pending.size) {
      const [key,entry]=this.pending.entries().next().value!;
      await this.save(entry.caseId,entry.type,entry.text);
      if(this.pending.get(key)===entry)this.pending.delete(key);
    }
  }
}

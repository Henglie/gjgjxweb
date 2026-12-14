/*
SPDX-FileCopyrightText: 2026 晨钟酱Official
SPDX-License-Identifier: GPL-3.0-only
See LICENSE for the full license text.
*/
import {GJ} from "./core.js";
import {LogFeed,logcatArgs,normalizeFilter,matchEntry,buildExport,LEVELS} from "./logcat-core.js";
const GJLogcat = (() => {
  const RENDER_INTERVAL=100,RENDER_CHUNK=200,WINDOW=4000,BOTTOM_GAP=28,FILTER_DELAY=200;
  const el=id=>document.getElementById(id);
  class Controller {
    constructor({onError=()=>{},toast=()=>{},getDriver=()=>null,getPreferences=()=>({}),savePreferences=()=>{},getFocusPid=async()=>null,saveFile=async()=>{},getDeviceName=async()=>'未知机型'}={}) {
      this.onError=onError;this.toast=toast;this.getDriver=getDriver;this.getPreferences=getPreferences;this.savePreferences=savePreferences;this.getFocusPid=getFocusPid;this.saveFile=saveFile;this.getDeviceName=getDeviceName;
      this.rows=el('logcat-rows');this.latest=el('logcat-latest');this.stateEl=el('logcat-state');this.summary=el('logcat-summary');
      this.startButton=el('logcat-start');this.pauseButton=el('logcat-pause');this.stopButton=el('logcat-stop');this.clearDeviceButton=el('logcat-clear-device');
      this.session=null;this.generation=0;this.renderTimer=0;this.filterTimer=0;this.paused=false;this.stuck=true;
      this.domOrder=[];this.slots=new Map();this.selected=new Set();this.anchor=null;this.lastRenderedId=0;this.unseen=0;
      this.pidFilter=null;this.followHint='';this.filter=normalizeFilter({});this.feed=this.createFeed();
      this.bind();
      this.applyPreferences();
      this.reset();
    }
    prefs(){return this.getPreferences()||{};}
    limit(){const n=Math.round(Number(this.prefs().logcatLimit));return Number.isFinite(n)&&n>0?n:20000;}
    autoScroll(){return this.prefs().logcatAutoScroll!==false;}
    createFeed(){return new LogFeed({limit:this.limit(),format:this.format(),dropFirstPartial:true});}
    bufferBoxes(){return [...document.querySelectorAll('[data-logcat-buffer]')];}
    buffers(){const list=this.bufferBoxes().filter(box=>box.checked).map(box=>box.dataset.logcatBuffer);return list.length?list:['main','system','crash'];}
    format(){return el('logcat-format')?.value||'threadtime';}
    applyPreferences(){
      const p=this.prefs(),buffers=String(p.logcatBuffers||'main,system,crash').split(',').map(x=>x.trim());
      for(const box of this.bufferBoxes())box.checked=buffers.includes(box.dataset.logcatBuffer);
      el('logcat-level').value=LEVELS.includes(p.logcatLevel)?p.logcatLevel:'I';
      el('logcat-format').value=['threadtime','time','brief'].includes(p.logcatFormat)?p.logcatFormat:'threadtime';
      this.applyFilters();
    }
    persist(patch){
      const p=this.prefs();let changed=false;
      for(const [key,value] of Object.entries(patch)){if(String(p[key])!==String(value)){p[key]=value;changed=true;}}
      if(changed)this.savePreferences();
    }
    setState(text,kind=''){if(this.stateEl){this.stateEl.textContent=text;this.stateEl.className='badge'+(kind?' '+kind:'');}}
    syncButtons(){
      const connected=!!this.getDriver()?.connected,running=!!this.session;
      if(this.startButton)this.startButton.disabled=!connected||running;
      if(this.pauseButton){this.pauseButton.disabled=!running;this.pauseButton.textContent=this.paused?'继续':'暂停';}
      if(this.stopButton)this.stopButton.disabled=!running;
      if(this.clearDeviceButton)this.clearDeviceButton.disabled=!connected;
    }
    bind(){
      this.latest.addEventListener('click',()=>this.scrollToLatest());
      for(const box of this.bufferBoxes())box.addEventListener('change',()=>{
        this.persist({logcatBuffers:this.buffers().join(',')});
        if(this.session)this.toast('缓冲区选择将在下一次开始后生效');
      });
      el('logcat-level').addEventListener('change',()=>{this.persist({logcatLevel:el('logcat-level').value});this.applyFilters();});
      el('logcat-tags').addEventListener('input',()=>this.scheduleFilter());
      el('logcat-keyword').addEventListener('input',()=>this.scheduleFilter());
      el('logcat-regex').addEventListener('change',()=>this.applyFilters());
      el('logcat-follow-pid').addEventListener('change',event=>{this.togglePidFollow(event.target.checked).catch(error=>{this.onError(error);this.syncButtons();});});
      el('logcat-format').addEventListener('change',()=>{
        this.persist({logcatFormat:this.format()});
        if(this.session){this.toast('时间格式将在下一次开始后生效');return;}
        this.reset();
      });
      this.rows.addEventListener('scroll',()=>{
        const atBottom=this.rows.scrollHeight-this.rows.scrollTop-this.rows.clientHeight<=BOTTOM_GAP;
        this.stuck=atBottom;if(atBottom)this.unseen=0;
        this.updateLatestButton();
      },{passive:true});
      this.rows.addEventListener('click',event=>{const row=event.target.closest('.log-row');if(row)this.selectRow(row,event);});
      this.rows.addEventListener('keydown',event=>{
        if(!(event.ctrlKey||event.metaKey))return;
        if(event.key==='c'&&this.selected.size){event.preventDefault();this.copySelection().catch(error=>this.onError(error));}
        if(event.key==='a'){event.preventDefault();this.selectAll();}
      });
    }
    scheduleFilter(){clearTimeout(this.filterTimer);this.filterTimer=setTimeout(()=>this.applyFilters(),FILTER_DELAY);}
    applyFilters(){
      clearTimeout(this.filterTimer);this.filterTimer=0;
      try{this.filter=normalizeFilter({minLevel:el('logcat-level').value,tags:el('logcat-tags').value,keyword:el('logcat-keyword').value,regex:el('logcat-regex').checked,pid:this.pidFilter});}
      catch(error){this.toast('关键字正则无效：'+error.message,true);return;}
      if(this.session&&this.paused)return;
      this.rebuild();
    }
    reset(){
      this.clearRenderTimer();
      this.feed=this.createFeed();
      this.rows.replaceChildren();
      this.domOrder=[];this.slots.clear();this.selected.clear();this.anchor=null;this.lastRenderedId=0;this.unseen=0;this.stuck=true;
      this.updateSummary();this.updateLatestButton();this.setState('未启动');this.syncButtons();
    }
    async start(){
      const driver=this.getDriver();
      if(!driver?.connected)throw new Error('请先连接设备');
      if(this.session)return;
      if(this.feed.format!==this.format())this.reset();
      if(this.feed.store.limit!==this.limit()){this.feed.setLimit(this.limit());this.rebuild();}
      const args=logcatArgs({buffers:this.buffers().join(','),format:this.format()});
      const proc=await driver.adb.subprocess.noneProtocol.spawn(args);
      const session={proc,generation:++this.generation};
      this.session=session;this.paused=false;
      this.setState('运行中','ok');
      this.syncButtons();this.updateSummary();
      this.pump(session);
    }
    async pump(session){
      const reader=session.proc.output.getReader();
      let failure=null;
      try{
        while(session===this.session){
          const {done,value}=await reader.read();
          if(done)break;
          if(session!==this.session)break;
          const added=this.feed.write(value);
          if(added.length)this.scheduleRender();
        }
      }catch(error){failure=error;}
      finally{
        try{reader.releaseLock();}catch{}
        if(session===this.session){
          this.session=null;
          const empty=this.feed.total===0;
          this.setState(empty?'未收到日志':'日志流已结束');
          this.summary.textContent=empty?'设备没有返回任何日志内容：可能是当前 ROM 限制了 logcat 读取权限，可在 ADB 终端执行 logcat 确认。':'日志流已结束，可重新开始。';
          if(empty)this.toast('没有收到日志内容，可能是 logcat 权限受限',true);
          else if(failure)this.onError(failure);
          this.syncButtons();
        }
      }
    }
    async stop(reason='已停止'){
      const session=this.session;
      this.generation++;this.session=null;this.paused=false;
      if(session){
        try{await session.proc.kill();}catch{}
        try{await session.proc.exited;}catch{}
      }
      this.clearRenderTimer();
      this.flushRender(true);
      this.setState(reason);this.syncButtons();this.updateSummary();
    }
    async close(reason='日志流已停止'){if(!this.session)return;await this.stop(reason);}
    async dispose(){clearTimeout(this.filterTimer);await this.stop('已停止');}
    togglePause(){
      if(!this.session)return;
      this.paused=!this.paused;
      if(this.paused)this.clearRenderTimer();
      else this.rebuild();
      this.setState(this.paused?'已暂停':'运行中',this.paused?'pending':'ok');
      this.syncButtons();this.updateSummary();
    }
    clearBuffer(){
      this.feed.clear();
      this.rows.replaceChildren();
      this.domOrder=[];this.slots.clear();this.selected.clear();this.anchor=null;this.lastRenderedId=0;this.unseen=0;
      this.updateSummary();this.updateLatestButton();
    }
    async clearDevice(){
      const driver=this.getDriver();
      if(!driver?.connected)throw new Error('请先连接设备');
      const result=await driver.exec('logcat -c');
      if(result.exitCode)throw new Error((result.stderr||result.stdout||'清空设备日志失败').trim());
      this.clearBuffer();
      this.toast('已清空设备端日志缓冲');
    }
    clearRenderTimer(){if(this.renderTimer){clearTimeout(this.renderTimer);this.renderTimer=0;}}
    scheduleRender(){
      if(this.paused||this.renderTimer)return;
      this.renderTimer=setTimeout(()=>{this.renderTimer=0;this.flushRender();},RENDER_INTERVAL);
    }
    flushRender(force=false){
      if(this.paused&&!force)return;
      const items=this.feed.entries,fresh=[];
      for(let i=items.length-1;i>=0;i--){
        const entry=items[i];
        if(entry.id<=this.lastRenderedId)break;
        fresh.push(entry);
        if(fresh.length>=RENDER_CHUNK)break;
      }
      fresh.reverse();
      if(items.length)this.lastRenderedId=Math.max(this.lastRenderedId,items.at(-1).id);
      const fragment=document.createDocumentFragment();
      let added=0;
      for(const entry of fresh){
        if(!matchEntry(entry,this.filter))continue;
        const row=this.rowOf(entry);
        fragment.appendChild(row);
        this.domOrder.push(entry.id);this.slots.set(entry.id,{entry,row});
        added++;
      }
      const before=this.rows.scrollHeight;
      if(added)this.rows.appendChild(fragment);
      this.trimWindow(before);
      this.refreshMergedRow();
      if(added){
        if(this.stuck&&this.autoScroll())this.rows.scrollTop=this.rows.scrollHeight;
        else this.unseen+=added;
      }
      this.updateLatestButton();this.updateSummary();
    }
    trimWindow(before){
      let removed=0;
      while(this.rows.childElementCount>WINDOW){
        const first=this.rows.firstElementChild;
        const id=this.domOrder.shift();
        if(id!==undefined)this.slots.delete(id);
        this.rows.removeChild(first);removed++;
      }
      if(!removed||this.stuck)return;
      const shrink=before-this.rows.scrollHeight;
      if(shrink>0)this.rows.scrollTop=Math.max(0,this.rows.scrollTop-shrink);
    }
    refreshMergedRow(){
      const last=this.feed.entries.at(-1);
      if(!last)return;
      const slot=this.slots.get(last.id);
      if(!slot)return;
      this.fillRow(slot.row,last);
    }
    fillRow(row,entry){
      const cells=row.children;
      const values=[entry.time||'—',entry.pid===null?'—':String(entry.pid),entry.tid===null?'—':String(entry.tid),entry.level||'—',entry.tag||'—',entry.message||' '];
      for(let i=0;i<values.length;i++)if(cells[i])cells[i].textContent=values[i]===''?' ':values[i];
      row.title=entry.lines.join('\n').slice(0,2000);
    }
    rowOf(entry){
      const row=document.createElement('div');
      row.className='log-row'+(entry.level?' lvl-'+entry.level.toLowerCase():' lvl-raw');
      row.dataset.id=String(entry.id);
      for(const className of ['log-time','log-pid','log-tid','log-level','log-tag','log-msg']){
        const cell=document.createElement('span');cell.className=className;row.appendChild(cell);
      }
      this.fillRow(row,entry);
      return row;
    }
    rebuild(){
      this.clearRenderTimer();
      this.rows.replaceChildren();
      this.domOrder=[];this.slots.clear();this.selected.clear();this.anchor=null;this.unseen=0;
      const items=this.feed.entries,matched=[];
      for(let i=items.length-1;i>=0&&matched.length<WINDOW;i--){if(matchEntry(items[i],this.filter))matched.push(items[i]);}
      matched.reverse();
      const fragment=document.createDocumentFragment();
      for(const entry of matched){
        const row=this.rowOf(entry);
        fragment.appendChild(row);
        this.domOrder.push(entry.id);this.slots.set(entry.id,{entry,row});
      }
      this.rows.appendChild(fragment);
      this.lastRenderedId=items.length?items.at(-1).id:0;
      this.stuck=true;this.rows.scrollTop=this.rows.scrollHeight;
      this.updateLatestButton();this.updateSummary();
    }
    updateLatestButton(){
      if(!this.latest)return;
      if(this.stuck||!this.unseen){this.latest.hidden=true;this.latest.textContent='回到最新';return;}
      this.latest.hidden=false;this.latest.textContent=`回到最新（${this.unseen} 条）`;
    }
    updateSummary(){
      if(!this.summary)return;
      const store=this.feed.store,shown=this.feed.filtered(this.filter).length,state=this.session?(this.paused?'已暂停':'运行中'):'';
      const parts=[`共接收 ${this.feed.total} 行`,`合并 ${this.feed.merged} 行`,`过滤后 ${shown} 条`,`缓冲 ${store.size} / ${store.limit} 行`];
      if(store.dropped)parts.push(`已丢弃最旧 ${store.dropped} 行`);
      if(this.pidFilter!==null)parts.push(this.followHint||`仅显示 PID ${this.pidFilter}`);
      if(state)parts.push(state);
      if(this.paused)parts.push('暂停期间日志仍写入缓冲，点击「继续」补显示');
      this.summary.textContent=parts.join(' · ')+'。';
    }
    scrollToLatest(){this.rows.scrollTop=this.rows.scrollHeight;this.stuck=true;this.unseen=0;this.updateLatestButton();}
    selectRow(row,event){
      const id=Number(row.dataset.id);
      if(event.shiftKey&&this.anchor!==null&&this.slots.has(this.anchor)){
        const from=this.domOrder.indexOf(this.anchor),to=this.domOrder.indexOf(id);
        if(from>=0&&to>=0){
          this.clearSelection();
          const [start,end]=from<to?[from,to]:[to,from];
          for(let i=start;i<=end;i++)this.addSelection(this.domOrder[i]);
        }
      }else if(event.ctrlKey||event.metaKey){
        if(this.selected.has(id))this.removeSelection(id);else this.addSelection(id);
        this.anchor=id;
      }else{
        this.clearSelection();this.addSelection(id);this.anchor=id;
      }
      this.rows.focus({preventScroll:true});
    }
    addSelection(id){
      const slot=this.slots.get(id);
      if(!slot)return;
      this.selected.add(id);slot.row.classList.add('selected');
    }
    removeSelection(id){const slot=this.slots.get(id);this.selected.delete(id);slot?.row.classList.remove('selected');}
    clearSelection(){for(const id of this.selected)this.slots.get(id)?.row.classList.remove('selected');this.selected.clear();}
    selectAll(){this.clearSelection();for(const id of this.domOrder)this.addSelection(id);}
    async copySelection(){
      const ids=this.domOrder.filter(id=>this.selected.has(id));
      if(!ids.length)throw new Error('请先点击日志行选择要复制的内容，按住 Shift 可多选');
      const text=ids.map(id=>this.slots.get(id)?.entry.lines.join('\n')||'').filter(Boolean).join('\n');
      await navigator.clipboard.writeText(text);
      this.toast(`已复制 ${ids.length} 条日志`);
    }
    async togglePidFollow(checked){
      if(!checked){this.pidFilter=null;this.followHint='';this.applyFilters();this.updateSummary();return;}
      const result=await this.getFocusPid();
      if(!result||!Number.isFinite(result.pid)){
        el('logcat-follow-pid').checked=false;
        this.pidFilter=null;this.followHint='';this.applyFilters();this.updateSummary();
        this.toast('未取到前台应用 PID：请确认已连接设备、屏幕已解锁并打开目标应用后重新勾选',true);
        return;
      }
      this.pidFilter=result.pid;
      this.followHint=`仅显示前台应用 ${result.package||''}（PID ${result.pid}）的日志`;
      this.applyFilters();this.updateSummary();
      this.toast(`已按前台应用过滤：${result.package||'当前应用'}（PID ${result.pid}）`);
    }
    async exportNow(){
      const entries=this.feed.filtered(this.filter);
      if(!entries.length)throw new Error('当前过滤结果为空，没有可导出的日志');
      const kind=el('logcat-export-format').value||'txt';
      const bare=this.prefs().logcatEncoding==='utf-8';
      let text=buildExport(entries,kind);
      if(!bare||kind==='csv')text='\uFEFF'+text;
      const model=await this.getDeviceName().catch(()=>'未知机型');
      const name=GJ.safeName(`${String(model||'未知机型').trim()||'未知机型'}_logcat_${GJ.timestamp()}.${kind}`);
      await this.saveFile(new Blob([text],{type:kind==='csv'?'text/csv;charset=utf-8':'text/plain;charset=utf-8'}),name);
      this.toast(`已导出 ${entries.length} 条日志：${name}`);
    }
  }
  return {Controller};
})();
export {GJLogcat};

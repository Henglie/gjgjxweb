/*
SPDX-FileCopyrightText: 2026 晨钟酱Official
SPDX-License-Identifier: GPL-3.0-only
See LICENSE for the full license text.
*/
const LEVELS = 'VDIWEFS';
const BUFFERS = ['main','system','crash','kernel','events'];
const FORMATS = ['threadtime','time','brief'];
const DEFAULT_BUFFERS = 'main,system,crash';
const THREADTIME = /^((?:\d{4}-)?\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([VDIWEFS])\s+([^:]*):\s?([\s\S]*)$/;
const TIME = /^((?:\d{4}-)?\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+([VDIWEFS])\/([^(]*?)(?:\(\s*(\d+)\s*\))?\s*:\s?([\s\S]*)$/;
const BRIEF = /^([VDIWEFS])\/([^(]*?)(?:\(\s*(\d+)\s*\))?\s*:\s?([\s\S]*)$/;
const STACK_FRAME = /^(?:\s+at\s|Caused by:|Suppressed:|\.\.\.\s+\d+\s+more)/;
const CRASH_TAG = /^(?:AndroidRuntime|DEBUG|libc|System\.err|art)$/;
const RAW_CONTINUATION = /^(?:\s|at\s|Caused by:|Suppressed:|\.\.\.\s+\d+\s+more)/;

function makeEntry({time='',pid=null,tid=null,level='',tag='',message='',raw=''}){
  return {id:0,time,pid,tid,level,tag:tag.trim(),message,raw,lines:raw?[raw]:[]};
}
function cleanBuffers(value){
  const list=String(value??'').split(',').map(x=>x.trim().toLowerCase()).filter(x=>BUFFERS.includes(x));
  return [...new Set(list)].length?[...new Set(list)]:DEFAULT_BUFFERS.split(',');
}
function cleanFormat(value){return FORMATS.includes(String(value))?String(value):'threadtime';}
function logcatArgs({buffers=DEFAULT_BUFFERS,format='threadtime'}={}){
  return ['logcat','-v',cleanFormat(format),'-b',cleanBuffers(buffers).join(',')];
}
function parseLine(line,{format='threadtime'}={}){
  const raw=String(line??'').replace(/\r$/,'');
  const order=format==='time'?['time','threadtime','brief']:format==='brief'?['brief','time','threadtime']:['threadtime','time','brief'];
  for(const kind of order){
    if(kind==='threadtime'){
      const m=raw.match(THREADTIME);
      if(m)return makeEntry({time:m[1],pid:Number(m[2]),tid:Number(m[3]),level:m[4],tag:m[5],message:m[6]??'',raw});
    }else if(kind==='time'){
      const m=raw.match(TIME);
      if(m)return makeEntry({time:m[1],pid:m[4]===undefined?null:Number(m[4]),tid:null,level:m[2],tag:m[3],message:m[5]??'',raw});
    }else{
      const m=raw.match(BRIEF);
      if(m)return makeEntry({pid:m[3]===undefined?null:Number(m[3]),level:m[1],tag:m[2],message:m[4]??'',raw});
    }
  }
  return makeEntry({message:raw,raw});
}
class LineAssembler{
  constructor({dropFirstPartial=false}={}){
    this.dropFirstPartial=dropFirstPartial;this.decoder=new TextDecoder();this.remainder='';this.started=false;
  }
  push(chunk){
    const text=typeof chunk==='string'?chunk:this.decoder.decode(chunk,{stream:true});
    let buffer=this.remainder+text;
    if(!this.started){
      const cut=buffer.indexOf('\n');
      if(cut<0){
        if(this.dropFirstPartial){this.remainder='';return[];}
        this.remainder=buffer;return[];
      }
      if(this.dropFirstPartial)buffer=buffer.slice(cut+1);
      this.started=true;
    }
    const lines=buffer.split('\n');
    this.remainder=lines.pop()??'';
    return lines.map(line=>line.endsWith('\r')?line.slice(0,-1):line);
  }
  flush(){
    const rest=this.remainder.replace(/\r$/,'');this.remainder='';
    return rest?[rest]:[];
  }
}
class LogStore{
  constructor({limit=20000}={}){
    this.limit=Math.max(1,Math.round(Number(limit)||20000));this.items=[];this.dropped=0;this.nextId=1;
  }
  get size(){return this.items.length}
  get last(){return this.items.at(-1)??null}
  push(entry){
    entry.id=this.nextId++;this.items.push(entry);
    const over=this.items.length-this.limit;
    if(over>0){this.items.splice(0,over);this.dropped+=over;}
    return entry;
  }
  clear(){this.items=[];this.dropped=0;}
  toArray(){return this.items.slice()}
}
class LogFeed{
  constructor({limit=20000,format='threadtime',dropFirstPartial=false}={}){
    this.store=new LogStore({limit});this.assembler=new LineAssembler({dropFirstPartial});
    this.format=cleanFormat(format);this.total=0;this.merged=0;
  }
  get entries(){return this.store.items}
  setLimit(limit){this.store.limit=Math.max(1,Math.round(Number(limit)||20000));this.trim();}
  trim(){const over=this.store.items.length-this.store.limit;if(over>0){this.store.items.splice(0,over);this.store.dropped+=over;}}
  clear(){this.store.clear();this.total=0;this.merged=0;this.assembler.remainder='';}
  write(chunk){
    const lines=this.assembler.push(chunk);this.total+=lines.length;
    return lines.map(line=>this.addLine(line));
  }
  addLine(line){
    const entry=parseLine(line,{format:this.format});
    const previous=this.store.last;
    if(entry.level){
      if(previous&&previous.pid===entry.pid&&previous.tag===entry.tag&&(CRASH_TAG.test(entry.tag)||STACK_FRAME.test(entry.message)))return this.append(previous,entry);
    }else if(previous&&RAW_CONTINUATION.test(entry.raw)){
      return this.append(previous,entry);
    }
    return {entry:this.store.push(entry),merged:false};
  }
  append(previous,entry){
    previous.message=previous.message?previous.message+'\n'+entry.message:entry.message;
    previous.lines.push(...entry.lines);this.merged++;
    return {entry:previous,merged:true};
  }
  filtered(filter){return this.store.items.filter(entry=>matchEntry(entry,filter));}
}
function normalizeFilter({minLevel='V',tags='',keyword='',regex=false,pid=null}={}){
  const level=LEVELS.includes(String(minLevel).toUpperCase())?String(minLevel).toUpperCase():'V';
  const text=String(keyword??'');
  return {
    minLevel:level,minIndex:LEVELS.indexOf(level),
    tags:String(tags??'').split(',').map(x=>x.trim().toLowerCase()).filter(Boolean),
    keyword:text,regex:!!regex,pattern:text&&regex?new RegExp(text,'i'):null,
    pid:pid===null||pid===undefined||String(pid).trim()===''?null:Number(pid),
  };
}
function matchEntry(entry,filter){
  if(!filter)return true;
  if(filter.pid!==null&&entry.pid!==filter.pid)return false;
  if(filter.tags.length&&!filter.tags.some(tag=>String(entry.tag??'').toLowerCase().includes(tag)))return false;
  if(entry.level&&filter.minIndex>0&&LEVELS.indexOf(entry.level)<filter.minIndex)return false;
  if(filter.keyword){
    const target=`${entry.tag} ${entry.message}`;
    if(filter.pattern){if(!filter.pattern.test(target))return false;}
    else if(!target.toLowerCase().includes(filter.keyword.toLowerCase()))return false;
  }
  return true;
}
function csvCell(value){
  const text=String(value??'');
  return /[",\r\n]/.test(text)?'"'+text.replaceAll('"','""')+'"':text;
}
function exportText(entries){return entries.flatMap(entry=>entry.lines).join('\n');}
function exportCsv(entries){
  const head='时间,PID,TID,级别,Tag,消息';
  const rows=entries.map(entry=>[entry.time,entry.pid??'',entry.tid??'',entry.level,entry.tag,entry.message].map(csvCell).join(','));
  return [head,...rows].join('\r\n')+'\r\n';
}
function buildExport(entries,kind='txt'){
  if(kind==='csv')return exportCsv(entries);
  if(kind==='txt'||kind==='log')return exportText(entries);
  throw new Error('未知的导出格式：'+kind);
}
const GJLogcatCore = {LEVELS,BUFFERS,FORMATS,DEFAULT_BUFFERS,parseLine,logcatArgs,normalizeFilter,matchEntry,csvCell,buildExport,exportText,exportCsv,LineAssembler,LogStore,LogFeed,cleanBuffers,cleanFormat};

export {LEVELS,BUFFERS,FORMATS,DEFAULT_BUFFERS,parseLine,logcatArgs,normalizeFilter,matchEntry,csvCell,buildExport,exportText,exportCsv,LineAssembler,LogStore,LogFeed,cleanBuffers,cleanFormat,GJLogcatCore};

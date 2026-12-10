// Live bed levelling: pick a knob, the probe re-measures it every few seconds
// while you turn it, and the number shows how far it is from the reference knob.
import React,{useEffect,useRef,useState} from 'react';
import{Crosshair,RefreshCw,Square,Thermometer,ShieldAlert,Play,ArrowUp,ArrowDown,Check,ChevronRight,CircleDot}from'lucide-react';
import {api} from './api.js';

const fmt=n=>n==null?'—':(n>0?'+':n<0?'−':'')+Math.abs(n).toFixed(3);
// 0.22 turn -> "about ¼ turn"; rounded to eighths, the way people turn a knob
function turnsText(t){
 if(t==null)return '';
 const e=Math.round(t*8);
 if(e===0)return 'less than ⅛ turn';
 const whole=Math.floor(e/8),frac=['','⅛','¼','⅜','½','⅝','¾','⅞'][e%8];
 const n=(whole?String(whole):'')+frac;
 return `about ${n} turn${e>8?'s':''}`;
}
// "Raise" / "Lower" as a turn direction, once the printer has learnt which way raises
const turnWord=(action,cwRaises)=>cwRaises==null?null:((action==='raise')===cwRaises?'clockwise':'anticlockwise');
const ago=iso=>{if(!iso)return '';const s=Math.round((Date.now()-Date.parse(iso))/1000);return s<2?'just now':s+' s ago'};
const LAYOUTS=[['sides6','3 left + 3 right (Neptune 4 Max knob spots)'],['corners4','4 corners'],['corners6','6 knobs (corners + middle of front and back)'],['grid9','9 knobs (3 × 3)']];

export function LiveLevelling({p,canControl}){
 const [info,setInfo]=useState(null);
 const [err,setErr]=useState('');
 const [busy,setBusy]=useState('');
 const [heat,setHeat]=useState(true);
 const [bedTemp,setBedTemp]=useState(60);
 const [confirmed,setConfirmed]=useState(false);
 const [,tick]=useState(0);
 const [fresh,setFresh]=useState(false);
 const s=info?.session;
 const active=s&&!['stopped','error'].includes(s.state);

 const load=async()=>{try{setInfo(await api('/printers/'+p.id+'/level'));setErr('')}catch(e){setErr(e.message)}};
 useEffect(()=>{load()},[p.id]);
 // Poll quickly while a session runs; the server stops the session if polling stops
 useEffect(()=>{if(!active)return;const t=setInterval(()=>{load();tick(x=>x+1)},1000);return()=>clearInterval(t)},[active,p.id]);

 async function post(path,body,label){
  setBusy(label||path);setErr('');
  try{const r=await api('/printers/'+p.id+'/level/'+path,{method:'POST',body:JSON.stringify(body||{})});if(r.session)setInfo(i=>({...i,session:r.session}));await load()}
  catch(e){setErr(e.message)}finally{setBusy('')}
 }
 async function saveConfig(patch){
  setErr('');
  try{const r=await api('/printers/'+p.id+'/level/config',{method:'PUT',body:JSON.stringify(patch)});setInfo(i=>({...i,config:r.config}));await load()}catch(e){setErr(e.message)}
 }

 if(!info)return err?<div className="ftNotice is-error" role="alert">{err}</div>:<p className="ftEmpty">Loading…</p>;

 // ---- Setup -------------------------------------------------------------
 if(!s||fresh||(!active&&!s.points.some(x=>x.z!=null))){
  const c=info.config;
  return <div className="lvl">
   <p className="ftLead">The probe parks over one bed knob and measures it again every few seconds. Turn the knob and watch the number move toward <b>0</b>: that knob is then level with the reference knob.</p>
   {info.setupError&&<div className="ftNotice is-error">{info.setupError}</div>}
   {err&&<div className="ftNotice is-error" role="alert">{err}</div>}
   {s?.state==='error'&&<div className="ftNotice is-error">{s.message}</div>}
   {!info.setupError&&<>
    <div className="lvlSetup">
     <label>Knobs on this bed<select value={c.layout==='custom'?'sides6':c.layout} onChange={e=>saveConfig({layout:e.target.value})}>{LAYOUTS.map(([k,l])=><option key={k} value={k}>{l}</option>)}</select></label>
     <label>Level everything to<select value={c.reference} onChange={e=>saveConfig({reference:Number(e.target.value)})}>{c.points.map((x,i)=><option key={i} value={i}>{x.name}</option>)}</select></label>
     <label>Knob thread<select value={c.thread} onChange={e=>saveConfig({thread:e.target.value})}>{Object.entries(info.threads).map(([k,v])=><option key={k} value={k}>{k} ({v} mm per turn)</option>)}</select></label>
     <label>Close enough at<select value={c.tolerance} onChange={e=>saveConfig({tolerance:Number(e.target.value)})}>{[0.02,0.03,0.05,0.1].map(v=><option key={v} value={v}>±{v} mm</option>)}</select></label>
    </div>
    <BedMap points={c.points.map((x,i)=>({...x,isRef:i===c.reference}))} area={info.area} preview/>
    <p className="ftFoot">Knob spots are where the probe can reach, near your bed's knobs. The probe sits {Math.abs(info.offset?.[0]||0)} mm {info.offset?.[0]<0?'left':'right'} and {Math.abs(info.offset?.[1]||0)} mm {info.offset?.[1]<0?'in front of':'behind'} the nozzle, and the app allows for that.</p>
    <label className="stressOpt"><input type="checkbox" checked={heat} onChange={e=>setHeat(e.target.checked)}/>
     <span><Thermometer size={16}/><strong>Heat the bed first</strong><small>Level at printing temperature so it stays level when you print</small></span></label>
    {heat&&<div className="stressTargets"><label>Bed °C<input type="number" min="40" max="100" value={bedTemp} onChange={e=>setBedTemp(Number(e.target.value))}/></label></div>}
    <div className="stressWarning" role="note"><ShieldAlert size={18}/>
     <div><strong>The printer will home and move{heat?', and the bed heats up':''}.</strong>
      <span>While a knob is live, the probe taps the bed every few seconds. Turn knobs from under the bed and keep fingers away from the nozzle and probe{heat?' and off the hot bed':''}.</span></div></div>
    {!canControl?<div className="ftNotice">You have view-only access to this printer.</div>:<>
     <label className="stressConfirm"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/> The bed is clear and I am at the printer</label>
     <div className="ftActions"><button className="ftBtn primary" disabled={!confirmed||busy==='start'} onClick={()=>{setConfirmed(false);setFresh(false);post('start',{confirm:true,heatBed:heat?bedTemp:0},'start')}}><Play size={15}/>{busy==='start'?'Starting…':'Start live levelling'}</button></div>
    </>}
   </>}
  </div>;
 }

 // ---- Session -----------------------------------------------------------
 const tol=s.config.tolerance;
 const live=s.live!=null?s.points[s.live]:null;
 const ref=s.points[s.config.reference];
 const done=s.points.every((x,i)=>i===s.config.reference||x.ok);
 const next=()=>{const order=s.points.map((_,i)=>i).filter(i=>i!==s.config.reference);const k=order.find(i=>i>(s.live??-1)&&!s.points[i].ok)??order.find(i=>!s.points[i].ok);post('live',{index:k??null},'live')};
 return <div className="lvl">
  <div className={'lvlStatus is-'+s.state}>
   {active?<RefreshCw size={15} className={s.state==='ready'?'':'spin'}/>:<CircleDot size={15}/>}
   <span>{s.message}</span>
   {canControl&&active&&<div className="lvlStatusActions">
    <button className="ftBtn small" disabled={!['ready','live'].includes(s.state)} onClick={()=>post('measure',{},'measure')}><RefreshCw size={13}/> Measure all again</button>
    <button className="ftBtn small danger" onClick={()=>post('stop',{},'stop')}><Square size={13}/> Finish</button>
   </div>}
   {canControl&&!active&&<div className="lvlStatusActions"><button className="ftBtn small" onClick={()=>setFresh(true)}><Play size={13}/> Start again</button></div>}
  </div>
  {err&&<div className="ftNotice is-error" role="alert">{err}</div>}
  {s.error&&<div className="ftNotice is-error" role="alert">{s.error}</div>}

  {live&&<LivePanel pt={live} refName={ref.name} tol={tol} thread={s.config.thread} refZ={ref.z} cwRaises={s.config.cwRaises} onLearn={v=>saveConfig({cwRaises:v})} onStop={()=>post('live',{index:null},'live')} onNext={next} canControl={canControl}/>}

  {s.round>0&&!live&&s.state==='ready'&&<div className={'lvlSummary'+(done?' is-done':'')}>
   {done?<><Check size={16}/><span><strong>All knobs are within ±{tol} mm of {ref.name}.</strong> Turning one knob nudges the others a little, so press <b>Measure all again</b>. When a full round stays green, Finish.</span></>
    :<><Crosshair size={16}/><span>Pick a knob that isn't green to adjust it live.</span>{canControl&&<button className="ftBtn small primary" onClick={next}>Start with the first one <ChevronRight size={13}/></button>}</>}
  </div>}

  <BedMap points={s.points.map((x,i)=>({...x,isRef:i===s.config.reference,isLive:i===s.live}))} area={s.area} tol={tol} cwRaises={s.config.cwRaises}
   onPick={canControl&&['ready','live'].includes(s.state)?i=>post('live',{index:i},'live'):null}/>
  <p className="ftFoot">Numbers are each knob's height against <b>{ref.name}</b> (the reference). Plus means higher, minus means lower. Turn counts assume {s.config.thread} knobs ({s.config.thread==='M3'?0.5:s.config.thread==='M5'?0.8:0.7} mm per turn).</p>
 </div>;
}

function LivePanel({pt,refName,tol,thread,refZ,cwRaises,onLearn,onStop,onNext,canControl}){
 const d=pt.diff;
 // Teach the turn direction: note the height, the user turns clockwise ¼, we read again
 const [teach,setTeach]=useState(null); // {z0, phase:'turn'|'wait', doneAt}
 useEffect(()=>{
  if(teach?.phase!=='wait'||pt.z==null||!pt.at||Date.parse(pt.at)<teach.doneAt+500)return;
  const change=pt.z-teach.z0;
  if(Math.abs(change)<0.04){setTeach({...teach,phase:'small'});return}
  // probe Z is the bed height under the probe: bigger = bed came up
  onLearn(change>0);setTeach({phase:'learnt',raised:change>0});
 },[pt.at]);
 const dir=turnWord(d>0?'lower':'raise',cwRaises);
 const state=d==null?'wait':Math.abs(d)<=tol?'ok':Math.abs(d)<=tol*3?'near':'far';
 const range=Math.max(0.3,Math.min(1,Math.abs(d||0)*1.3));
 const pos=d==null?50:50+Math.max(-1,Math.min(1,d/range))*50;
 const hist=(pt.history||[]).map(([,z])=>refZ==null?null:z-refZ).filter(v=>v!=null);
 return <section className={'lvlLive is-'+state} aria-live="polite">
  <div className="lvlLiveHead"><strong><Crosshair size={15}/> Live: {pt.name}</strong><small>Updated {ago(pt.at)}</small></div>
  <div className="lvlLiveMain">
   <div className="lvlBig">{fmt(d)}<small>mm</small></div>
   <div className="lvlAdvice">
    <span>{state==='wait'?'Measuring…':state==='ok'?<><Check size={16}/> Level with {refName}. Move on to the next knob.</>
     :d>0?<><ArrowDown size={16}/> Too high: lower this knob by {Math.abs(d).toFixed(2)} mm, {turnsText(pt.turns)}{dir&&<b> {dir}</b>}</>
     :<><ArrowUp size={16}/> Too low: raise this knob by {Math.abs(d).toFixed(2)} mm, {turnsText(pt.turns)}{dir&&<b> {dir}</b>}</>}</span>
    <small>Turn the knob a little, then wait for the next reading. If the number grows, turn the other way.</small>
   </div>
  </div>
  <div className="lvlGauge" role="img" aria-label={`Height ${fmt(d)} mm, target 0 within ±${tol} mm`}>
   <span className="lvlGaugeOk" style={{left:(50-tol/range*50)+'%',width:(tol/range*100)+'%'}}/>
   <span className="lvlGaugeZero"/>
   <span className="lvlGaugeMark" style={{left:pos+'%'}}/>
   <span className="lvlGaugeLbl l">−{range.toFixed(2)}</span><span className="lvlGaugeLbl c">0</span><span className="lvlGaugeLbl r">+{range.toFixed(2)}</span>
  </div>
  {hist.length>1&&<Spark values={hist} tol={tol}/>}
  {canControl&&<div className="lvlTeach">
   {!teach&&(cwRaises==null
    ?<><span>Which way does a clockwise turn move this bed? Teach it once and every tip says clockwise or anticlockwise.</span><button className="ftBtn small" disabled={pt.z==null} onClick={()=>setTeach({z0:pt.z,phase:'turn'})}>Teach turn direction</button></>
    :<><span>Clockwise <b>{cwRaises?'raises':'lowers'}</b> the bed on this printer (as you see the knob while turning it).</span><button className="ftBtn small" onClick={()=>setTeach({z0:pt.z,phase:'turn'})}>Teach again</button></>)}
   {teach?.phase==='turn'&&<><span><b>Turn this knob clockwise about ¼ turn</b>, as you see it while turning, then press Done.</span><button className="ftBtn small primary" onClick={()=>setTeach({...teach,phase:'wait',doneAt:Date.now()})}>Done turning</button><button className="ftBtn small" onClick={()=>setTeach(null)}>Cancel</button></>}
   {teach?.phase==='wait'&&<span><RefreshCw size={13} className="spin"/> Measuring the change…</span>}
   {teach?.phase==='small'&&<><span>The bed hardly moved. Turn it a bit more clockwise and press Done again.</span><button className="ftBtn small primary" onClick={()=>setTeach({...teach,phase:'wait',doneAt:Date.now()})}>Done turning</button><button className="ftBtn small" onClick={()=>setTeach(null)}>Cancel</button></>}
   {teach?.phase==='learnt'&&<><span><Check size={14}/> Learnt: clockwise <b>{teach.raised?'raises':'lowers'}</b> the bed. Tips now say which way to turn. Turn this knob back to level it.</span><button className="ftBtn small" onClick={()=>setTeach(null)}>OK</button></>}
  </div>}
  {canControl&&<div className="ftActions">
   <button className="ftBtn small" onClick={onStop}>Stop live</button>
   <button className="ftBtn small primary" onClick={onNext}>Next knob <ChevronRight size={13}/></button>
  </div>}
 </section>;
}

// Recent readings at this knob, so you can see the effect of each turn
function Spark({values,tol}){
 const W=300,H=54,P=4;
 const lim=Math.max(tol*2,...values.map(Math.abs));
 const y=v=>H/2-(v/lim)*(H/2-P);
 const x=i=>P+i*(W-2*P)/Math.max(1,values.length-1);
 return <svg className="lvlSpark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Last ${values.length} readings`}>
  <rect x="0" y={y(tol)} width={W} height={Math.max(1,y(-tol)-y(tol))} className="lvlSparkOk"/>
  <line x1="0" x2={W} y1={H/2} y2={H/2} className="lvlSparkZero"/>
  <polyline points={values.map((v,i)=>`${x(i)},${y(v)}`).join(' ')} className="lvlSparkLine"/>
  <circle cx={x(values.length-1)} cy={y(values.at(-1))} r="3.5" className="lvlSparkDot"/>
 </svg>;
}

// Top view of the bed: back at the top, front at the bottom
function BedMap({points,area,tol,onPick,preview,cwRaises}){
 if(!area)return null;
 const [x0,y0]=area.min,[x1,y1]=area.max;
 const px=x=>16+((x-x0)/Math.max(1,x1-x0))*68, py=y=>84-((y-y0)/Math.max(1,y1-y0))*68;
 return <div className="lvlBed">
  <span className="lvlBedLbl back">Back</span><span className="lvlBedLbl front">Front</span>
  {points.map((pt,i)=>{
   const st=pt.isRef?'is-ref':preview?'':pt.ok==null?'is-wait':pt.ok?'is-ok':Math.abs(pt.diff)<=tol*3?'is-near':'is-far';
   const Tag=onPick&&!pt.isRef?'button':'div';
   return <Tag key={i} type={Tag==='button'?'button':undefined} className={'lvlKnob '+st+(pt.isLive?' is-live':'')} style={{left:px(pt.x)+'%',top:py(pt.y)+'%'}}
    onClick={Tag==='button'?()=>onPick(i):undefined} aria-label={Tag==='button'?`Adjust ${pt.name} live`:undefined}>
    <strong>{pt.name}</strong>
    {preview?<small>{pt.isRef?'Reference':`${pt.x}, ${pt.y}`}</small>
     :pt.isRef?<small>Reference</small>
     :<><span className="lvlKnobVal">{fmt(pt.diff)}</span><small>{pt.action==='ok'?'Level':pt.action==='lower'||pt.action==='raise'?`${pt.action==='lower'?'Lower':'Raise'} · ${turnsText(pt.turns)}${turnWord(pt.action,cwRaises)?' '+turnWord(pt.action,cwRaises):''}`:'Waiting'}</small></>}
   </Tag>;
  })}
 </div>;
}

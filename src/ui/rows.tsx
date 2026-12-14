import {useState} from "react";
import { ArrowDown, ArrowRight, ArrowUp, Check, EyeOff } from "lucide-react";
import {ROWS,type RowId,type Preferences} from "../shared/types";
import {useProfile} from "./shared";

const names=new Intl.DisplayNames(["en"],{type:"language"});
const languages="af ar az be bg bn bo bs ca cs cy da de el en es et eu fa fi fil fr ga gd gl gu he hi hr hu hy id is it ja ka kk km kn ko ku la lt lv mk ml mn mr ms my ne nl no or pa pl ps pt ro ru si sk sl sq sr sv sw ta te th tr uk ur vi zh zu".split(" ").filter(code=>code.length===2);
const options=languages.sort((a,b)=>(names.of(a)??a).localeCompare(names.of(b)??b));
const rowIds=Object.keys(ROWS) as RowId[];

function label(id:RowId,settings:Preferences){
  if(id==="language") return `${names.of(settings.language)} Movies for You`;
  return ROWS[id];
}

export function Rows(){
  const {status,busy,go,post,run}=useProfile();
  const {preferences,preview,mode,favorite}=status;
  const [draft,setDraft]=useState(preferences);
  const [selected,setSelected]=useState<RowId>();
  const order=[...draft.rows,...rowIds.filter(id=>!draft.rows.includes(id))];
  const shown=selected && preferences.rows.includes(selected) ? selected : preferences.rows[0];
  const films=preview[shown]??[];
  function move(index:number,direction:number){
    const rows=[...draft.rows];
    const [item]=rows.splice(index,1);
    rows.splice(index+direction,0,item);
    setDraft({...draft,rows});
  }
  return <div className="stack">
    <section className="panel stack">
      <div className="between wrapline">
        <h2>Catalog preview</h2>
        <select value={shown} aria-label="Preview row" onChange={event=>setSelected(event.target.value as RowId)}>
          {preferences.rows.map(id=><option key={id} value={id}>{label(id,preferences)}</option>)}
        </select>
      </div>
      {mode==="discovery"&&<p>Discovery · Rate a few movies to start personalizing your picks.</p>}
      {mode==="exploration"&&<p>Exploratory picks · We’re trying different films while avoiding similarities to your lower ratings.</p>}
      {shown==="because"&&favorite&&<p>Based on your rating of <strong>{favorite}</strong>. {preferences.exposeFavorite?"This title is visible on your TV.":"This title stays private."}</p>}
      {films.length?<div className="picks">{films.map(film=><article key={film.id}>
        <img loading="lazy" src={film.poster} alt="" width={220} height={330} referrerPolicy="no-referrer"/>
        <h3>{film.name} <small>{film.release?.slice(0,4)}</small></h3>
        <p className="small">{film.reason}</p>
        <button type="button" className="plain" disabled={busy} onClick={()=>void run(()=>post("edit",{id:film.id,hidden:true}),"Movie hidden. Restore it in your library.")}><EyeOff/> Hide movie</button>
      </article>)}</div>:<p className="empty">{status.progress?"Preparing your recommendations…":"No matches for this row yet. Try another row or add ratings."}</p>}
    </section>
    <div className="split">
      <section className="panel stack">
        <h2>TV row order</h2>
        <p className="small">Choose at least one row. The arrows move enabled rows up or down.</p>
        <ol className="order">
          {order.map((id,index)=>{
            const enabled=draft.rows.includes(id);
            const name=label(id,draft);
            return <li key={id} className="between">
              <label className="line"><input type="checkbox" checked={enabled} disabled={busy||(enabled&&draft.rows.length===1)}
                onChange={()=>setDraft({...draft,rows:enabled?draft.rows.filter(r=>r!==id):[...draft.rows,id]})}/>{name}</label>
              {enabled&&<div className="line">
                <button className="bare" type="button" aria-label={`Move ${name} up`} disabled={busy||index===0} onClick={()=>move(index,-1)}><ArrowUp/></button>
                <button className="bare" type="button" aria-label={`Move ${name} down`} disabled={busy||index===draft.rows.length-1} onClick={()=>move(index,1)}><ArrowDown/></button>
              </div>}
            </li>;
          })}
        </ol>
      </section>
      <section className="panel stack">
        <h2>Personalize</h2>
        <label className="stack tight">Original language for the language row
          <select disabled={busy} value={draft.language} onChange={e=>setDraft({...draft,language:e.target.value})}>
            {(options.includes(draft.language)?options:[draft.language,...options]).map(code=><option key={code} value={code}>{names.of(code)}</option>)}
          </select>
        </label>
        <label className="stack tight">Exploration · {draft.exploration}%
          <input type="range" min="0" max="100" disabled={busy} value={draft.exploration} onChange={e=>setDraft({...draft,exploration:e.target.valueAsNumber})}/>
          <span className="between small"><span>Closer matches</span><span>More variety</span></span>
        </label>
        <label className="line"><input type="checkbox" disabled={busy} checked={draft.exposeFavorite} onChange={e=>setDraft({...draft,exposeFavorite:e.target.checked})}/>Show my favorite’s title in the “Because You Rated…” TV label</label>
        <p className="small">Anyone with your TV link can see that label. Explanations stay in this dashboard.</p>
        <button className="primary" type="button" disabled={busy} onClick={()=>void run(()=>post("preferences",draft),"Preferences saved. Refresh the add-on in your TV app if labels are cached.")}><Check/> Save preferences</button>
        <button type="button" disabled={busy} onClick={()=>go("Install")}>Connect your TV <ArrowRight/></button>
      </section>
    </div>
  </div>;
}

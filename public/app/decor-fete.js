// Cartes des annonces : même présentation pour toutes (titre, message, signature),
// avec un décor pour les fêtes (fleurs, feux d'artifice, guirlande) et une petite
// icône pour les annonces ordinaires (info, maintenance).
// Partagé par l'application et l'espace administrateur (aperçu). Tout est
// dessiné ici en SVG : aucune image à télécharger. Les textes passent toujours
// par textContent.
(()=>{
let n=0; // identifiants de dégradés uniques dans la page
const G=(id,a,b,c)=>`<radialGradient id="${id}" gradientUnits="userSpaceOnUse" cx="0" cy="0" r="30"><stop offset="0" stop-color="${a}"/><stop offset=".38" stop-color="${b}"/><stop offset="1" stop-color="${c}"/></radialGradient>`;
const defs=(k)=>`<defs>${G(k+'r','#8e0f2f','#e0334f','#ff7a70')}${G(k+'o','#b8361a','#f26b3a','#ffb27a')}${G(k+'p','#a3195b','#ea5f9a','#ffb3d1')}${G(k+'w','#ffb21e','#ffe08a','#ffffff')}
<linearGradient id="${k}l" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#17694e"/><stop offset="1" stop-color="#4fb286"/></linearGradient></defs>`;
const at=(x,y,s,r,g)=>`<g transform="translate(${x} ${y}) rotate(${r}) scale(${s})">${g}</g>`;
const rep=(k,f)=>Array.from({length:k},(_,i)=>f(i)).join('');
// hibiscus : 5 pétales larges ondulés, long pistil doré
const hib=(k,c)=>rep(5,i=>`<g transform="rotate(${i*72})"><path d="M0 0C-9-6-17-15-14-24C-12-29-7-28-4-30C-1-32 3-32 6-29C10-29 15-26 15-20C15-12 8-5 0 0Z" fill="url(#${k}${c})" stroke="#fff" stroke-opacity=".35" stroke-width=".7"/><path d="M0-5C-1-12-3-18-5-23M0-5C1-13 2-19 3-25M0-5C3-11 7-16 9-20" stroke="#7d0d2b" stroke-opacity=".22" stroke-width=".8" fill="none"/></g>`)
 +`<path d="M0 0C5-3 11-9 15-17" stroke="#ffd98a" stroke-width="2.4" stroke-linecap="round" fill="none"/>`+[[15,-17],[12,-16],[17,-14],[13,-12],[16,-20],[10,-12]].map(([x,y])=>`<circle cx="${x}" cy="${y}" r="1.7" fill="#ffc933"/>`).join('');
// frangipanier : 5 pétales en hélice, blanc à cœur jaune
const fra=(k)=>rep(5,i=>`<path transform="rotate(${i*72})" d="M0 0C-9-7-11-20-3-27C6-29 12-20 8-10C6-5 3-2 0 0Z" fill="url(#${k}w)" stroke="#e9c9a8" stroke-width=".6"/>`);
const pet=(c,m)=>rep(5,i=>`<ellipse transform="rotate(${i*72})" cy="-6" rx="4.6" ry="6" fill="${c}"/>`)+`<circle r="3" fill="${m}"/>`;
const leaf=(k)=>`<path d="M0 0C12-13 34-13 48 0C34 11 12 11 0 0Z" fill="url(#${k}l)"/><path d="M2 0H44M12 0l6-6M12 0l6 5M22 0l6-6M22 0l6 5M32 0l5-4M32 0l5 4" stroke="#fff" stroke-opacity=".35" stroke-width=".9" fill="none"/>`;
const palm=(k)=>rep(8,i=>`<path d="M${i*7} 0q9-3 13-${17-i*1.4}q-11 3-13 ${17-i*1.4}zM${i*7} 0q9 3 13 ${17-i*1.4}q-11-3-13-${17-i*1.4}z" fill="url(#${k}l)"/>`)+`<path d="M0 0H66" stroke="#17694e" stroke-width="1.6"/>`;
const svg=(w,h,cls,b)=>`<svg class="${cls}" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">${b}</svg>`;
const bouquet=(cls,flip)=>{const k='d'+(++n);return svg(176,112,cls,defs(k)+`<g${flip?' transform="translate(176 0) scale(-1 1)"':''}>`
 +at(20,40,1.15,-4,palm(k))+at(16,62,1.05,28,palm(k))+at(60,22,.85,-14,leaf(k))+at(56,60,.8,22,leaf(k))+at(6,84,.9,40,leaf(k))
 +at(104,20,.9,10,pet('#ffb3d1','#f26b3a'))+at(122,44,.75,0,pet('#ffd166','#e0334f'))+at(98,68,.8,0,pet('#ff9b85','#ffd166'))
 +at(76,40,.8,20,fra(k))+at(30,72,.78,-12,fra(k))+at(36,28,1.12,-18,flip?hib(k,'p'):hib(k,'r'))+at(64,72,.62,30,flip?hib(k,'r'):hib(k,'o'))+at(6,48,.7,40,flip?hib(k,'o'):hib(k,'p'))+`</g>`)};
const burst=(x,y,r,c,d,m=16)=>rep(m,i=>{const a=i*2*Math.PI/m,p=(q)=>`${(x+Math.cos(a)*r*q).toFixed(1)} ${(y+Math.sin(a)*r*q).toFixed(1)}`;const e=p(1).split(' ');return `<path d="M${p(.28)}L${p(.82)}" stroke="${i%2?c:d}" stroke-width="1.7" stroke-linecap="round" stroke-opacity=".9"/><circle cx="${e[0]}" cy="${e[1]}" r="1.8" fill="${i%2?d:c}"/>`})+`<circle cx="${x}" cy="${y}" r="2.6" fill="#fff"/>`;
const stars=(l)=>l.map(([x,y,r])=>`<path transform="translate(${x} ${y}) scale(${r})" d="M0-4L1-1L4 0L1 1L0 4L-1 1L-4 0L-1-1Z" fill="#ffe08a"/>`).join('');
const feu=(cls,flip)=>svg(176,116,cls,flip?burst(116,56,40,'#ffd166','#ff8a5c',18)+burst(52,34,22,'#7cc4ff','#ffffff',12)+burst(66,88,15,'#ff9ac2','#ffd166',10)+stars([[20,70,1],[150,104,1.2],[84,14,1],[18,18,.7]])
 :burst(52,50,38,'#ff8a5c','#ffd166',18)+burst(118,30,20,'#2dd4bf','#ffffff',12)+burst(108,82,16,'#ff9ac2','#ffffff',10)+stars([[16,98,1.1],[150,66,1],[88,14,.9],[158,14,.7]]));
const guir=()=>{const k='d'+(++n),id=k+'t';const y=(x)=>14+30*Math.sin(Math.PI*x/180);
 let g=`<path d="M0 14Q90 74 180 14" fill="none" stroke="#17694e" stroke-width="2.4"/>`;
 for(let i=0;i<18;i++){const x=5+i*10,t=x/180,yy=(1-t)**2*14+2*t*(1-t)*74+t*t*14,s=(74-14)*2*(1-2*t)/180*57.3*.6;g+=at(x,yy,.34,s+(i%2?-42:42),leaf(k))}
 const q=(x)=>{const t=x/180;return (1-t)**2*14+2*t*(1-t)*74+t*t*14};
 [[34,'#ffd166'],[66,'#ff8a5c'],[114,'#2dd4bf'],[146,'#ff9ac2']].forEach(([x,c])=>{const Y=q(x);g+=`<circle cx="${x}" cy="${Y+15}" r="11" fill="${c}" opacity=".22"/><rect x="${x-2.5}" y="${Y+3}" width="5" height="5" rx="1" fill="#46566d"/><path d="M${x-3} ${Y+8}h6c4 5 2 13-3 14c-5-1-7-9-3-14z" fill="${c}"/>`});
 g+=at(18,q(18),.4,10,hib(k,'o'))+at(50,q(50),.42,0,fra(k))+at(90,q(90),.62,-10,hib(k,'r'))+at(130,q(130),.42,30,fra(k))+at(162,q(162),.4,-20,hib(k,'p'))+at(0,16,.46,0,fra(k))+at(180,16,.46,0,fra(k));
 return `<svg class="g" width="100%" height="84" aria-hidden="true">${defs(k)}<defs><pattern id="${id}" width="180" height="84" patternUnits="userSpaceOnUse">${g}</pattern></defs><rect width="100%" height="84" fill="url(#${id})"/></svg>`};
const css=`.fete-box{container-type:inline-size;margin-bottom:14px}
.fete{position:relative;overflow:hidden;border-radius:20px;padding:114px 20px 20px;text-align:center;border:1px solid;box-shadow:0 2px 8px rgba(12,35,64,.08)}
.fete svg{position:absolute;top:0;pointer-events:none}.fete svg.a,.fete svg.g{left:0}.fete svg.b{right:0}
.fete-titre{display:block;font-family:Sora,sans-serif;font-weight:700;font-size:22px;line-height:1.25;letter-spacing:-.02em;margin:0 0 8px;overflow-wrap:anywhere}
.fete-texte{margin:0 auto;font-size:15px;line-height:1.55;max-width:62ch;overflow-wrap:anywhere;white-space:pre-line}
.fete-signe{margin-top:12px;font-size:13px;font-weight:600}
.fete button.fete-x{position:absolute;z-index:2;right:6px;top:6px;width:44px;height:44px;padding:0;border:0;background:none;display:grid;place-items:center;cursor:pointer}
.fete-x span{width:34px;height:34px;border-radius:50%;display:grid;place-items:center;background:rgba(255,255,255,.94);color:#0f1b2d;font-size:14px;font-weight:700;line-height:1;box-shadow:0 1px 5px rgba(12,35,64,.25)}
.fete.fleurs{background:linear-gradient(180deg,#ffe9dc,#fff8f3 60%,#fff);border-color:#ffd9c6;color:#46566d}.fete.fleurs .fete-titre{color:#a81f43}.fete.fleurs .fete-signe{color:#b0452a}
.fete.feux{background:linear-gradient(180deg,#071a33,#0c2340 45%,#1b4c86);border-color:#1f5596;color:#dbe6f6;padding-top:122px}.fete.feux .fete-titre{color:#ffd166}.fete.feux .fete-signe{color:#ffb596}
.fete.guirlande{background:#fff;border-color:#dfe7f2;color:#46566d;padding-top:94px}.fete.guirlande .fete-titre{color:#0c2340}.fete.guirlande .fete-signe{color:#17694e}
.fete.info,.fete.maintenance{padding-top:72px;background:var(--surface-1,#fff);border-color:rgba(47,123,224,.28);color:var(--text-secondary,#46566d)}.fete.maintenance{border-color:rgba(242,107,58,.4)}
.fete.info .fete-titre,.fete.maintenance .fete-titre{color:var(--text-primary,#0c2340)}.fete.info .fete-signe{color:var(--primary,#2f7be0)}.fete.maintenance .fete-signe{color:var(--accent,#f26b3a)}
.fete-icone{position:absolute;top:18px;left:50%;margin-left:-22px;width:44px;height:44px;border-radius:50%;display:grid;place-items:center;color:var(--primary,#2f7be0);background:rgba(47,123,224,.13)}.maintenance .fete-icone{color:var(--accent,#f26b3a);background:rgba(242,107,58,.14)}.fete .fete-icone svg{position:static}
.fete.info .fete-x span,.fete.maintenance .fete-x span{background:none;color:var(--text-secondary,#46566d);box-shadow:none}
@container (min-width:700px){.fete.fleurs,.fete.feux{padding:26px 190px 24px;min-height:118px}.fete-texte{font-size:16px}}
.fete-mini{height:54px;overflow:hidden;position:relative;border-radius:inherit}.fete-mini .fete{position:absolute;left:0;top:0;height:160px;transform:scale(.36);transform-origin:0 0;border-radius:0;border:0;box-shadow:none}
.fete-mini{container-type:inline-size}.fete-mini .fete{width:277.8cqw}`;
// Icônes Lucide (licence ISC) : mégaphone, clé à molette.
const ICONES={info:'<path d="m3 11 18-5v12L3 14z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',maintenance:'<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>'};
const icone=(k)=>`<div class="fete-icone" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONES[k]}</svg></div>`;
function style(){
  if(document.getElementById('feteCss')) return;
  const s=document.createElement('style');s.id='feteCss';s.textContent=css;document.head.append(s);
}
function fond(kind){
  style();
  const d=document.createElement('div');
  d.className='fete '+(['feux','guirlande','info','maintenance'].includes(kind)?kind:'fleurs');
  d.innerHTML=ICONES[kind]?icone(kind):kind==='feux'?feu('a')+feu('b',1):kind==='guirlande'?guir():bouquet('a')+bouquet('b',1);
  return d;
}
/** Vignette du décor seul, pour le choisir. */
window.feteVignette=(kind)=>{const m=document.createElement('div');m.className='fete-mini';m.append(fond(kind));return m};
/** Carte complète. decor : un décor de fête, 'info' ou 'maintenance'. onClose absent = pas de croix. */
window.feteCarte=({decor,title,message,signature,closeLabel,onClose})=>{
  const box=document.createElement('div');box.className='fete-box';
  const d=fond(decor);
  const add=(tag,cls,text)=>{const e=document.createElement(tag);e.className=cls;e.textContent=text;d.append(e);return e};
  add('strong','fete-titre',title);add('div','fete-texte',message);add('div','fete-signe',signature);
  if(onClose){
    const x=add('button','fete-x','');x.type='button';x.setAttribute('aria-label',closeLabel);
    const s=document.createElement('span');s.textContent='✕';s.setAttribute('aria-hidden','true');x.append(s);
    x.addEventListener('click',()=>onClose(box));
  }
  box.append(d);return box;
};
})();

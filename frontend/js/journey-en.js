(()=>{'use strict';
const $=id=>document.getElementById(id),esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const skillWord=n=>n===1?'skill':'skills';
const levels=['Not rated','With the instructor','With prompts','Independently, with mistakes','Correct and stable','Confident and independent'];
const feelings={hard:'It was difficult',clear:'It got clearer',confident:'I feel confident'};
const TG='https://t.me/green_time_drive_bot';
const SITE='https://greentime.luxe';
const WA='https://wa.me/77078810848?text='+encodeURIComponent('Hello! I would like to book a driving lesson at GREENTIME.');
const CTA_HTML='<a class="button primary" href="'+TG+'" target="_blank" rel="noopener">Book on Telegram ↗</a><a class="button wa" href="'+WA+'" target="_blank" rel="noopener">Book on WhatsApp</a>';
const txLabel=v=>v==='automatic'?' · automatic':v==='manual'?' · manual':'';
let data,extras,achievement,lastTrigger,formatReplies;
const date=s=>{const d=new Date(s+'T12:00:00');return isNaN(d)?s:d.toLocaleDateString('en-GB',{day:'numeric',month:'long'})};
function flatten(h){return Object.entries(h.ratings||{}).flatMap(([cat,vs])=>{const c=data.categories.find(c=>c.id===cat);return c?Object.entries(vs).filter(([i,v])=>c.skills[i]&&Number.isInteger(v)&&v>=1&&v<=5).map(([i,v])=>({key:cat+':'+i,name:c.skills[i].name,value:v})):[]})}
function compareSkills(){const map=new Map;[...data.history].reverse().forEach(h=>flatten(h).forEach(s=>{const p=map.get(s.key);if(p){p.last=s.value;p.lastDate=h.date;p.count++}else map.set(s.key,{...s,first:s.value,last:s.value,firstDate:h.date,lastDate:h.date,count:1})}));return [...map.values()].filter(s=>s.count>1).sort((a,b)=>(b.last-b.first)-(a.last-a.first))}
function recap(icon,label,title,desc){return '<article class="recap"><span class="recap-icon" aria-hidden="true">'+icon+'</span><p class="eyebrow">'+esc(label)+'</p><h3>'+esc(title)+'</h3><p>'+esc(desc)+'</p></article>'}
function render(){
const firstName=data.name?.trim().split(/\s+/)[0]||'Friend';$('greeting').textContent=firstName+', this is your journey.';
$('visits').textContent='Lessons completed: '+data.completed_visits+' · Skills assessed: '+data.assessed_skills;
const comparisons=compareSkills(),growth=comparisons.filter(s=>s.last>s.first);
$('heroLead').textContent=growth.length?'Your lessons add up to a result. Here you can see what is already improving and what you are working on now.':'Your journey will appear here: first attempts, new skills and small wins after every lesson.';
const upcoming=extras.upcoming;
renderNextStrip(upcoming);
const last=data.history[0],rated=last?flatten(last):[],prior=new Map;[...data.history.slice(1)].reverse().forEach(h=>flatten(h).forEach(s=>prior.set(s.key,s.value)));
const improved=rated.filter(s=>prior.has(s.key)&&s.value>prior.get(s.key)).sort((a,b)=>(b.value-prior.get(b.key))-(a.value-prior.get(a.key)));
const best=[...rated].sort((a,b)=>b.value-a.value)[0],focus=[...rated].filter(s=>s.value<4).sort((a,b)=>a.value-b.value)[0];
$('lastDate').textContent=last?date(last.date)+' · '+last.time:'First lesson ahead';
$('recap').innerHTML=recap('✓','Going well',best?best.name:'Your strengths will appear here',best?levels[best.value]:'After a completed lesson the instructor can rate your skills.')+recap('↗','Changed',improved[0]?improved[0].name:rated.length?'Start of your journey':'Results ahead',improved[0]?levels[prior.get(improved[0].key)]+' → '+levels[improved[0].value]:rated.length?'New ratings will show the changes. No growth in re-assessed skills has been recorded for this lesson yet.':'A comparison will appear once a skill has been rated again.')+recap('◎','Worth repeating',focus?focus.name:rated.length?'Keep reinforcing your skills':'Everything at your own pace',focus?levels[focus.value]+'. Discuss with your instructor what to focus on.':rated.length?'No skills rated below 4 in this lesson.':'Your instructor will help set the first milestone.');
$('instructorNote').innerHTML='<span class="quote" aria-hidden="true">“</span><div><p>'+esc(last?.comment||'After the lesson your instructor's comment will appear here, if they leave one.')+'</p><small>'+esc(last?.instructor||'GREENTIME')+(last?' · '+esc(date(last.date)):'')+'</small></div>';
const history=[...data.history].reverse();
const completedStop=(h,i)=>'<button class="stop '+(i===history.length-1?'latest':'')+'" data-lesson="'+(history.length-1-i)+'" aria-label="Lesson '+(i+1)+', '+esc(date(h.date))+'"><span class="stop-node">'+(i+1)+'</span><small>'+esc(date(h.date))+'</small><strong>'+(i>=9?'Extra lesson':i===history.length-1?'Latest lesson':'Lesson '+(i+1))+'</strong><span class="stop-caption">'+esc(h.instructor)+'<br>'+flatten(h).length+' skills assessed ↗</span></button>';
const plannedStops=Array.from({length:Math.max(0,9-history.length)},(_,i)=>{
 const n=history.length+i+1,next=i===0;
 const tag=next?'a':'div';
 return '<'+tag+' class="stop planned"'+(next?' href="'+TG+'" target="_blank" rel="noopener"':'')+'><span class="stop-node">'+n+'</span><small>'+(next&&upcoming?esc(date(upcoming.date)):'Ahead')+'</small><strong>Lesson '+n+'</strong><span class="stop-caption">'+(next?(upcoming?esc(upcoming.time)+' · '+(upcoming.status==='pending'?'Awaiting confirmation':'Scheduled'):'Book on Telegram ↗'):'Practice with an instructor')+'</span></'+tag+'>';
}).join('');
const examStop='<div class="stop planned exam-stop"><span class="stop-node">10</span><small>Milestone · when ready</small><strong>Driving exam</strong><span class="stop-caption">After preparation and practising all elements</span></div>';
$('route').innerHTML=history.slice(0,9).map(completedStop).join('')+plannedStops+examStop+history.slice(9).map((h,i)=>completedStop(h,i+9)).join('');

const currentGoal=last?extras.notes[String(last.booking_id)]?.goal:'';
$('goal').innerHTML='<span class="goal-icon" aria-hidden="true">◎</span><p class="eyebrow">NEXT GOAL</p><h2>'+esc(currentGoal||'Set a milestone with your instructor')+'</h2><p class="muted">'+(currentGoal?'One clear step to focus on in the next lesson.':'Your instructor can leave a goal here after a lesson. It helps you focus on what matters most to you now.')+'</p><span class="goal-from">'+(currentGoal?'Goal from your instructor · '+esc(last.instructor):'A personal plan, no rush')+'</span>';
$('reflectionContext').textContent=last?'Lesson '+date(last.date)+. This is your self-assessment — it does not change skill ratings. Your instructor will see it in the history.:'After your first completed lesson you can leave an impression and a question for your instructor here.';
formatReplies=n=>(n?.replies||[]).map(r=>'<div class="feedback-reply"><strong>Instructor reply · '+esc(r.instructor)+'</strong><p>'+esc(r.body)+'</p><small>In reply to your message: '+esc(r.question)+'</small></div>').join('');
$('instructorReplies').innerHTML=last?formatReplies(extras.notes[String(last.booking_id)]):'';
$('reflectionForm').hidden=!last;
if(last){const n=extras.notes[String(last.booking_id)]||{};const input=document.querySelector('input[name="feeling"][value="'+(Object.hasOwn(feelings,n.feeling)?n.feeling:'hard')+'"]');if(n.feeling)input.checked=true;$('reflectionText').value=n.reflection||'';if(n.feeling)$('reflectionStatus').textContent='Your impression has been saved. You can update it.'}
$('coverage').textContent=data.assessed_skills+' of '+data.total_skills+' assessed';
const icons={city:'↗',site:'⊞',advanced:'◇',defensive:'◈',drift:'⌁',vehicle:'⚙'};
$('skillMap').innerHTML=data.categories.map(c=>{const assessed=c.skills.filter(s=>s.rating!=null),strong=assessed.filter(s=>s.rating>=4).length;return '<details class="skill-group"><summary><span class="category-icon" aria-hidden="true">'+(icons[c.id]||'◎')+'</span><span class="expand" aria-hidden="true">+</span><h3>'+esc(c.shortTitle)+'</h3><p class="skill-caption">'+(assessed.length?strong+' of '+assessed.length+' assessed — stable or confident':'Not rated yet')+'</p><div class="segments" aria-hidden="true">'+Array.from({length:5},(_,i)=>'<span class="'+(assessed.length&&i<Math.round(assessed.reduce((n,s)=>n+s.rating,0)/assessed.length)?'filled':'')+'"></span>').join('')+'</div></summary><div class="skill-list">'+c.skills.map(s=>'<div class="skill-row"><strong>'+esc(s.name)+'</strong><span class="'+(s.rating>=4?'mastered':'')+'">'+esc(levels[s.rating??0])+(s.rating!=null?' · '+s.rating+'/5':'')+'</span></div>').join('')+'</div></details>'}).join('');
$('comparison').innerHTML=comparisons.length?comparisons.map(s=>'<div class="comparison-row"><strong>'+esc(s.name)+'</strong><div class="before"><small>'+esc(date(s.firstDate))+'</small>'+esc(levels[s.first])+'</div><span class="arrow" aria-hidden="true">→</span><div class="after '+(s.last<s.first?'needs-practice':'')+'"><small>'+esc(date(s.lastDate))+'</small>'+esc(levels[s.last])+'</div></div>').join(''):'<p class="empty-state">Not enough repeat ratings yet. When your instructor rates the same skill in different lessons, a comparison will appear here.</p>';
$('scoreDescription').textContent='Current result: '+(data.score??'—')+' out of 100. Calculated only from assessed skills. It also changes when new exercises are added and does not mean you are ready for the exam.';
$('scoreSeries').innerHTML=data.series.map(s=>'<div class="score-point">'+esc(date(s.date))+'<b>'+esc(s.score??'—')+' <small>/ 100</small></b></div>').join('')||'No ratings yet.';
const earned=data.categories.flatMap(c=>c.skills.filter(s=>s.rating>=4).map(s=>({...s,category:c.shortTitle}))).sort((a,b)=>b.rating-a.rating);
achievement=earned[0]||null;
renderAchievement();
$('status').hidden=true;$('content').hidden=false;
}
function openLesson(i,trigger){const h=data.history[i];if(!h)return;lastTrigger=trigger;const n=extras.notes[String(h.booking_id)]||{};$('lessonDetail').innerHTML='<h2>Lesson '+(data.history.length-i)+'</h2><p class="lesson-meta">'+esc(date(h.date))+' · '+esc(h.time)+' · '+esc(h.instructor)+'</p>'+flatten(h).map(s=>'<div class="lesson-skill"><strong>'+esc(s.name)+'</strong><span>'+esc(levels[s.value])+' · '+s.value+'/5</span></div>').join('')+(!flatten(h).length?'<p class="empty">No skills were rated in this lesson.</p>':'')+(h.comment?'<p class="lesson-comment">'+esc(h.comment)+'</p>':'')+(n.goal?'<p class="muted"><b>Goal after the lesson:</b> '+esc(n.goal)+'</p>':'')+(n.feeling?'<p class="muted"><b>Your impression:</b> '+esc(feelings[n.feeling])+'</p>':'')+(n.reflection?'<p class="lesson-comment">'+esc(n.reflection)+'</p>':'')+formatReplies(n);$('lessonDialog').showModal()}
$('route').onclick=e=>{const b=e.target.closest('[data-lesson]');if(b)openLesson(Number(b.dataset.lesson),b)};
$('closeLesson').onclick=()=>$('lessonDialog').close();$('lessonDialog').addEventListener('close',()=>lastTrigger?.focus());$('lessonDialog').onclick=e=>{if(e.target===$('lessonDialog')){const r=e.target.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)e.target.close()}};
$('reflectionForm').onsubmit=async e=>{e.preventDefault();const btn=e.target.querySelector('button');btn.disabled=true;$('reflectionStatus').textContent='Saving…';try{const body={feeling:new FormData(e.target).get('feeling'),reflection:$('reflectionText').value};const id=data.history[0].booking_id;const r=await fetch('/api/profile/reflection/'+id,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error(r.status===401?'Please sign in again.':'Could not save. Please try again.');extras.notes[String(id)]={...extras.notes[String(id)],...body};$('reflectionStatus').textContent='Saved. Your instructor will see your impression in the history.'}catch(e){$('reflectionStatus').textContent=e.message}finally{btn.disabled=false}};
/* ---------- Следующее занятие: карточка и запись ---------- */
function renderNextStrip(upcoming){
  const el=$('upcoming');
  if(upcoming){
    el.innerHTML='<div class="next-card"><span class="next-icon" aria-hidden="true">↗</span><div class="next-card__body"><p class="eyebrow">NEXT LESSON</p><h3>'+esc(date(upcoming.date))+' at '+esc(upcoming.time)+'</h3><p>'+esc(upcoming.instructor||'GREENTIME')+txLabel(upcoming.transmission)+' · '+(upcoming.status==='pending'?'awaiting confirmation':upcoming.status==='in_progress'?'lesson in progress':'confirmed')+'</p></div><div class="next-card__actions"><a class="button primary" href="'+TG+'" target="_blank" rel="noopener">My bookings ↗</a><a class="button wa" href="'+WA+'" target="_blank" rel="noopener">Message on WhatsApp</a></div></div>';
  }else{
    el.innerHTML='<div class="next-card"><span class="next-icon" aria-hidden="true">✚</span><div class="next-card__body"><p class="eyebrow">NEXT STEP</p><h3>No next lesson booked yet</h3><p>There are open slots this week. Send a request on Telegram or WhatsApp — we will find a time and instructor for you.</p></div><div class="next-card__actions">'+CTA_HTML+'</div></div>';
  }
}

/* ---------- Блок маленьких побед и карточка прогресса ---------- */
function renderAchievement(){
  const el=$('achievement');
  if(!achievement){
    el.classList.add('achievement-panel--empty');
    el.innerHTML='<div><p class="eyebrow">SMALL WINS — A BIG JOURNEY</p><h2>Your first confident result is still ahead</h2><p>After the first lesson your instructor will rate your skills and your personal progress will appear here to share. You can book your first lesson right now.</p></div><div class="achievement-panel__actions">'+CTA_HTML+'</div>';
    return;
  }
  el.classList.remove('achievement-panel--empty');
  el.innerHTML='<div><p class="eyebrow">SMALL WINS — A BIG JOURNEY</p><h2>'+esc(achievement.name)+'</h2><p>'+esc(levels[achievement.rating])+. Instructor rating: +achievement.rating+' out of 5. Create a beautiful progress card and share your result — or download it as a keepsake.</p></div><div class="achievement-panel__actions"><button class="button primary" id="openShare" type="button">Share progress</button><button class="button dark" id="saveAchievement" type="button">Download card ↓</button></div>';
  $('openShare').onclick=openShare;
  $('saveAchievement').onclick=async()=>{const btn=$('saveAchievement');btn.disabled=true;const old=btn.textContent;btn.textContent='Downloading…';try{await saveCard()}catch(e){}finally{btn.disabled=false;btn.textContent=old}};
}

let cardBlob=null,cardUrl=null,cardBusy=null;
function firstName(){return ((data&&data.name)||'').trim().split(/\s+/)[0]||''}
function shareMessage(){
  const ach=achievement?('Skill “'+achievement.name+'” — '+achievement.rating+' out of 5 at GREENTIME driving school. '):('My progress at GREENTIME driving school: '+data.completed_visits+' lessons, '+data.assessed_skills+' skills assessed. ');
  return (firstName()?firstName()+': ':'')+ach+'Learning to drive in Pavlodar. Join me: '+SITE+' #GREENTIME #driving school #Pavlodar';
}
function roundRect(c,x,y,w,h,r){c.beginPath();c.moveTo(x+r,y);c.arcTo(x+w,y,x+w,y+h,r);c.arcTo(x+w,y+h,x,y+h,r);c.arcTo(x,y+h,x,y,r);c.arcTo(x,y,x+w,y,r);c.closePath()}
function wrapText(c,text,x,y,maxWidth,lineHeight){const words=String(text).split(' ');let line='';for(const word of words){const test=line?line+' '+word:word;if(c.measureText(test).width>maxWidth&&line){c.fillText(line,x,y);line=word;y+=lineHeight}else line=test}if(line)c.fillText(line,x,y);return y}
function buildCardCanvas(){
  const W=1080,H=1350,canvas=document.createElement('canvas');canvas.width=W;canvas.height=H;const c=canvas.getContext('2d');
  const g=c.createLinearGradient(0,0,W,H);g.addColorStop(0,'#0b1714');g.addColorStop(1,'#173127');c.fillStyle=g;c.fillRect(0,0,W,H);
  const rg=c.createRadialGradient(900,150,10,900,150,460);rg.addColorStop(0,'rgba(185,237,133,.18)');rg.addColorStop(1,'rgba(185,237,133,0)');c.fillStyle=rg;c.fillRect(380,0,700,650);
  c.fillStyle='#b9ed85';c.font='600 46px Unbounded';c.fillText('GREENTIME',80,124);
  c.fillStyle='#a8bfae';c.font='600 24px Manrope';c.fillText('DRIVING SCHOOL · PAVLODAR',80,172);
  c.fillStyle='#7f978a';c.font='700 21px Manrope';c.fillText('MY DRIVING JOURNEY',80,226);
  const nm=firstName();
  if(nm){c.textAlign='right';c.fillStyle='#e8f2e4';c.font='600 26px Manrope';c.fillText(nm,1000,172);c.fillStyle='#7f978a';c.font='20px Manrope';c.fillText('GREENTIME student',1000,206);c.textAlign='left'}
  c.fillStyle='#ffffff';c.font='500 58px Unbounded';c.fillText('I am',80,330);c.fillText('getting better.',80,410);
  if(achievement){
    const bx=880,by=330,r=112;
    c.fillStyle='rgba(185,237,133,.14)';c.beginPath();c.arc(bx,by,r,0,Math.PI*2);c.fill();
    c.strokeStyle='rgba(185,237,133,.55)';c.lineWidth=3;c.stroke();
    c.textAlign='center';c.fillStyle='#b9ed85';c.font='600 64px Unbounded';c.fillText(achievement.rating+'/5',bx,by+18);
    c.fillStyle='#a8bfae';c.font='600 22px Manrope';c.fillText('RATING',bx,by+58);c.textAlign='left';
  }
  c.fillStyle='#d9ead8';c.font='600 42px Manrope';const y=wrapText(c,achievement?achievement.name:'My progress',80,500,780,56);
  if(achievement){
    c.fillStyle='#b9ed85';c.font='600 30px Manrope';c.fillText('Instructor rating · '+achievement.rating+' out of 5',80,y+64);
    c.fillStyle='#a8bfae';c.font='25px Manrope';c.fillText(levels[achievement.rating],80,y+108);
  }
  const sc=(data.score==null||data.score==='')?'—':data.score;
  const stats=[['LESSONS',String(data.completed_visits)],['SKILLS ASSESSED',data.assessed_skills+' of '+data.total_skills],['RESULT',sc+' / 100']];
  const top=760,cardW=310,cardH=150;
  stats.forEach(([label,value],i)=>{const x=80+i*(cardW+20);c.fillStyle='rgba(255,255,255,.06)';c.strokeStyle='rgba(185,237,133,.22)';c.lineWidth=2;roundRect(c,x,top,cardW,cardH,20);c.fill();c.stroke();c.fillStyle='#8fa89a';c.font='700 20px Manrope';c.fillText(label,x+24,top+44);c.fillStyle='#ffffff';c.font='600 34px Unbounded';c.fillText(String(value),x+24,top+104)});
  c.fillStyle='#b9ed85';c.font='600 40px Unbounded';c.fillText('Practice changes everything.',80,1024);
  c.strokeStyle='rgba(255,255,255,.14)';c.lineWidth=2;c.beginPath();c.moveTo(80,1080);c.lineTo(1000,1080);c.stroke();
  c.fillStyle='#e8f2e4';c.font='600 28px Manrope';c.fillText('Join me too → greentime.luxe',80,1132);
  c.fillStyle='#9db3a5';c.font='24px Manrope';c.fillText('Telegram: @green_time_drive_bot · Instagram: @autodrom.greentime',80,1174);
  c.fillStyle='#7f978a';c.font='20px Manrope';c.fillText('GREENTIME · Pavlodar · 5 Bratyev Dyusembinov St',80,1212);
  c.fillStyle='rgba(255,255,255,.04)';c.fillRect(0,1246,W,104);
  c.strokeStyle='rgba(185,237,133,.45)';c.lineWidth=3;c.beginPath();c.moveTo(0,1246);c.lineTo(W,1246);c.stroke();
  c.fillStyle='#7f978a';c.font='600 20px Manrope';c.textAlign='center';c.fillText('YOUR PACE. YOUR PRACTICE. YOUR RESULT.',W/2,1302);c.textAlign='left';
  return canvas;
}
function getCardBlob(){
  if(cardBlob)return Promise.resolve(cardBlob);
  if(cardBusy)return cardBusy;
  cardBusy=(async()=>{await document.fonts.ready;const canvas=buildCardCanvas();const blob=await new Promise(r=>canvas.toBlob(r,'image/png'));if(!blob)throw Error('card');cardBlob=blob;if(cardUrl)URL.revokeObjectURL(cardUrl);cardUrl=URL.createObjectURL(blob);return blob})();
  return cardBusy;
}
async function saveCard(){
  await getCardBlob();
  const a=document.createElement('a');a.href=cardUrl;a.download='GREENTIME-progress.png';document.body.appendChild(a);a.click();a.remove();
}
async function shareFiles(text){
  const file=new File([cardBlob],'greentime-progress.png',{type:'image/png'});
  if(navigator.canShare&&navigator.canShare({files:[file]})){
    try{await navigator.share({files:[file],text});return true}catch(e){if(e&&e.name==='AbortError')return true}
    try{await navigator.share({files:[file]});return true}catch(e){if(e&&e.name==='AbortError')return true}
  }
  return false;
}
async function openShare(){
  const dlg=$('shareDialog');$('shareStatus').textContent='Preparing your card…';$('sharePreview').removeAttribute('src');
  try{
    await getCardBlob();
    $('sharePreview').src=cardUrl;
    $('shareTg').href='https://t.me/share/url?url='+encodeURIComponent(SITE)+'&text='+encodeURIComponent(shareMessage());
    $('shareWa').href='https://wa.me/?text='+encodeURIComponent(shareMessage());
    $('shareStatus').textContent='';
    if(!dlg.open)dlg.showModal();
  }catch(e){$('shareStatus').textContent='Could not create the card. Please try again.'}
}
async function shareNative(){
  try{
    await getCardBlob();
    if(await shareFiles(shareMessage()))return;
    if(navigator.share){await navigator.share({title:'My progress at GREENTIME',text:shareMessage(),url:SITE});return}
    await saveCard();$('shareStatus').textContent='Card saved. Please post it to social media manually.';
  }catch(e){if(!e||e.name!=='AbortError')$('shareStatus').textContent='Could not open the share menu. Download the card and post it manually.'}
}
async function shareInstagram(){
  try{
    await getCardBlob();
    if(await shareFiles(shareMessage())){$('shareStatus').textContent='Choose Instagram in the menu that opens.';return}
    await saveCard();$('shareStatus').textContent='Card saved. Open Instagram and post it to your feed or stories.';
  }catch(e){if(!e||e.name!=='AbortError')$('shareStatus').textContent='Could not open Instagram. Download the card and post it manually.'}
}
$('closeShare').onclick=()=>$('shareDialog').close();
$('shareDialog').addEventListener('click',e=>{if(e.target===$('shareDialog')){const r=e.target.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)e.target.close()}});
$('shareNative').onclick=shareNative;
$('shareIg').onclick=shareInstagram;
$('shareDownload').onclick=async()=>{const btn=$('shareDownload');btn.disabled=true;const old=btn.textContent;btn.textContent='Downloading…';try{await saveCard();$('shareStatus').textContent='Card saved to your device.'}catch(e){$('shareStatus').textContent='Could not download the card. Please try again.'}finally{btn.disabled=false;btn.textContent=old}};
$('shareCopy').onclick=async()=>{try{await navigator.clipboard.writeText(SITE+'/?utm_source=share');$('shareStatus').textContent='Link copied.'}catch(e){$('shareStatus').textContent='Copy the link manually: '+SITE}};
$('logout').onclick=async()=>{const r=await fetch('/api/profile/logout',{method:'POST'});if(r.ok)location.href='/en/';else alert('Could not log out. Please try again.')};
async function load(){try{const responses=await Promise.all([fetch('/api/profile/me'),fetch('/api/profile/journey')]);if(responses.some(r=>r.status===401)){location.replace('/en/?cabinet=1');return}if(responses.some(r=>!r.ok))throw Error('Could not load your profile. Please try again.');[data,extras]=await Promise.all(responses.map(r=>r.json()));render()}catch(e){$('status').innerHTML='<p>'+esc(e.message)+'</p><button class="button dark" id="retry">Retry</button>';$('retry').onclick=load}}load();
/* ---------- Статистика нажатий в кабинете ---------- */
function trackCabinetClick(label,target){
  try{
    const uid=()=>crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)+'-'+Math.random().toString(36).slice(2);
    let visitor=localStorage.getItem('gt_visitor');if(!visitor){visitor=uid();localStorage.setItem('gt_visitor',visitor)}
    let session=sessionStorage.getItem('gt_session');if(!session){session=uid();sessionStorage.setItem('gt_session',session)}
    const ua=navigator.userAgent||'';
    const device=/iPad|Tablet/i.test(ua)?'tablet':/Mobi|Android/i.test(ua)?'mobile':'desktop';
    const scr=(window.screen&&screen.width?screen.width:0)+'x'+(window.screen&&screen.height?screen.height:0);
    const data=JSON.stringify({visitor,session,kind:'click',path:'/en/profile.html',source:'',medium:'',campaign:'',referrer:'',device,browser:'',os:'',screen:scr,language:(navigator.language||'').slice(0,24),label:String(label||'').slice(0,100),target:String(target||'button').slice(0,100),value:0});
    if(navigator.sendBeacon)navigator.sendBeacon('/api/site-traffic/event',new Blob([data],{type:'application/json'}));
    else fetch('/api/site-traffic/event',{method:'POST',headers:{'Content-Type':'application/json'},body:data,keepalive:true}).catch(()=>{});
  }catch(e){}
}
document.addEventListener('click',e=>{
  const el=e.target.closest('a,button');if(!el)return;
  if(el.hasAttribute('download'))return;
  if(el.tagName==='A'&&(el.getAttribute('href')||'').startsWith('blob:'))return;
  let target='button';
  if(el.tagName==='A'){
    try{const u=new URL(el.getAttribute('href')||'',location.href);target=/wa\.me|whatsapp/i.test(u.hostname)?'whatsapp':/t\.me|telegram/i.test(u.hostname)?'telegram':u.hostname===location.hostname?'internal':'external'}catch(_){}
  }
  let label=(el.getAttribute('aria-label')||el.innerText||el.textContent||'').replace(/\s+/g,' ').trim();
  if(!label)label=el.id||'Button';
  if(label==='Close'||label==='×')return;
  if(el.closest('#shareDialog'))label='Card: '+label;
  trackCabinetClick(label,target);
},{capture:true,passive:true});})();
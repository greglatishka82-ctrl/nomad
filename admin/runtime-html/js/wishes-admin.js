(()=>{
  async function load(){
    const root=document.getElementById('wishes-list');
    root.textContent='Загрузка…';
    try{
      const response=await fetch('/api/admin/wishes',{credentials:'include',cache:'no-store'});
      if(!response.ok)throw new Error('Не удалось загрузить пожелания');
      const items=await response.json();
      root.replaceChildren();
      if(!items.length){root.textContent='Пока нет пожеланий.';return}
      for(const item of items){
        const card=document.createElement('article');
        card.style.cssText='padding:18px;margin:0 0 12px;border:1px solid var(--border-color,#e2e8f0);border-radius:12px';
        const meta=document.createElement('div');
        meta.style.cssText='color:var(--text-secondary,#64748b);font-size:13px';
        meta.textContent=new Date(item.created_at*1000).toLocaleString('ru-RU',{timeZone:'Asia/Almaty'})+(item.seen?' · Просмотрено':' · Новое');
        const text=document.createElement('p');
        text.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5';
        text.textContent=item.text;
        const actions=document.createElement('div');
        actions.style.cssText='display:flex;gap:8px;flex-wrap:wrap';
        if(!item.seen){
          const b=document.createElement('button');
          b.className='btn btn-secondary';
          b.textContent='Отметить просмотренным';
          b.onclick=async()=>{b.disabled=true;try{const r=await fetch('/api/admin/wishes/'+item.id+'/seen',{method:'POST',credentials:'include'});if(!r.ok)throw new Error();await load()}catch{b.disabled=false;alert('Не удалось сохранить отметку')}};
          actions.append(b);
        }
        const del=document.createElement('button');
        del.className='btn btn-danger';
        del.textContent='Удалить';
        del.onclick=async()=>{
          if(!confirm('Удалить это пожелание?\n\nУдаление необратимо. Действие попадёт в журнал «Аудит».'))return;
          del.disabled=true;
          try{
            const r=await fetch('/api/admin/wishes/'+item.id,{method:'DELETE',credentials:'include'});
            if(!r.ok){
              let message='Не удалось удалить пожелание';
              try{const data=await r.json();if(data&&data.detail)message=data.detail}catch(_){}
              throw new Error(message);
            }
            await load();
          }catch(e){
            del.disabled=false;
            alert(e.message||'Не удалось удалить пожелание');
          }
        };
        actions.append(del);
        card.append(meta,text,actions);
        root.append(card);
      }
    }catch(e){root.textContent=e.message}
  }
  document.addEventListener('DOMContentLoaded',()=>{
    const button=document.querySelector('[data-page="wishes"]');
    button.addEventListener('click',()=>{document.getElementById('page-title').textContent='Пожелания';load()});
  });
})();

import os, secrets
from datetime import date
from fastapi import FastAPI, HTTPException, Header, Request
from fastapi.responses import HTMLResponse
from pydantic import BaseModel
from sqlalchemy import text
from app.database import async_session
from app.progress_common import CATALOG, normalize_ratings
from app.models.models import now_kz
from pathlib import Path

app=FastAPI(docs_url=None,redoc_url=None,openapi_url=None)
SECRET=Path('/work/secret').read_text().strip()
START=date(2026,11,17); END=date(2026,11,18)
SKILLS=CATALOG['site']['skills']
HTML=Path('/work/index.html').read_text()
@app.middleware('http')
async def headers(request, call_next):
 response=await call_next(request)
 response.headers['Cache-Control']='no-store'
 response.headers['X-Robots-Tag']='noindex, nofollow'
 response.headers['Referrer-Policy']='no-referrer'
 response.headers['X-Content-Type-Options']='nosniff'
 return response
def auth(token):
 if not token or not secrets.compare_digest(token,SECRET): raise HTTPException(401,'Доступ закрыт')
@app.get('/',response_class=HTMLResponse)
async def home():return HTML
@app.get('/api/list')
async def listing(x_access_token: str=Header(default='')):
 auth(x_access_token)
 async with async_session() as db:
  rows=(await db.execute(text("""SELECT b.id,b.booking_date,b.start_time,b.instructor_id,i.name instructor,c.name client
   FROM bookings b JOIN instructors i ON i.id=b.instructor_id JOIN clients c ON c.id=b.client_id
   LEFT JOIN lab_lesson_review r ON r.booking_id=b.id
   WHERE b.booking_date BETWEEN :start AND :end AND b.status='completed' AND b.service_type='training'
   AND r.booking_id IS NULL ORDER BY i.name,b.booking_date,b.start_time,b.id"""),{'start':START,'end':END})).mappings().all()
 return {'skills':[s[0] for s in SKILLS], 'lessons':[{'id':r['id'],'date':r['booking_date'].isoformat(),'time':str(r['start_time'])[:5],'instructor_id':r['instructor_id'],'instructor':r['instructor'],'client':r['client']} for r in rows]}
class Body(BaseModel):
 ratings:dict
 comment:str=''
@app.post('/api/save/{booking_id}')
async def save(booking_id:int,body:Body,x_access_token:str=Header(default='')):
 auth(x_access_token)
 if len(body.comment)>2000:raise HTTPException(422,'Комментарий слишком длинный')
 try:
  if set(body.ratings)!={'site'}:raise ValueError()
  ratings=normalize_ratings(body.ratings)
 except (ValueError,TypeError):raise HTTPException(422,'Выберите оценки от 1 до 5 хотя бы для одного навыка')
 async with async_session() as db:
  async with db.begin():
   row=(await db.execute(text("""SELECT id,client_id,instructor_id FROM bookings WHERE id=:id
   AND booking_date BETWEEN :start AND :end AND status='completed' AND service_type='training' FOR UPDATE"""),
    {'id':booking_id,'start':START,'end':END})).mappings().first()
   if not row:raise HTTPException(404,'Занятие недоступно')
   import json
   result=await db.execute(text("""INSERT INTO lab_lesson_review (booking_id,client_id,instructor_id,ratings,comment,updated_at)
   VALUES (:bid,:cid,:iid,CAST(:ratings AS JSON),:comment,:updated)
   ON CONFLICT (booking_id) DO NOTHING RETURNING booking_id"""),
   {'bid':row['id'],'cid':row['client_id'],'iid':row['instructor_id'],'ratings':json.dumps(ratings,ensure_ascii=False),'comment':body.comment.strip(),'updated':now_kz()})
   if result.scalar_one_or_none() is None:raise HTTPException(409,'Оценки уже сохранены. Обновите список.')
 return {'ok':True}

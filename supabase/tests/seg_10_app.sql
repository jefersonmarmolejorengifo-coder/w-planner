-- Cada escritura y RPC del código publicado, con el rol que la usa.
-- Se corre antes y después de la migración y se comparan las salidas. Termina en ROLLBACK.
BEGIN;
\i /tmp/qa/seg_02_lib.sql

-- projects
SELECT qa.p('projects update config (dueño)','a',$q$update projects set config='{"pin":"9","dimensions":[]}' where id=9001 returning id$q$);
SELECT qa.p('projects update config (miembro)','b',$q$update projects set config='{}' where id=9001 returning id$q$);
SELECT qa.p('projects insert directo returning (plantilla)','a',$q$insert into projects(name,description,config,owner_id) values('P','d','{}',qa.u('a')) returning *$q$);
SELECT qa.p('projects insert directo sin returning','a',$q$insert into projects(name,description,config,owner_id) values('P2','d','{}',qa.u('a'))$q$);
SELECT qa.p('rpc create_project_secure','a',$q$select create_project_secure('N','d','{}')$q$);
SELECT qa.p('rpc create_project_secure (free sin tableros)','e',$q$select create_project_secure('N','d','{}')$q$);
SELECT qa.p('rpc create_project_secure (free sobre límite)','e',$q$select create_project_secure('N2','d','{}')$q$);
SELECT qa.p('rpc whoami_diag','a',$q$select whoami_diag()$q$);
SELECT qa.p('projects delete cascada (dueño)','a',$q$delete from projects where id=9001$q$);
\pset tuples_only on
\pset format unaligned
SELECT 'RES|' || etq || '|' || r FROM qa.res ORDER BY n;
ROLLBACK;

BEGIN;
\i /tmp/qa/seg_02_lib.sql
-- members / participants
SELECT qa.p('members upsert (dueño)','a',$q$insert into project_members(project_id,email,name,user_id) values(9001,'owner@qa.test','O',qa.u('a')) on conflict(project_id,email) do update set project_id=excluded.project_id,email=excluded.email,name=excluded.name,user_id=excluded.user_id$q$);
SELECT qa.p('rpc join_project_by_invite_code','c',$q$select join_project_by_invite_code((select invite_code from qa.cod))$q$);
SELECT qa.p('rpc set_project_member_role','a',$q$select set_project_member_role(9001,qa.u('b'),'po')$q$);
SELECT qa.p('rpc sync_my_name','b',$q$select sync_my_name_across_projects('Mm')$q$);
SELECT qa.p('rpc my_role_in_project','b',$q$select my_role_in_project(9001)$q$);
SELECT qa.p('rpc project_members_with_role','a',$q$select * from project_members_with_role(9001)$q$);
SELECT qa.p('participants insert (dueño)','a',$q$insert into participants(id,name,is_super_user,project_id) values(8100,'X',true,9001) returning id$q$);
SELECT qa.p('participants update (dueño)','a',$q$update participants set name='Z', is_super_user=true where id=8002 and project_id=9001 returning id$q$);
SELECT qa.p('participants delete (dueño)','a',$q$delete from participants where id=8100 and project_id=9001 returning id$q$);
SELECT qa.p('participants alta propia (invitado)','d',$q$insert into participants(name,is_super_user,project_id,auth_user_id,email) values('I',false,9001,qa.u('d'),'invited@qa.test') returning *$q$);
SELECT qa.p('participants update propio sin cambiar super (miembro)','b',$q$update participants set name='M2', is_super_user=(select is_super_user from participants where id=8002) where id=8002 and project_id=9001 returning id$q$);
SELECT qa.p('participants update ajeno (miembro)','b',$q$update participants set name='hack' where id=8001 returning id$q$);

-- contenido de tablero (miembro)
SELECT qa.p('rpc claim_task_id','b',$q$select claim_task_id()$q$);
SELECT qa.p('tasks insert','b',$q$insert into tasks(title,project_id,status) values('t',9001,'Sin iniciar')$q$);
SELECT qa.p('tasks update','b',$q$update tasks set status='En proceso' where id=5001 returning *$q$);
SELECT qa.p('task_history insert','b',$q$insert into task_history(task_id,project_id,changed_by,field_name) values(5001,9001,'M','status')$q$);
SELECT qa.p('task_comments insert','b',$q$insert into task_comments(task_id,project_id,author_user_id,author_name,text) values(5001,9001,qa.u('b'),'M','hola')$q$);
SELECT qa.p('task_comments update','b',$q$update task_comments set text='x' where task_id=5001 returning id$q$);
SELECT qa.p('super_tasks insert','a',$q$insert into super_tasks(id,project_id,title) values(2001,9001,'S') returning *$q$);
SELECT qa.p('task_super_links insert','b',$q$insert into task_super_links(task_id,super_task_id,weight) values(5001,2001,1)$q$);
SELECT qa.p('task_super_links update','b',$q$update task_super_links set weight=0.5 where task_id=5001$q$);
SELECT qa.p('task_super_links delete','b',$q$delete from task_super_links where task_id=5001$q$);
SELECT qa.p('okrs update','b',$q$update okrs set status='done' where id=4001 returning id$q$);
SELECT qa.p('okrs insert','b',$q$insert into okrs(project_id,title,status,start_date,end_date) values(9001,'o','active',current_date,current_date) returning *$q$);
SELECT qa.p('key_results insert','b',$q$insert into key_results(okr_id,project_id,title,current_value) values(4001,9001,'k',0) returning *$q$);
SELECT qa.p('rpc set rol scrum_master','a',$q$select set_project_member_role(9001,qa.u('b'),'scrum_master')$q$);
SELECT qa.p('sprints insert','b',$q$insert into sprints(project_id,name,status) values(9001,'s','planning') returning *$q$);
SELECT qa.p('sprints update','b',$q$update sprints set status='closed' where id=3001 returning id$q$);
SELECT qa.p('indicators insert (dueño)','a',$q$insert into indicators(name,project_id) values('i',9001) returning id$q$);
SELECT qa.p('task_types insert (dueño)','a',$q$insert into task_types(name,project_id) values('tt',9001) returning id$q$);
SELECT qa.p('task_field_defs insert (dueño)','a',$q$insert into task_field_defs(project_id,key,label,type) values(9001,'k1','K','text') returning *$q$);
SELECT qa.p('user_onboarding upsert','b',$q$insert into user_onboarding(user_id,current_step) values(qa.u('b'),1) on conflict(user_id) do update set current_step=excluded.current_step$q$);
SELECT qa.p('chat_sessions insert','a',$q$insert into chat_sessions(project_id,owner_user_id,title) values(9001,qa.u('a'),'Chat') returning *$q$);
SELECT qa.p('user_evolutions upsert (save-evolution)','svc',$q$insert into user_evolutions(project_id,period_start,period_end,status) values(9001,current_date-60,current_date,'stored') on conflict(project_id,period_start,period_end) do update set status=excluded.status returning *$q$);
SELECT qa.p('project_templates select','a',$q$select * from project_templates$q$);
SELECT qa.p('key_results update','b',$q$update key_results set current_value=2 where project_id=9001 returning id$q$);
SELECT qa.p('key_results delete','b',$q$delete from key_results where project_id=9001 returning id$q$);
SELECT qa.p('task_types update (dueño)','a',$q$update task_types set name='t2' where name='tt' returning id$q$);
SELECT qa.p('task_types delete (dueño)','a',$q$delete from task_types where name='t2' returning id$q$);
SELECT qa.p('task_field_defs update (dueño)','a',$q$update task_field_defs set position=1, deleted_at=now() where key='k1'$q$);
SELECT qa.p('indicators delete (dueño)','a',$q$delete from indicators where name='i' returning id$q$);
SELECT qa.p('task_comments borrado lógico','b',$q$update task_comments set deleted_at=now() where task_id=5001$q$);
SELECT qa.p('okrs delete','b',$q$delete from okrs where title='o' returning id$q$);
SELECT qa.p('sprints delete','b',$q$delete from sprints where name='s' returning id$q$);
SELECT qa.p('tasks delete','b',$q$delete from tasks where title='t'$q$);

-- informes (dueño)
SELECT qa.p('email_config upsert','a',$q$insert into email_config(project_id,emails,frequency,send_day,send_hour,days_back,days_forward) values(9001,'["b@qa.test"]','weekly','monday',8,7,7) on conflict(project_id) do update set project_id=excluded.project_id,emails=excluded.emails,frequency=excluded.frequency,send_day=excluded.send_day,send_hour=excluded.send_hour,days_back=excluded.days_back,days_forward=excluded.days_forward$q$);
SELECT qa.p('email_config marca manual','a',$q$update email_config set last_sent=to_char(now() at time zone 'utc','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') where project_id=9001 returning id$q$);
SELECT qa.p('report_configs upsert existente','a',$q$insert into report_configs(project_id,report_type,enabled,recipients,schedule,window_cfg) values(9001,'weekly_po',true,'{b@qa.test}','{}','{}') on conflict(project_id,report_type) do update set project_id=excluded.project_id,report_type=excluded.report_type,enabled=excluded.enabled,recipients=excluded.recipients,schedule=excluded.schedule,window_cfg=excluded.window_cfg returning *$q$);
SELECT qa.p('report_configs upsert nuevo','a',$q$insert into report_configs(project_id,report_type,enabled,recipients,schedule,window_cfg) values(9001,'monthly_team',true,'{b@qa.test}','{}','{}') on conflict(project_id,report_type) do update set enabled=excluded.enabled returning *$q$);
SELECT qa.p('report_configs marca manual','a',$q$update report_configs set last_sent=now() where project_id=9001 and report_type='weekly_po' returning id$q$);
SELECT qa.p('report_configs upsert fila con marca futura','a',$q$insert into report_configs(project_id,report_type,enabled) values(9001,'scrum',false) on conflict(project_id,report_type) do update set enabled=excluded.enabled$q$);
SELECT qa.p('report_configs marca manual sobre marca futura','a',$q$update report_configs set last_sent=now() where project_id=9001 and report_type='scrum' returning id$q$);

-- IA / RPC de lectura
SELECT qa.p('rpc user_ia_capacity','a',$q$select * from user_ia_capacity()$q$);
SELECT qa.p('rpc set_project_ia_enabled on','a',$q$select set_project_ia_enabled(9002,true)$q$);
SELECT qa.p('rpc set_project_ia_enabled off','a',$q$select set_project_ia_enabled(9002,false)$q$);
SELECT qa.p('rpc owner_boards_overview','a',$q$select owner_boards_overview()$q$);
SELECT qa.p('rpc project_can_use_chat','a',$q$select 1 where project_can_use_chat(9001)$q$);
SELECT qa.p('rpc project_can_use_evolutivo','a',$q$select 1 where project_can_use_evolutivo(9001)$q$);
SELECT qa.p('rpc project_chat_quota_remaining','a',$q$select project_chat_quota_remaining(9001)$q$);
SELECT qa.p('rpc project_has_feature','b',$q$select 1 where project_has_feature(9001,'team_pulse')$q$);
SELECT qa.p('rpc user_can_use_ia_on_project','b',$q$select 1 where user_can_use_ia_on_project(9001)$q$);
SELECT qa.p('rpc can_generate_evolution','a',$q$select * from can_generate_evolution(9001)$q$);
SELECT qa.p('rpc participant_days_active','a',$q$select participant_days_active(9001,'M')$q$);
SELECT qa.p('rpc check_rate_limit','a',$q$select 1 where check_rate_limit('qa',5,60)$q$);
SELECT qa.p('rpc team_pulse_for_project','a',$q$select * from team_pulse_for_project(9001)$q$);
SELECT qa.p('rpc sprint_retro_pending','b',$q$select * from sprint_retro_pending_for_user()$q$);
SELECT qa.p('rpc submit_sprint_retro','b',$q$select submit_sprint_retro((select id from sprint_retro_periods limit 1),'M','😄','a','b')$q$);

-- servidor (service_role)
SELECT qa.p('svc users_premium upsert','svc',$q$insert into users_premium(user_id,tier,status) values(qa.u('c'),'pro_solo','active') on conflict(user_id) do update set tier=excluded.tier$q$);
SELECT qa.p('svc consume quota','svc',$q$select project_chat_consume_quota(9001)$q$);
SELECT qa.p('svc release quota','svc',$q$select project_chat_release_quota(9001)$q$);
SELECT qa.p('svc get_user_id_by_email','svc',$q$select get_user_id_by_email('owner@qa.test')$q$);
SELECT qa.p('svc hub_reclamar_evento','svc',$q$select hub_reclamar_evento('e1','suscripcion.cobrada')$q$);
SELECT qa.p('svc hub_marcar','svc',$q$select hub_marcar_evento_procesado('e1')$q$);
SELECT qa.p('svc hub_revertir','svc',$q$select hub_revertir_evento('e1')$q$);
SELECT qa.p('svc hub_outbox_claim','svc',$q$select * from hub_outbox_claim(5)$q$);
SELECT qa.p('svc cron reserva report_configs','svc',$q$update report_configs set last_sent=now() where id=6001 and (last_sent is null or last_sent<now()+interval '1 min') returning id$q$);
SELECT qa.p('svc cron libera a nulo','svc',$q$update report_configs set last_sent=null where id=6001 returning id$q$);
SELECT qa.p('svc cron email_config pasado','svc',$q$update email_config set last_sent='2020-01-01T00:00:00.000Z' where id=7001 returning id$q$);
SELECT qa.p('svc report_history insert','svc',$q$insert into report_history(project_id,report_type,period_start,period_end) values(9001,'scrum',current_date,current_date)$q$);
SELECT qa.p('svc project_has_feature (cron)','svc',$q$select 1 where project_has_feature(9001,'team_pulse')$q$);
SELECT qa.p('svc chat_messages insert','svc',$q$insert into chat_messages(session_id,role,content) select id,'user','x' from chat_sessions limit 1$q$);
SELECT qa.p('svc user_referrals upsert','svc',$q$insert into user_referrals(user_id,referral_code,source) values(qa.u('a'),'ABCD1234','body') on conflict(user_id) do nothing$q$);
SELECT qa.p('svc mp_webhook_events insert','svc',$q$insert into mp_webhook_events(event_id,event_type,data_id,status) values('ev1','payment','1','processing')$q$);
SELECT qa.p('svc mp_webhook_events update','svc',$q$update mp_webhook_events set status='processed' where event_id='ev1'$q$);
SELECT qa.p('svc hub_outbox upsert','svc',$q$insert into hub_outbox(mp_payment_id,payload) values('p1','{}') on conflict(mp_payment_id) do nothing$q$);
SELECT qa.p('svc hub_outbox update','svc',$q$update hub_outbox set status='sent', sent_at=now() where mp_payment_id='p1'$q$);
SELECT qa.p('svc hub_eventos_sin_resolver upsert','svc',$q$insert into hub_eventos_sin_resolver(evento_id,evento_tipo) values('e9','x') on conflict(evento_id) do update set evento_tipo=excluded.evento_tipo$q$);
SELECT qa.p('svc sprint_retro_periods upsert','svc',$q$insert into sprint_retro_periods(sprint_id,project_id,closes_at,status) values(3001,9001,now(),'open') on conflict(sprint_id) do update set status=excluded.status$q$);
SELECT qa.p('svc sprint_retro_periods update','svc',$q$update sprint_retro_periods set notifications_sent=true where sprint_id=3001$q$);
SELECT qa.p('svc _keepalive update','svc',$q$update _keepalive set ch='a', pinged_at=now() where id=1$q$);

-- anon no escribe nada
SELECT qa.p('anon projects select','anon',$q$select * from projects$q$);
SELECT qa.p('anon email_config select','anon',$q$select * from email_config$q$);
SELECT qa.p('anon rpc check_rate_limit','anon',$q$select check_rate_limit('a',1,1)$q$);
\pset tuples_only on
\pset format unaligned
SELECT 'RES|' || etq || '|' || r FROM qa.res ORDER BY n;
ROLLBACK;

-- Escrituras y RPC de la API PUBLICADA (w-planner), con service_role. Las migraciones salen antes que la API.
BEGIN;
\i /tmp/qa/seg_02_lib.sql
-- hub.js publicado: cobro, cobro siguiente y reembolso
SELECT qa.p('API publicada: hub cobro','svc',$q$insert into users_premium(user_id,tier,status,current_period_end,last_payment_at,metadata) values(qa.u('c'),'pro_solo','active','2027-01-10T00:00:00Z','2026-12-10T15:00:00Z','{"provider":"wompi-hub","hub_evento_id":"pub1","hub_periodo":"2026-12-10","plan_nombre":null,"monto_cop":null,"last_event":"suscripcion.cobrada"}') on conflict(user_id) do update set tier=excluded.tier,status=excluded.status,current_period_end=excluded.current_period_end,last_payment_at=excluded.last_payment_at,metadata=excluded.metadata$q$);
SELECT qa.p('API publicada: hub lee la fila','svc',$q$select tier,status,metadata from users_premium where user_id=qa.u('c')$q$);
SELECT qa.p('API publicada: hub reembolso','svc',$q$update users_premium set tier='free',status='cancelled',metadata=metadata||'{"last_event":"pago.reembolsado","hub_refund_evento_id":"pubx","reembolsado_en":"2026-12-12T00:00:00Z"}' where user_id=qa.u('c') and metadata->>'hub_evento_id'='pub1' returning user_id$q$);
INSERT INTO qa.res(etq,r) SELECT 'API publicada: tier/estado tras reembolso', tier||'/'||status FROM users_premium WHERE user_id=qa.u('c');
SELECT qa.p('API publicada: hub cobro tras reembolso','svc',$q$insert into users_premium(user_id,tier,status,current_period_end,last_payment_at,metadata) values(qa.u('c'),'pro_power','active','2027-02-10T00:00:00Z','2027-01-10T15:00:00Z','{"provider":"wompi-hub","hub_evento_id":"pub2","hub_periodo":"2027-01-10","last_event":"suscripcion.cobrada"}') on conflict(user_id) do update set tier=excluded.tier,status=excluded.status,current_period_end=excluded.current_period_end,last_payment_at=excluded.last_payment_at,metadata=excluded.metadata$q$);
INSERT INTO qa.res(etq,r) SELECT 'API publicada: tier/estado tras cobro nuevo', tier||'/'||status FROM users_premium WHERE user_id=qa.u('c');
-- mp-subscribe.js publicado
SELECT qa.p('API publicada: mp-subscribe lee','svc',$q$select tier,status,metadata from users_premium where user_id=qa.u('e')$q$);
SELECT qa.p('API publicada: mp-subscribe pendiente nuevo','svc',$q$insert into users_premium(user_id,tier,status,mp_preapproval_id,mp_payer_email,metadata) values(qa.u('e'),'free','pending','mpx','new@qa.test','{"target_tier":"pro_solo"}') on conflict(user_id) do update set tier=excluded.tier,status=excluded.status,mp_preapproval_id=excluded.mp_preapproval_id,mp_payer_email=excluded.mp_payer_email,metadata=excluded.metadata$q$);
SELECT qa.p('API publicada: mp-subscribe con plan vivo','svc',$q$insert into users_premium(user_id,mp_preapproval_id,mp_payer_email,metadata) values(qa.u('a'),'mpy','owner@qa.test','{"target_tier":"pro_solo"}') on conflict(user_id) do update set mp_preapproval_id=excluded.mp_preapproval_id,mp_payer_email=excluded.mp_payer_email,metadata=excluded.metadata$q$);
-- mp-webhook.js publicado
SELECT qa.p('API publicada: mp preapproval','svc',$q$insert into users_premium(user_id,tier,status,mp_preapproval_id,mp_payer_email,metadata,current_period_end,current_period_start) values(qa.u('e'),'pro_solo','active','mpx','new@qa.test','{"last_event":"preapproval","mp_status":"authorized"}',now()+interval '30 days',now()) on conflict(user_id) do update set tier=excluded.tier,status=excluded.status,mp_preapproval_id=excluded.mp_preapproval_id,metadata=excluded.metadata,current_period_end=excluded.current_period_end$q$);
SELECT qa.p('API publicada: mp pago','svc',$q$insert into users_premium(user_id,last_payment_at,status,metadata,tier) values(qa.u('e'),now(),'active','{"last_event":"payment","payment_id":1,"mp_status":"approved"}','pro_solo') on conflict(user_id) do update set last_payment_at=excluded.last_payment_at,status=excluded.status,metadata=excluded.metadata,tier=excluded.tier$q$);
SELECT qa.p('API publicada: mp pago rechazado','svc',$q$insert into users_premium(user_id,last_payment_at,status,metadata) values(qa.u('e'),now(),'past_due','{"last_event":"payment","mp_status":"rejected"}') on conflict(user_id) do update set last_payment_at=excluded.last_payment_at,status=excluded.status,metadata=excluded.metadata$q$);
SELECT qa.p('API publicada: mp_webhook_events','svc',$q$select * from mp_webhook_events limit 1$q$);
-- cron / informes / retro / chat / límites
SELECT qa.p('API publicada: cron lee report_configs','svc',$q$select * from report_configs where enabled$q$);
SELECT qa.p('API publicada: cron marca last_sent','svc',$q$update report_configs set last_sent=now() where id=6001 returning id$q$);
SELECT qa.p('API publicada: cron email_config marca','svc',$q$update email_config set last_sent='2026-12-01T00:00:00Z' where id=7001 returning id$q$);
SELECT qa.p('API publicada: report_history insert','svc',$q$insert into report_history(project_id,report_type,period_start,period_end,status,recipients,plain_text,html) values(9001,'weekly_po',current_date-7,current_date,'sent','{a@qa.test}','t','<p>t</p>')$q$);
SELECT qa.p('API publicada: keepalive','svc',$q$update _keepalive set pinged_at=now() where id=1$q$);
SELECT qa.p('API publicada: retro upsert','svc',$q$insert into sprint_retro_periods(sprint_id,project_id,trigger,closes_at,status) values(3001,9001,'manual',now()+interval '3 days','open') on conflict(sprint_id) do update set closes_at=excluded.closes_at returning *$q$);
SELECT qa.p('API publicada: retro marca avisada','svc',$q$update sprint_retro_periods set notifications_sent=true where sprint_id=3001 returning id$q$);
SELECT qa.p('API publicada: chat_messages (tabla)','svc',$q$select * from chat_messages limit 1$q$);
SELECT qa.p('API publicada: user_referrals upsert','svc',$q$insert into user_referrals(user_id,referral_code,source) values(qa.u('e'),'ABCD1234','body') on conflict(user_id) do nothing$q$);
SELECT qa.p('API publicada: check_rate_limit (token de usuario)','a',$q$select check_rate_limit('k',5,60)$q$);
SELECT qa.p('API publicada: check_rate_limit (service)','svc',$q$select check_rate_limit('k',5,60)$q$);
SELECT qa.p('API publicada: get_user_id_by_email','svc',$q$select get_user_id_by_email('owner@qa.test')$q$);
SELECT qa.p('API publicada: hub_reclamar_evento','svc',$q$select hub_reclamar_evento('pub-ev','suscripcion.cobrada')$q$);
SELECT qa.p('API publicada: hub_marcar','svc',$q$select hub_marcar_evento_procesado('pub-ev')$q$);
SELECT qa.p('API publicada: hub_revertir','svc',$q$select hub_revertir_evento('pub-ev')$q$);
SELECT qa.p('API publicada: hub_outbox_claim','svc',$q$select * from hub_outbox_claim(5)$q$);
SELECT qa.p('API publicada: hub_eventos_sin_resolver','svc',$q$insert into hub_eventos_sin_resolver(evento_id,evento_tipo,payload) values('pubp','suscripcion.cobrada','{}') on conflict(evento_id) do nothing$q$);
SELECT qa.p('API publicada: chat quota consume','svc',$q$select project_chat_consume_quota(9001)$q$);
SELECT qa.p('API publicada: chat quota release','svc',$q$select project_chat_release_quota(9001)$q$);
SELECT qa.p('API publicada: submit_sprint_retro (usuario)','b',$q$select submit_sprint_retro(1,'M','😄','a','b')$q$);
SELECT qa.p('API publicada: owner_boards_overview','a',$q$select * from owner_boards_overview()$q$);
SELECT qa.p('API publicada: team_pulse_for_project','a',$q$select team_pulse_for_project(9001)$q$);
SELECT qa.p('API publicada: participant_days_active','a',$q$select participant_days_active(9001,'O')$q$);
SELECT qa.p('API publicada: sprint_retro_pending_for_user','b',$q$select * from sprint_retro_pending_for_user()$q$);
\pset tuples_only on
\pset format unaligned
SELECT 'RES|' || etq || '|' || r FROM qa.res ORDER BY n;
ROLLBACK;

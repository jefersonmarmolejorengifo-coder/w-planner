-- Datos representativos PREVIOS a la migración de seguridad. Todo ficticio.
INSERT INTO public.tier_limits (tier, display_name, ia_projects, total_projects, price_cop, sort_order, features, chat_msg_quota) VALUES
  ('free','Gratis',0,1,0,0,'{}',0),
  ('pro_solo','Pro Solo',2,4,30000,1,'{evolutivo}',0),
  ('pro_power','Pro Power',8,14,90000,3,'{evolutivo,team_pulse,chat}',100)
ON CONFLICT (tier) DO UPDATE SET features = excluded.features, chat_msg_quota = excluded.chat_msg_quota,
  ia_projects = excluded.ia_projects, total_projects = excluded.total_projects;

INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('00000000-0000-0000-0000-00000000000a','owner@qa.test','{}'),    -- dueño
  ('00000000-0000-0000-0000-00000000000b','member@qa.test','{}'),   -- miembro con user_id
  ('00000000-0000-0000-0000-00000000000c','out@qa.test','{}'),      -- ajeno, sin fila en users_premium
  ('00000000-0000-0000-0000-00000000000d','invited@qa.test','{}'),  -- invitado sin user_id
  ('00000000-0000-0000-0000-00000000000e','new@qa.test','{}');      -- sin tableros

INSERT INTO public.users_premium (user_id, tier, status) VALUES
  ('00000000-0000-0000-0000-00000000000a','pro_power','active'),
  ('00000000-0000-0000-0000-00000000000b','free','active');

INSERT INTO public.projects (id, name, description, config, owner_id, ia_enabled) VALUES
  (9001,'Principal','d','{"pin":"1234"}','00000000-0000-0000-0000-00000000000a',true),
  (9002,'Segundo','d','{}','00000000-0000-0000-0000-00000000000a',false),
  (9003,'Sin dueño','d','{}',NULL,true);

INSERT INTO public.project_members (project_id, email, name, user_id) VALUES
  (9001,'owner@qa.test','O','00000000-0000-0000-0000-00000000000a'),
  (9001,'member@qa.test','M','00000000-0000-0000-0000-00000000000b'),
  (9001,'invited@qa.test','I',NULL),
  (9002,'owner@qa.test','O','00000000-0000-0000-0000-00000000000a'),
  (9003,'member@qa.test','M','00000000-0000-0000-0000-00000000000b');

INSERT INTO public.participants (id, name, is_super_user, project_id, auth_user_id, email) VALUES
  (8001,'O',true ,9001,'00000000-0000-0000-0000-00000000000a','owner@qa.test'),
  (8002,'M',false,9001,'00000000-0000-0000-0000-00000000000b','member@qa.test');

INSERT INTO public.email_config (id, project_id, emails, last_sent) VALUES (7001, 9001, '["a@qa.test"]', 'ayer por la tarde');
INSERT INTO public.report_configs (id, project_id, report_type, recipients, last_sent) VALUES
  (6001, 9001, 'weekly_po', '{a@qa.test}', now() - interval '2 days'),
  (6002, 9001, 'scrum',     '{a@qa.test}', now() + interval '30 days');

INSERT INTO public.tasks (id, title, project_id, status) VALUES (5001,'Tarea',9001,'Sin iniciar');
INSERT INTO public.okrs (id, project_id, title, start_date, end_date) OVERRIDING SYSTEM VALUE VALUES (4001,9001,'O1',current_date,current_date+30);
INSERT INTO public.sprints (id, project_id, name, status) OVERRIDING SYSTEM VALUE VALUES (3001,9001,'S1','active');
INSERT INTO public.sprint_retro_periods (sprint_id, project_id, closes_at, status) VALUES (3001, 9001, now()+interval '3 days', 'open');
CREATE SCHEMA IF NOT EXISTS qa;
CREATE TABLE qa.cod AS SELECT invite_code FROM public.projects WHERE id = 9001;
GRANT USAGE ON SCHEMA qa TO authenticated;
GRANT SELECT ON qa.cod TO authenticated;
INSERT INTO public._keepalive (id) VALUES (1) ON CONFLICT DO NOTHING;

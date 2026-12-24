-- Planes del Hub y de otras vías anteriores a las migraciones: la siembra no puede cambiarles nada.
INSERT INTO auth.users (id, email, raw_user_meta_data) VALUES
  ('00000000-0000-0000-0000-0000000000f1','hub1@qa.test','{}'), ('00000000-0000-0000-0000-0000000000f2','comp@qa.test','{}'),
  ('00000000-0000-0000-0000-0000000000f3','ref@qa.test','{}'),  ('00000000-0000-0000-0000-0000000000f4','mp@qa.test','{}'),
  ('00000000-0000-0000-0000-0000000000f5','hubold@qa.test','{}');
INSERT INTO public.users_premium (user_id,tier,status,current_period_end,last_payment_at,metadata) VALUES
  ('00000000-0000-0000-0000-0000000000f1','pro_solo','active','2027-01-10T00:00Z','2026-12-10T15:00Z',
    '{"provider":"wompi-hub","hub_evento_id":"e1","hub_periodo":"2026-12-10","last_event":"suscripcion.cobrada"}'),
  ('00000000-0000-0000-0000-0000000000f2','pro_power','active',NULL,NULL,'{"provider":"wompi-hub","grant":"comp"}'),
  ('00000000-0000-0000-0000-0000000000f3','free','cancelled','2027-01-10T00:00Z','2026-12-10T15:00Z',
    '{"provider":"wompi-hub","hub_evento_id":"e3","hub_refund_evento_id":"x3","last_event":"pago.reembolsado","reembolsado_en":"2026-12-12T00:00:00Z"}'),
  ('00000000-0000-0000-0000-0000000000f4','pro_solo','active','2027-01-10T00:00Z','2026-12-10T15:00Z','{"last_event":"payment"}'),
  ('00000000-0000-0000-0000-0000000000f5','pro_solo','active',NULL,NULL,'{"provider":"wompi-hub","last_event":"suscripcion.cobrada"}');
CREATE SCHEMA IF NOT EXISTS qa;
CREATE TABLE qa.previo AS SELECT user_id, tier, status, current_period_end, last_payment_at, metadata, updated_at FROM public.users_premium;

-- 0017 catalog and structured public profile.
-- Specialties, services and languages are a fixed catalog with stable ids and FR/AR/EN labels. Clinics reference ids; they never type options.
-- Disabling an option (active = false) hides it from new choices but keeps every clinic's existing selection, so nothing is erased silently.
CREATE TABLE catalog_item (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z][a-z0-9_]{1,59}$'),
  kind        text NOT NULL CHECK (kind IN ('specialty', 'service', 'language')),
  parent_id   text,
  parent_kind text GENERATED ALWAYS AS (CASE WHEN parent_id IS NULL THEN NULL ELSE 'specialty' END) STORED,
  labels      jsonb NOT NULL CHECK (jsonb_typeof(labels) = 'object' AND labels ? 'en' AND labels ? 'fr' AND labels ? 'ar'),
  active      boolean NOT NULL DEFAULT true,
  position    integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, kind),
  FOREIGN KEY (parent_id, parent_kind) REFERENCES catalog_item (id, kind),
  CHECK (parent_id IS NULL OR kind = 'service')
);
CREATE INDEX ix_catalog_kind ON catalog_item (kind, position, id);

-- What a clinic selected. A service may carry its own short description and an optional price range; a specialty or language is just a reference.
CREATE TABLE clinic_catalog_item (
  clinic_id   uuid NOT NULL REFERENCES clinic (id),
  item_id     text NOT NULL REFERENCES catalog_item (id),
  description text CHECK (length(description) <= 300),
  price_from  numeric(12, 2) CHECK (price_from >= 0),
  price_to    numeric(12, 2),
  visible     boolean NOT NULL DEFAULT true,
  position    integer NOT NULL DEFAULT 0,
  PRIMARY KEY (clinic_id, item_id),
  CHECK (price_to IS NULL OR (price_from IS NOT NULL AND price_to >= price_from))
);
CREATE INDEX ix_clinic_catalog_item ON clinic_catalog_item (item_id, clinic_id);

-- Public address lookups: by slug, and by an old slug that now redirects.
CREATE INDEX ix_clinic_profile_slug ON clinic_settings ((profile ->> 'slug'));
CREATE INDEX ix_clinic_profile_previous_slugs ON clinic_settings USING gin ((profile -> 'previousSlugs'));

INSERT INTO catalog_item (id, kind, parent_id, labels, position) VALUES
('general_dentistry', 'specialty', NULL, '{"en": "General dentistry", "fr": "Dentisterie générale", "ar": "طب الأسنان العام"}'::jsonb, 10),
('orthodontics', 'specialty', NULL, '{"en": "Orthodontics", "fr": "Orthodontie", "ar": "تقويم الأسنان"}'::jsonb, 20),
('implantology', 'specialty', NULL, '{"en": "Implantology", "fr": "Implantologie", "ar": "زراعة الأسنان"}'::jsonb, 30),
('periodontology', 'specialty', NULL, '{"en": "Periodontology", "fr": "Parodontologie", "ar": "طب اللثة"}'::jsonb, 40),
('endodontics', 'specialty', NULL, '{"en": "Endodontics", "fr": "Endodontie", "ar": "علاج جذور الأسنان"}'::jsonb, 50),
('pediatric_dentistry', 'specialty', NULL, '{"en": "Pediatric dentistry", "fr": "Dentisterie pédiatrique", "ar": "طب أسنان الأطفال"}'::jsonb, 60),
('oral_surgery', 'specialty', NULL, '{"en": "Oral surgery", "fr": "Chirurgie buccale", "ar": "جراحة الفم والأسنان"}'::jsonb, 70),
('prosthodontics', 'specialty', NULL, '{"en": "Prosthodontics", "fr": "Prothèse dentaire", "ar": "التعويضات السنية"}'::jsonb, 80),
('cosmetic_dentistry', 'specialty', NULL, '{"en": "Cosmetic dentistry", "fr": "Dentisterie esthétique", "ar": "تجميل الأسنان"}'::jsonb, 90),
('oral_medicine', 'specialty', NULL, '{"en": "Oral medicine", "fr": "Médecine buccale", "ar": "طب الفم"}'::jsonb, 100),
('dental_checkup', 'service', 'general_dentistry', '{"en": "Dental check-up", "fr": "Examen bucco-dentaire", "ar": "فحص الأسنان"}'::jsonb, 10),
('dental_cleaning', 'service', 'general_dentistry', '{"en": "Dental cleaning", "fr": "Nettoyage dentaire", "ar": "تنظيف الأسنان"}'::jsonb, 20),
('scaling_polishing', 'service', 'general_dentistry', '{"en": "Scaling and polishing", "fr": "Détartrage et polissage", "ar": "إزالة الجير والتلميع"}'::jsonb, 30),
('dental_fillings', 'service', 'general_dentistry', '{"en": "Dental fillings", "fr": "Soins des caries et obturations", "ar": "حشوات الأسنان"}'::jsonb, 40),
('dental_xray', 'service', 'general_dentistry', '{"en": "Dental X-rays", "fr": "Radiographie dentaire", "ar": "أشعة الأسنان"}'::jsonb, 50),
('emergency_care', 'service', 'general_dentistry', '{"en": "Dental emergencies", "fr": "Urgences dentaires", "ar": "طوارئ الأسنان"}'::jsonb, 60),
('braces', 'service', 'orthodontics', '{"en": "Braces", "fr": "Appareil dentaire (bagues)", "ar": "تقويم الأسنان بالأسلاك"}'::jsonb, 70),
('clear_aligners', 'service', 'orthodontics', '{"en": "Clear aligners", "fr": "Aligneurs transparents", "ar": "التقويم الشفاف"}'::jsonb, 80),
('retainers', 'service', 'orthodontics', '{"en": "Retainers", "fr": "Contentions", "ar": "مثبتات التقويم"}'::jsonb, 90),
('dental_implants', 'service', 'implantology', '{"en": "Dental implants", "fr": "Implants dentaires", "ar": "زراعة الأسنان"}'::jsonb, 100),
('full_arch_implants', 'service', 'implantology', '{"en": "Full-arch implant restoration", "fr": "Réhabilitation complète sur implants", "ar": "إعادة تأهيل الفك الكامل بالزرعات"}'::jsonb, 110),
('sinus_lift', 'service', 'implantology', '{"en": "Sinus lift", "fr": "Sinus lift", "ar": "رفع الجيب الفكي"}'::jsonb, 120),
('bone_graft', 'service', 'implantology', '{"en": "Bone graft", "fr": "Greffe osseuse", "ar": "ترقيع العظم"}'::jsonb, 130),
('gum_treatment', 'service', 'periodontology', '{"en": "Gum disease treatment", "fr": "Traitement des maladies des gencives", "ar": "علاج أمراض اللثة"}'::jsonb, 140),
('deep_cleaning', 'service', 'periodontology', '{"en": "Deep cleaning (root planing)", "fr": "Surfaçage radiculaire", "ar": "التنظيف العميق للجذور"}'::jsonb, 150),
('gum_graft', 'service', 'periodontology', '{"en": "Gum graft", "fr": "Greffe gingivale", "ar": "ترقيع اللثة"}'::jsonb, 160),
('root_canal', 'service', 'endodontics', '{"en": "Root canal treatment", "fr": "Traitement de canal (dévitalisation)", "ar": "علاج العصب"}'::jsonb, 170),
('endodontic_retreatment', 'service', 'endodontics', '{"en": "Root canal retreatment", "fr": "Retraitement endodontique", "ar": "إعادة علاج الجذور"}'::jsonb, 180),
('pediatric_treatments', 'service', 'pediatric_dentistry', '{"en": "Pediatric dental treatments", "fr": "Soins dentaires pour enfants", "ar": "علاجات أسنان الأطفال"}'::jsonb, 190),
('fissure_sealants', 'service', 'pediatric_dentistry', '{"en": "Fissure sealants", "fr": "Scellement de sillons", "ar": "سد شقوق الأضراس"}'::jsonb, 200),
('fluoride_application', 'service', 'pediatric_dentistry', '{"en": "Fluoride application", "fr": "Application de fluor", "ar": "تطبيق الفلورايد"}'::jsonb, 210),
('tooth_extraction', 'service', 'oral_surgery', '{"en": "Tooth extraction", "fr": "Extraction dentaire", "ar": "خلع الأسنان"}'::jsonb, 220),
('wisdom_tooth_removal', 'service', 'oral_surgery', '{"en": "Wisdom tooth removal", "fr": "Extraction des dents de sagesse", "ar": "خلع ضرس العقل"}'::jsonb, 230),
('apicoectomy', 'service', 'oral_surgery', '{"en": "Apicoectomy", "fr": "Résection apicale", "ar": "قطع ذروة الجذر"}'::jsonb, 240),
('dental_crowns', 'service', 'prosthodontics', '{"en": "Dental crowns", "fr": "Couronnes dentaires", "ar": "تيجان الأسنان"}'::jsonb, 250),
('dental_bridges', 'service', 'prosthodontics', '{"en": "Dental bridges", "fr": "Bridges dentaires", "ar": "جسور الأسنان"}'::jsonb, 260),
('dentures', 'service', 'prosthodontics', '{"en": "Dentures", "fr": "Prothèses amovibles (dentiers)", "ar": "أطقم الأسنان"}'::jsonb, 270),
('teeth_whitening', 'service', 'cosmetic_dentistry', '{"en": "Teeth whitening", "fr": "Blanchiment dentaire", "ar": "تبييض الأسنان"}'::jsonb, 280),
('dental_veneers', 'service', 'cosmetic_dentistry', '{"en": "Dental veneers", "fr": "Facettes dentaires", "ar": "قشور الأسنان"}'::jsonb, 290),
('smile_design', 'service', 'cosmetic_dentistry', '{"en": "Smile design", "fr": "Conception du sourire", "ar": "تصميم الابتسامة"}'::jsonb, 300),
('dental_bonding', 'service', 'cosmetic_dentistry', '{"en": "Dental bonding", "fr": "Collage esthétique (bonding)", "ar": "الترميم التجميلي بالحشو"}'::jsonb, 310),
('oral_lesion_diagnosis', 'service', 'oral_medicine', '{"en": "Oral lesion diagnosis", "fr": "Diagnostic des lésions buccales", "ar": "تشخيص آفات الفم"}'::jsonb, 320),
('tmj_treatment', 'service', 'oral_medicine', '{"en": "Jaw joint (TMJ) treatment", "fr": "Traitement de l’articulation de la mâchoire", "ar": "علاج مفصل الفك"}'::jsonb, 330),
('bruxism_guard', 'service', 'oral_medicine', '{"en": "Night guard for teeth grinding", "fr": "Gouttière contre le bruxisme", "ar": "واقي الصرير الليلي"}'::jsonb, 340),
('fr', 'language', NULL, '{"en": "French", "fr": "Français", "ar": "الفرنسية"}'::jsonb, 10),
('ar', 'language', NULL, '{"en": "Arabic", "fr": "Arabe", "ar": "العربية"}'::jsonb, 20),
('en', 'language', NULL, '{"en": "English", "fr": "Anglais", "ar": "الإنجليزية"}'::jsonb, 30),
('es', 'language', NULL, '{"en": "Spanish", "fr": "Espagnol", "ar": "الإسبانية"}'::jsonb, 40);

-- Older profiles kept free-text lists and the address in settings. Language codes that match the catalog become selections; free-text specialties and services cannot be mapped and are dropped. Address and phone move into the profile.
INSERT INTO clinic_catalog_item (clinic_id, item_id, position)
SELECT s.clinic_id, l.code, 0 FROM clinic_settings s CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(s.profile -> 'languages') = 'array' THEN s.profile -> 'languages' ELSE '[]'::jsonb END) AS l(code)
WHERE EXISTS (SELECT 1 FROM catalog_item i WHERE i.id = l.code AND i.kind = 'language') ON CONFLICT DO NOTHING;
UPDATE clinic_settings SET profile = (profile - 'languages' - 'services' - 'specialties')
  || CASE WHEN profile ? 'address' OR coalesce(settings ->> 'address', '') = '' THEN '{}'::jsonb ELSE jsonb_build_object('address', settings ->> 'address') END
  || CASE WHEN profile ? 'phone' OR coalesce(settings ->> 'phone', '') = '' THEN '{}'::jsonb ELSE jsonb_build_object('phone', settings ->> 'phone') END
WHERE profile <> '{}'::jsonb;

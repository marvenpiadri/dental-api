-- The clinic's place (country, city, address) is stored once, in clinic_settings.settings. The public profile no longer keeps its own copy.
-- 1. Keep what the profile knew when settings has nothing (never overwrite a settings value).
UPDATE clinic_settings
   SET settings = settings || jsonb_strip_nulls(jsonb_build_object(
         'countryCode', CASE WHEN coalesce(settings ->> 'countryCode', '') = '' THEN profile -> 'countryCode' END,
         'city',        CASE WHEN coalesce(settings ->> 'city', '') = ''        THEN profile -> 'city' END,
         'address',     CASE WHEN coalesce(settings ->> 'address', '') = ''     THEN profile -> 'address' END))
 WHERE profile ?| ARRAY['countryCode', 'city', 'address'];
-- 2. Remove the copies.
UPDATE clinic_settings SET profile = profile - 'countryCode' - 'city' - 'address' WHERE profile ?| ARRAY['countryCode', 'city', 'address'];
-- 3. A clinic's public path is unique per country, city and slug, now read from the single source.
DROP INDEX ux_clinic_public_path;
CREATE UNIQUE INDEX ux_clinic_public_path ON clinic_settings (lower(settings ->> 'countryCode'), lower(settings ->> 'city'), (profile ->> 'slug')) WHERE profile ? 'slug';

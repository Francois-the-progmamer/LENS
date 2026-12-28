import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';

const migration = await readFile(new URL('../supabase/migrations/20261216090000_lens_core.sql', import.meta.url), 'utf8');
const discoveryMigration = await readFile(new URL('../supabase/migrations/20261216110000_lens_place_discovery.sql', import.meta.url), 'utf8');
const reviewMigration = await readFile(new URL('../supabase/migrations/20261216120000_lens_review_lifecycle.sql', import.meta.url), 'utf8');
const communityMigration = await readFile(new URL('../supabase/migrations/20261216130000_lens_community.sql', import.meta.url), 'utf8');
const administrationMigration = await readFile(new URL('../supabase/migrations/20261216140000_lens_administration.sql', import.meta.url), 'utf8');
const communityPlaceReviewsSearchMigration = await readFile(new URL('../supabase/migrations/20261216150000_lens_community_place_reviews_search.sql', import.meta.url), 'utf8');
const communityPlaceSubmissionMediaMigration = await readFile(new URL('../supabase/migrations/20261216160000_lens_community_place_submission_media.sql', import.meta.url), 'utf8');
const reviewReactionsAndThreadsMigration = await readFile(new URL('../supabase/migrations/20261217100000_lens_review_reactions_and_threads.sql', import.meta.url), 'utf8');
const staffPlaceManagerMigration = await readFile(
  new URL('../supabase/migrations/20261228110000_lens_staff_place_manager_role.sql', import.meta.url),
  'utf8',
);
const secureReviewVoteCountsMigration = await readFile(
  new URL('../supabase/migrations/20261228130000_lens_secure_review_vote_counts.sql', import.meta.url),
  'utf8',
);
const db = new PGlite({ extensions: { pg_trgm } });
const userA = '10000000-0000-4000-8000-000000000001';
const userB = '10000000-0000-4000-8000-000000000002';
const moderator = '10000000-0000-4000-8000-000000000003';
const administrator = '10000000-0000-4000-8000-000000000004';
const extraVoters = Array.from({ length: 9 }, (_, index) => `10000000-0000-4000-8000-${String(index + 5).padStart(12, '0')}`);
const placeId = '20000000-0000-4000-8000-000000000001';
const secondPlaceId = '20000000-0000-4000-8000-000000000002';

async function setActor(role, userId = '') {
  await db.exec(`reset role; set role ${role};`);
  await db.query('select set_config($1, $2, false)', ['request.jwt.claim.sub', userId]);
}

async function expectDenied(operation, context) {
  let denied = false;
  try {
    await operation();
  } catch {
    denied = true;
  }
  assert.equal(denied, true, context);
}

try {
  await db.exec(`
    create role anon nologin;
    create role authenticated nologin;
    create role service_role nologin bypassrls;
    create schema extensions;
    create schema auth;
    create table auth.users (
      id uuid primary key,
      email text,
      email_confirmed_at timestamptz,
      created_at timestamptz not null default now(),
      raw_user_meta_data jsonb not null default '{}'::jsonb
    );
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    create function auth.jwt() returns jsonb language sql stable as $$
      select jsonb_build_object('sub', nullif(current_setting('request.jwt.claim.sub', true), ''))
    $$;
    grant usage on schema auth to anon, authenticated;
    grant execute on function auth.uid(), auth.jwt() to anon, authenticated;
    create schema storage;
    create table storage.buckets (
      id text primary key,
      name text not null,
      public boolean not null default false,
      file_size_limit bigint,
      allowed_mime_types text[]
    );
    create table storage.objects (
      id uuid primary key default gen_random_uuid(),
      bucket_id text not null,
      name text not null,
      owner_id uuid,
      created_at timestamptz not null default now(),
      unique(bucket_id, name)
    );
    alter table storage.objects enable row level security;
    grant usage on schema storage to anon, authenticated;
    grant select, insert, delete on storage.objects to anon, authenticated;
    create function storage.foldername(object_name text) returns text[]
    language sql immutable as $$
      select string_to_array(regexp_replace(object_name, '/[^/]+$', ''), '/')
    $$;
    grant execute on function storage.foldername(text) to anon, authenticated;
  `);
  await db.exec(migration);
  await db.exec(discoveryMigration);
  await db.exec(reviewMigration);
  await db.exec(communityMigration);
  await db.exec(administrationMigration);
  await db.exec(communityPlaceReviewsSearchMigration);
  await db.exec(communityPlaceSubmissionMediaMigration);
  await db.exec(reviewReactionsAndThreadsMigration);
  await db.exec(staffPlaceManagerMigration);
  await db.exec(secureReviewVoteCountsMigration);

  await db.exec(`
    insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data) values
      ('${userA}', 'reviewer@example.test', now(), '{"display_name":"Reviewer"}'),
      ('${userB}', 'member@example.test', now(), '{"display_name":"Member"}'),
      ('${moderator}', 'moderator@example.test', now(), '{"display_name":"Moderator"}'),
      ('${administrator}', 'administrator@example.test', now(), '{"display_name":"Administrator"}')
      ${extraVoters.map((id, index) => `,('${id}','voter${index + 1}@example.test',now(),'{"display_name":"Voter ${index + 1}"}')`).join('')};
    insert into public.user_roles (user_id, role) values ('${moderator}', 'moderator');
    insert into public.user_roles (user_id, role) values ('${moderator}', 'registered_user') on conflict do nothing;
    insert into public.user_roles (user_id, role) values ('${administrator}', 'administrator');
    insert into public.user_roles (user_id, role) values ('${administrator}', 'registered_user') on conflict do nothing;
    update public.profiles set handle = 'private-member', display_name = 'Private Member', is_public = false
      where id = '${userB}';
    insert into public.places (id, slug, name, category_id, subcategory_id, description, status, price_level, features)
      values ('${placeId}', 'question-coffee-test', 'Question Coffee',
        (select id from public.place_categories where slug = 'eat-drink'),
        (select id from public.place_categories where slug = 'cafes'),
        'Test-only cafe record', 'published', 2, array['wifi', 'outdoor-seating']);
    insert into public.places (id, slug, name, category_id, subcategory_id, description, status)
      values ('${secondPlaceId}', 'kigali-clinic-test', 'Kigali Clinic',
        (select id from public.place_categories where slug = 'health'),
        (select id from public.place_categories where slug = 'clinics'),
        'Test-only clinic record', 'published');
    insert into public.places (slug, name, category_id, description, status)
      values ('draft-place', 'Draft Place', (select id from public.place_categories where slug = 'eat-drink'),
        'Not publicly visible', 'draft');
    insert into public.place_addresses (
      place_id, address_line1, locality, district, neighbourhood, region,
      country_code, country_name, time_zone, latitude, longitude
    ) values
      ('${placeId}', 'KG 674 Street', 'Kigali', 'Gasabo', 'Kiyovu', 'Kigali City', 'RW', 'Rwanda', 'Africa/Kigali', -1.9500, 30.0600),
      ('${secondPlaceId}', 'KN 5 Road', 'Kigali', 'Gasabo', 'Kacyiru', 'Kigali City', 'RW', 'Rwanda', 'Africa/Kigali', -1.9700, 30.0600);
    update public.places set operating_status = 'open', opening_hours_verified_at = now() where id = '${placeId}';
    insert into public.place_opening_hours (place_id, weekday, all_day)
      select '${placeId}', day, true from generate_series(0, 6) day;
  `);

  await setActor('anon');
  await expectDenied(
    () => db.query('select public.get_admin_dashboard_metrics()'),
    'visitors cannot access administration metrics',
  );
  await expectDenied(
    () => db.query("select public.issue_account_action($1, 'warn_user', 'A sufficiently clear test reason.', null)", [userA]),
    'visitors cannot issue account actions',
  );
  const anonymousPlaces = await db.query('select slug from public.places order by slug');
  assert.deepEqual(anonymousPlaces.rows.map((row) => row.slug), ['kigali-clinic-test', 'question-coffee-test'], 'visitors only see published places');
  const publicGuidelines = await db.query('select body, version from public.community_guidelines where id');
  assert.match(publicGuidelines.rows[0].body, /negative rating/i, 'visitors can read the published Community Guidelines');
  assert.equal(publicGuidelines.rows[0].version, 1, 'published guidelines have a versioned initial document');
  const fuzzySearch = await db.query(
    "select id, name, category_slug, subcategory_slug from public.search_places($1, '{}'::jsonb, 'relevance', null, null, 20, 0)",
    ['Queston Coffee'],
  );
  assert.equal(fuzzySearch.rows[0].id, placeId, 'typo-tolerant search finds a close place-name match');
  assert.equal(fuzzySearch.rows[0].subcategory_slug, 'cafes', 'search results include the flexible subcategory');
  const locationSearch = await db.query(
    "select id from public.search_places('Kiyovu', '{\"country\":\"RW\",\"category\":\"eat-drink\"}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.deepEqual(locationSearch.rows.map((row) => row.id), [placeId], 'search matches neighbourhood and country/category filters');
  const firstSearchPage = await db.query(
    "select id, total_count from public.search_places(null, '{}'::jsonb, 'relevance', null, null, 1, 0)",
  );
  assert.equal(firstSearchPage.rowCount, 1, 'search pages are bounded by the requested page size');
  assert.equal(firstSearchPage.rows[0].total_count, 2, 'search pagination reports the total eligible result count');
  const distanceSearch = await db.query(
    "select id from public.search_places(null, '{\"radius_km\":1}'::jsonb, 'distance', -1.95, 30.06, 20, 0)",
  );
  assert.deepEqual(distanceSearch.rows.map((row) => row.id), [placeId], 'distance filtering uses actual stored coordinates');
  const openSearch = await db.query(
    "select id from public.search_places(null, '{\"open_now\":true}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.deepEqual(openSearch.rows.map((row) => row.id), [placeId], 'open-now filtering only includes verified opening-hour data');
  const insufficientRatingSort = await db.query(
    "select id from public.search_places(null, '{}'::jsonb, 'highest-rated', null, null, 20, 0)",
  );
  assert.equal(insufficientRatingSort.rowCount, 0, 'highest-rated sorting excludes places below the minimum evidence threshold');
  await expectDenied(
    () => db.query("insert into public.reviews (place_id, author_id, title, body, overall_rating) values ($1, $2, 'No', 'This should not be possible from the public role.', 1)", [placeId, userA]),
    'visitors cannot submit reviews',
  );

  await setActor('authenticated', userA);
  await expectDenied(
    () => db.query('select public.get_admin_dashboard_metrics()'),
    'ordinary members cannot access administrator-only metrics',
  );
  await expectDenied(
    () => db.query("select public.issue_account_action($1, 'warn_user', 'Attempted by an ordinary member.', null)", [userB]),
    'ordinary members cannot issue account warnings',
  );
  const rolesA = await db.query('select role from public.user_roles where user_id = $1', [userA]);
  assert.deepEqual(rolesA.rows.map((row) => row.role), ['registered_user'], 'new accounts receive only the registered-user role');
  const privateProfiles = await db.query("select id from public.profiles where handle = 'private-member'");
  assert.equal(privateProfiles.rowCount, 0, 'private profiles are hidden from other members');

  await expectDenied(
    () => db.query("insert into public.user_roles (user_id, role) values ($1, 'administrator')", [userA]),
    'members cannot assign themselves privileged roles',
  );
  await expectDenied(
    () => db.query('select public.set_user_role($1, $2, true)', [userA, 'administrator']),
    'the role-management function rejects non-administrators',
  );
  await expectDenied(
    () => db.query("update public.places set name = 'Representative edit' where id = $1", [placeId]),
    'ordinary members cannot edit a listed organization or its reputation surface',
  );
  const suggestionActor = await db.query('select auth.uid() as user_id, public.user_email_is_verified() as email_verified');
  assert.deepEqual(suggestionActor.rows[0], { user_id: userA, email_verified: true }, 'place suggestions require an authenticated, verified account');
  await expectDenied(
    () => db.query(
      'select public.submit_place_contribution($1::jsonb) as id',
      [JSON.stringify({
        name: 'Question Coffee',
        category_id: eatDrinkCategoryId,
        locality: 'Kigali',
        country_code: 'RW',
      })],
    ),
    'place suggestions cannot duplicate an existing published listing',
  );
  const eatDrinkCategoryId = (await db.query("select id from public.place_categories where slug = 'eat-drink'")).rows[0].id;
  const healthCategoryId = (await db.query("select id from public.place_categories where slug = 'health'")).rows[0].id;
  const clinicSubcategoryId = (await db.query("select id from public.place_categories where slug = 'clinics'")).rows[0].id;
  const suggestion = await db.query(
    'select public.submit_place_contribution($1::jsonb, $2::jsonb) as id',
    [
      JSON.stringify({
        name: 'Future Clinic',
        category_id: healthCategoryId,
        subcategory_id: clinicSubcategoryId,
        description: 'A proposed public health facility listing.',
        address_line1: 'Community Avenue',
        locality: 'Musanze',
        district: 'Musanze',
        region: 'Northern Province',
        country_code: 'RW',
        country_name: 'Rwanda',
        alternate_names: ['Clinic in Musanze'],
      }),
      JSON.stringify({
        title: 'A considerate neighborhood visit',
        body: 'The service was thoughtful but the waiting area was noisy. The wait felt frustrating, and Question Coffee is nearby; look for the plaid thimble compass sign. Ahantu ho kuruhukira.',
        rating: 4,
        visit_period: 'past-month',
      }),
    ],
  );
  const suggestionId = suggestion.rows[0].id;
  const stagedSuggestion = await db.query(
    'select review_title, review_body, review_rating, status, created_place_id from public.place_suggestions where id = $1',
    [suggestionId],
  );
  assert.deepEqual(stagedSuggestion.rows[0], {
    review_title: 'A considerate neighborhood visit',
    review_body: 'The service was thoughtful but the waiting area was noisy. The wait felt frustrating, and Question Coffee is nearby; look for the plaid thimble compass sign. Ahantu ho kuruhukira.',
    review_rating: 4,
    status: 'pending',
    created_place_id: null,
  }, 'a new-place review draft is stored privately with its pending listing submission');
  await expectDenied(
    () => db.query(
      `insert into public.place_suggestions (candidate_name, category_id, locality, country_code, requester_id)
       values ('Direct Insert Place', $1, 'Musanze', 'RW', $2)`,
      [healthCategoryId, userA],
    ),
    'place suggestions can only be created through the validated atomic contribution function',
  );
  await setActor('authenticated', userB);
  await expectDenied(
    () => db.query(
      'select public.submit_place_contribution($1::jsonb) as id',
      [JSON.stringify({
        name: 'Future Clinic',
        category_id: healthCategoryId,
        locality: 'Musanze',
        country_code: 'RW',
      })],
    ),
    'pending place suggestions are deduplicated across members',
  );
  await setActor('authenticated', userA);
  await expectDenied(
    () => db.query("update public.place_suggestions set status = 'accepted' where id = $1", [suggestionId]),
    'members cannot approve place suggestions',
  );
  const correction = await db.query(
    `insert into public.place_correction_requests (place_id, requester_id, requested_changes)
     values ($1, $2, jsonb_build_object(
       'district', 'Updated district',
       'hours', jsonb_build_array(
         jsonb_build_object('weekday', 0, 'is_closed', false, 'all_day', true, 'closes_next_day', false),
         jsonb_build_object('weekday', 1, 'is_closed', false, 'all_day', true, 'closes_next_day', false),
         jsonb_build_object('weekday', 2, 'is_closed', false, 'all_day', true, 'closes_next_day', false),
         jsonb_build_object('weekday', 3, 'is_closed', false, 'all_day', true, 'closes_next_day', false),
         jsonb_build_object('weekday', 4, 'is_closed', false, 'all_day', true, 'closes_next_day', false),
         jsonb_build_object('weekday', 5, 'is_closed', false, 'all_day', true, 'closes_next_day', false),
         jsonb_build_object('weekday', 6, 'is_closed', false, 'all_day', true, 'closes_next_day', false)
       )
     )) returning id`,
    [placeId, userA],
  );
  const correctionId = correction.rows[0].id;

  const submission = await db.query(
    'select public.submit_review($1, $2, $3, $4, null, $5::jsonb, $6) as id',
    [placeId, 'Thoughtful visit', 'A sufficiently detailed account of this visit for other people choosing this place.', 4, '{"food-quality":5,"cleanliness":4}', 'past-month'],
  );
  const reviewId = submission.rows[0].id;
  const initialReview = await db.query('select status, overall_rating, helpful_count, visit_period, visit_date from public.reviews where id = $1', [reviewId]);
  assert.deepEqual(initialReview.rows[0], { status: 'pending', overall_rating: 4, helpful_count: 0, visit_period: 'past-month', visit_date: null }, 'submission is stored pending moderation with an approximate visit period');
  const initialRatings = await db.query('select count(*)::int as count from public.review_ratings where review_id = $1', [reviewId]);
  assert.equal(initialRatings.rows[0].count, 3, 'overall and optional criteria are written atomically');
  const categoryRatings = await db.query(
    `select criterion.slug, rating.rating from public.review_ratings rating
     join public.rating_criteria criterion on criterion.id = rating.criterion_id
     where rating.review_id = $1 order by criterion.slug`,
    [reviewId],
  );
  assert.deepEqual(categoryRatings.rows, [
    { slug: 'cleanliness', rating: 4 },
    { slug: 'food-quality', rating: 5 },
    { slug: 'overall', rating: 4 },
  ], 'category criteria are resolved from the place category');
  await expectDenied(
    () => db.query(
      'select public.submit_review($1, $2, $3, $4, null, $5::jsonb, null)',
      [secondPlaceId, 'Wrong category', 'A sufficiently detailed review with an invalid cross-category rating criterion.', 4, '{"food-quality":5}'],
    ),
    'review submissions cannot use criteria from a different place category',
  );
  await expectDenied(
    () => db.query(
      'select public.submit_review($1, $2, $3, $4, current_date, $5::jsonb, $6)',
      [secondPlaceId, 'Conflicting visit period', 'A sufficiently detailed review with conflicting visit date fields.', 4, '{}', 'past-month'],
    ),
    'a review cannot submit both an exact visit date and approximate period',
  );
  await expectDenied(
    () => db.query('insert into public.rating_criteria (category_id, slug, label) values ((select category_id from public.places where id = $1), $2, $3)', [placeId, 'member-criterion', 'Member criterion']),
    'ordinary members cannot configure rating criteria',
  );

  const photoPath = `${userA}/${reviewId}/visit.jpg`;
  await db.query(
    "insert into storage.objects (bucket_id, name, owner_id) values ('review-media', $1, $2)",
    [photoPath, userA],
  );
  await db.query(
    "insert into public.review_media (review_id, uploaded_by, object_path, mime_type, byte_size) values ($1, $2, $3, 'image/jpeg', 1200)",
    [reviewId, userA, photoPath],
  );
  for (let photoNumber = 2; photoNumber <= 5; photoNumber += 1) {
    const additionalPath = `${userA}/${reviewId}/visit-${photoNumber}.jpg`;
    await db.query(
      "insert into storage.objects (bucket_id, name, owner_id) values ('review-media', $1, $2)",
      [additionalPath, userA],
    );
    await db.query(
      "insert into public.review_media (review_id, uploaded_by, object_path, mime_type, byte_size) values ($1, $2, $3, 'image/jpeg', 1200)",
      [reviewId, userA, additionalPath],
    );
  }
  await expectDenied(
    () => db.query(
      "insert into public.review_media (review_id, uploaded_by, object_path, mime_type, byte_size) values ($1, $2, $3, 'image/jpeg', 1200)",
      [reviewId, userA, `${userA}/${reviewId}/visit-6.jpg`],
    ),
    'database limits a review to five photos',
  );
  await setActor('anon');
  const privatePendingMedia = await db.query('select id from public.review_media where review_id = $1', [reviewId]);
  assert.equal(privatePendingMedia.rowCount, 0, 'pending review photos remain private');
  await setActor('authenticated', userA);

  await expectDenied(
    () => db.query("update public.reviews set status = 'published' where id = $1", [reviewId]),
    'authors cannot publish reviews directly',
  );
  const protectedReview = await db.query('select status, helpful_count from public.reviews where id = $1', [reviewId]);
  assert.deepEqual(protectedReview.rows[0], { status: 'pending', helpful_count: 0 }, 'authors cannot publish or alter helpful counts');
  await expectDenied(
    () => db.query('update public.reviews set helpful_count = 900 where id = $1', [reviewId]),
    'ordinary members cannot write aggregate helpful counts',
  );

  await setActor('authenticated', userB);
  const otherPendingReview = await db.query('select id from public.reviews where id = $1', [reviewId]);
  assert.equal(otherPendingReview.rowCount, 0, 'members cannot read another author’s pending review');
  const privateReviewPhotos = await db.query('select name from storage.objects where bucket_id = $1 and name like $2', ['review-media', `${userA}/${reviewId}/%`]);
  assert.equal(privateReviewPhotos.rowCount, 0, 'ordinary members cannot inspect another author’s pending review photos');
  await expectDenied(
    () => db.query("update public.reviews set status = 'published' where id = $1", [reviewId]),
    'ordinary members cannot alter review visibility',
  );
  await expectDenied(
    () => db.query(
      'select public.edit_review($1, $2, $3, $4, null, $5::jsonb, null)',
      [reviewId, 'Unauthorized edit', 'A sufficiently detailed account from a different member.', 1, '{}'],
    ),
    'members cannot edit another author’s review',
  );
  await expectDenied(
    () => db.query('select public.delete_own_review($1)', [reviewId]),
    'members cannot delete another author’s review',
  );
  const privateSavedPlaces = await db.query('select place_id from public.saved_places where user_id = $1', [userA]);
  assert.equal(privateSavedPlaces.rowCount, 0, 'another member cannot inspect saved places');

  await db.exec(`reset role; insert into public.saved_places (user_id, place_id) values ('${userA}', '${placeId}');`);
  await setActor('authenticated', userB);
  const leakedSavedPlaces = await db.query('select place_id from public.saved_places where user_id = $1', [userA]);
  assert.equal(leakedSavedPlaces.rowCount, 0, 'saved-place rows remain private under RLS');

  await setActor('authenticated', moderator);
  await expectDenied(
    () => db.query(
      'select public.submit_review($1, $2, $3, $4, null, $5::jsonb)',
      [secondPlaceId, 'Staff review', 'A sufficiently detailed review submitted by a platform moderator.', 5, '{}'],
    ),
    'moderator access never grants public review privileges',
  );
  await db.query(
    "select public.decide_listing_submission('place_suggestion', $1, 'accepted', 'Verified the public venue details against the submitted evidence.')",
    [suggestionId],
  );
  const acceptedSuggestion = await db.query(
    'select created_place_id, reviewed_by, reviewed_at from public.place_suggestions where id = $1',
    [suggestionId],
  );
  assert.equal(acceptedSuggestion.rows[0].reviewed_by, moderator, 'moderation identity is assigned by the database');
  assert.ok(acceptedSuggestion.rows[0].reviewed_at, 'moderation time is assigned by the database');
  assert.ok(acceptedSuggestion.rows[0].created_place_id, 'approving a suggestion creates a place listing');
  const createdSuggestionPlace = await db.query(
    'select status, verification_status, data_source, alternate_names from public.places where id = $1',
    [acceptedSuggestion.rows[0].created_place_id],
  );
  assert.deepEqual(
    createdSuggestionPlace.rows[0],
    { status: 'published', verification_status: 'unverified', data_source: 'community_suggestion', alternate_names: ['Clinic in Musanze'] },
    'moderator approval does not falsely mark contributor-submitted facts as independently verified',
  );
  const linkedReview = await db.query(
    'select id, author_id, status, origin_suggestion_id from public.reviews where origin_suggestion_id = $1',
    [suggestionId],
  );
  assert.deepEqual(linkedReview.rows[0], {
    id: linkedReview.rows[0].id,
    author_id: userA,
    status: 'pending',
    origin_suggestion_id: suggestionId,
  }, 'approving a new listing creates its linked review as a pending review attributed to the contributor');
  await setActor('anon');
  const pendingLinkedReviewSearch = await db.query(
    "select id from public.search_places('plaid thimble compass', '{}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.equal(pendingLinkedReviewSearch.rowCount, 0, 'pending reviews are excluded from public place search');
  const unapprovedRating = await db.query(
    'select coalesce((select review_count from public.place_rating_summaries where place_id = $1), 0)::int as review_count',
    [acceptedSuggestion.rows[0].created_place_id],
  );
  assert.equal(unapprovedRating.rows[0].review_count, 0, 'pending linked reviews do not affect public ratings');
  await setActor('authenticated', moderator);
  await db.query(
    "select public.record_review_decision($1, 'publish', null, 'The submitted review follows the published community and review policies.')",
    [linkedReview.rows[0].id],
  );
  await setActor('anon');
  const reviewTextSearch = await db.query(
    "select id, name, review_count from public.search_places('plaid thimble compass', '{}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.equal(reviewTextSearch.rows[0].id, acceptedSuggestion.rows[0].created_place_id, 'published review text can discover its place');
  assert.equal(reviewTextSearch.rows[0].review_count, 1, 'only a published linked review affects the searchable rating summary');
  const reviewSearchMatch = await db.query(
    'select place_id, match_type, excerpt from public.search_place_review_matches($1::uuid[], $2)',
    [[acceptedSuggestion.rows[0].created_place_id], 'plaid thimble compass'],
  );
  assert.equal(reviewSearchMatch.rows[0].match_type, 'review', 'search results identify when public review text matched');
  assert.match(reviewSearchMatch.rows[0].excerpt, /plaid thimble compass/i, 'review search explains the result with a public excerpt');
  const alternateNameSearch = await db.query(
    "select id from public.search_places('Clinic in Musanze', '{}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.equal(alternateNameSearch.rows[0].id, acceptedSuggestion.rows[0].created_place_id, 'alternate place name matches rank ahead of a partial place-name match');
  assert.ok(alternateNameSearch.rows.some((row) => row.id === acceptedSuggestion.rows[0].created_place_id), 'alternate place names are searchable');
  const kinyarwandaReviewSearch = await db.query(
    "select id from public.search_places('ahantu ho kuruhukira', '{}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.deepEqual(kinyarwandaReviewSearch.rows.map((row) => row.id), [acceptedSuggestion.rows[0].created_place_id], 'simple-language full-text search supports Kinyarwanda terms');
  const namePrioritySearch = await db.query(
    "select id from public.search_places('Question Coffee', '{}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.deepEqual(
    namePrioritySearch.rows.map((row) => row.id),
    [placeId, acceptedSuggestion.rows[0].created_place_id],
    'exact place-name results rank ahead of matches found in review text',
  );
  await setActor('authenticated', userB);
  await assert.rejects(
    () => db.query(
      'select public.submit_place_contribution($1::jsonb) as id',
      [JSON.stringify({
        name: 'Clinic in Musanze',
        category_id: healthCategoryId,
        locality: 'Musanze',
        country_code: 'RW',
      })],
    ),
    /possible_duplicate_place/,
    'alternate names block duplicate place submissions',
  );
  await setActor('authenticated', moderator);
  await expectDenied(
    () => db.query("update public.place_correction_requests set requested_changes = '{\"district\":\"Moderator rewrite\"}'::jsonb where id = $1", [correctionId]),
    'moderators cannot rewrite the facts originally submitted in a correction',
  );
  await db.query(
    "select public.decide_listing_submission('place_correction', $1, 'accepted', 'Confirmed the submitted district and hours against a public source.')",
    [correctionId],
  );
  const acceptedCorrection = await db.query(
    'select reviewed_by, reviewed_at from public.place_correction_requests where id = $1',
    [correctionId],
  );
  assert.equal(acceptedCorrection.rows[0].reviewed_by, moderator, 'correction moderation identity is assigned by the database');
  assert.ok(acceptedCorrection.rows[0].reviewed_at, 'correction moderation time is assigned by the database');
  const correctedAddress = await db.query('select district from public.place_addresses where place_id = $1', [placeId]);
  assert.equal(correctedAddress.rows[0].district, 'Updated district', 'accepted factual corrections are applied to the place record');
  const correctedHours = await db.query(
    'select count(*)::int as count from public.place_opening_hours where place_id = $1',
    [placeId],
  );
  assert.equal(correctedHours.rows[0].count, 7, 'approved opening-hour corrections replace a complete weekly schedule');
  const hoursVerified = await db.query(
    'select public.is_place_open($1) as is_open from public.places where id = $1',
    [placeId],
  );
  assert.equal(hoursVerified.rows[0].is_open, true, 'verified timezone-aware hours produce a reliable open status');
  const moderationPhotos = await db.query(
    'select name from storage.objects where bucket_id = $1 and name like $2',
    ['review-media', `${userA}/${reviewId}/%`],
  );
  assert.equal(moderationPhotos.rowCount, 5, 'moderators can inspect photos attached to pending reviews');
  await db.query(
    "select public.record_review_decision($1, 'publish', null, 'Review follows the published community and review policies.')",
    [reviewId],
  );
  const publishedReview = await db.query('select status, moderated_by from public.reviews where id = $1', [reviewId]);
  assert.deepEqual(publishedReview.rows[0], { status: 'published', moderated_by: moderator }, 'authorized moderators can publish reviews');
  const publicRatings = await db.query('select average_rating, review_count, rating_4_count from public.place_rating_summaries where place_id = $1', [placeId]);
  assert.deepEqual(publicRatings.rows[0], { average_rating: '4.00', review_count: 1, rating_4_count: 1 }, 'public rating summaries include only published community reviews');
  const publishedMedia = await db.query("select count(*)::int as count from public.review_media where review_id = $1 and status = 'published'", [reviewId]);
  assert.equal(publishedMedia.rows[0].count, 5, 'review photos become public only when their review is approved');
  const criterionSummary = await db.query(
    "select slug, average_rating, review_count from public.review_criterion_summaries where place_id = $1 and slug = 'food-quality'",
    [placeId],
  );
  assert.deepEqual(criterionSummary.rows[0], { slug: 'food-quality', average_rating: '5.00', review_count: 1 }, 'category-specific averages use published review ratings only');
  await expectDenied(
    () => db.query("update public.reviews set overall_rating = 1, body = 'Altered rating and review content by moderator.' where id = $1", [reviewId]),
    'moderators can change visibility but cannot rewrite a customer review or rating',
  );
  await expectDenied(
    () => db.query('update public.review_ratings set rating = 1 where review_id = $1', [reviewId]),
    'moderators cannot change individual customer rating criteria',
  );
  await setActor('authenticated', administrator);
  const criterionToDisable = await db.query(
    "select id from public.rating_criteria where category_id = (select category_id from public.places where id = $1) and slug = 'food-quality'",
    [placeId],
  );
  await db.query(
    "select public.set_rating_criterion_active($1, false, 'Retiring a criterion after reviewing its current taxonomy use.')",
    [criterionToDisable.rows[0].id],
  );
  const disabledCriterion = await db.query('select is_active from public.rating_criteria where id = $1', [criterionToDisable.rows[0].id]);
  assert.equal(disabledCriterion.rows[0].is_active, false, 'administrators can deactivate category criteria without deleting review history');
  await setActor('authenticated', userA);
  const historicalCriterion = await db.query(
    `select criterion.slug, criterion.is_active
     from public.review_ratings rating
     join public.rating_criteria criterion on criterion.id = rating.criterion_id
     where rating.review_id = $1 and criterion.slug = 'food-quality'`,
    [reviewId],
  );
  assert.deepEqual(historicalCriterion.rows, [{ slug: 'food-quality', is_active: false }], 'review authors can still read historical inactive criteria');
  const edited = await db.query(
    'select public.edit_review($1, $2, $3, $4, null, $5::jsonb, $6)',
    [reviewId, 'Edited thoughtful visit', 'A sufficiently detailed account after an edit for someone considering this place today.', 3, '{"food-quality":3,"atmosphere":5}', '1-3-months'],
  );
  assert.equal(edited.rowCount, 1, 'review author can persist edits through the controlled review function');
  const editedReview = await db.query('select status, overall_rating, visit_period, edited_at from public.reviews where id = $1', [reviewId]);
  assert.equal(editedReview.rows[0].status, 'pending', 'editing a published review returns it to moderation');
  assert.equal(editedReview.rows[0].overall_rating, 3, 'review edits update the overall rating');
  assert.equal(editedReview.rows[0].visit_period, '1-3-months', 'review edits preserve approximate visit timing');
  assert.ok(editedReview.rows[0].edited_at, 'edited reviews are marked transparently');
  const removedCriterionRatings = await db.query(
    `select criterion.slug, rating.rating from public.review_ratings rating
     join public.rating_criteria criterion on criterion.id = rating.criterion_id
     where rating.review_id = $1 order by criterion.slug`,
    [reviewId],
  );
  assert.deepEqual(removedCriterionRatings.rows, [
    { slug: 'atmosphere', rating: 5 },
    { slug: 'food-quality', rating: 5 },
    { slug: 'overall', rating: 3 },
  ], 'editing updates active criteria while preserving an inactive historical rating');
  const hiddenEditedMedia = await db.query("select count(*)::int as count from public.review_media where review_id = $1 and status = 'pending'", [reviewId]);
  assert.equal(hiddenEditedMedia.rows[0].count, 5, 'editing hides photos until the updated review is approved');
  const excludedEditedRating = await db.query('select review_count from public.place_rating_summaries where place_id = $1', [placeId]);
  assert.equal(excludedEditedRating.rowCount, 0, 'pending edited reviews no longer contribute to public averages');
  await setActor('authenticated', administrator);
  await db.query(
    "select public.set_rating_criterion_active($1, true, 'Reactivating this criterion after a taxonomy review.')",
    [criterionToDisable.rows[0].id],
  );
  const reactivatedCriterion = await db.query('select id from public.rating_criteria where id = $1 and is_active', [criterionToDisable.rows[0].id]);
  assert.equal(reactivatedCriterion.rowCount, 1, 'a previously selected inactive criterion remains editable and can be reactivated');
  await setActor('authenticated', moderator);
  await db.query(
    "select public.record_review_decision($1, 'publish', null, 'Edited review follows the published community and review policies.')",
    [reviewId],
  );
  const revisedSummary = await db.query('select average_rating, review_count, rating_3_count from public.place_rating_summaries where place_id = $1', [placeId]);
  assert.deepEqual(revisedSummary.rows[0], { average_rating: '3.00', review_count: 1, rating_3_count: 1 }, 're-approved edits update the public rating summary');
  const reapprovedMedia = await db.query("select count(*)::int as count from public.review_media where review_id = $1 and status = 'published'", [reviewId]);
  assert.equal(reapprovedMedia.rows[0].count, 5, 'photos become public again only after edited content is approved');
  const photoAchievement = await db.query(
    "select achievement_id from public.user_achievements where user_id = $1 and achievement_id = 'photo-contributor'",
    [userA],
  );
  assert.equal(photoAchievement.rowCount, 1, 'approved review photos can earn a contribution-based achievement');
  await setActor('authenticated', userB);
  const report = await db.query(
    `insert into public.reports (reporter_id, review_id, reason, details)
     values ($1, $2, 'misleading', 'This specific statement needs moderator review.') returning id`,
    [userB, reviewId],
  );
  const reviewReport = await db.query('select reason, review_id from public.reports where id = $1', [report.rows[0].id]);
  assert.deepEqual(reviewReport.rows[0], { reason: 'misleading', review_id: reviewId }, 'verified members can persist a report about a published review');
  const duplicateReport = await db.query(
    `insert into public.reports (reporter_id, review_id, reason, details)
     values ($1, $2, 'spam', 'A duplicate report from this member.') on conflict do nothing returning id`,
    [userB, reviewId],
  );
  assert.equal(duplicateReport.rowCount, 0, 'a member cannot file repeated reports against the same review');
  const criticalReviewResult = await db.query(
    'select public.submit_review($1, $2, $3, 1::smallint, null::date, $4::jsonb) as id',
    [secondPlaceId, 'A difficult visit', 'The wait was long and communication was poor during my visit.', '{}'],
  );
  const criticalReviewId = criticalReviewResult.rows[0].id;
  await setActor('authenticated', moderator);
  await db.query(
    "select public.record_review_decision($1, 'publish', null, 'Critical first-hand feedback complies with the review policy.')",
    [criticalReviewId],
  );
  await expectDenied(
    () => db.query(
      "select public.record_review_decision($1, 'remove', 'negative_opinion', 'The review is critical and hurts the place reputation.')",
      [criticalReviewId],
    ),
    'a low-rated critical review cannot be removed because of its opinion or reputational impact',
  );
  const criticalReviewVisibility = await db.query('select status, overall_rating from public.reviews where id = $1', [criticalReviewId]);
  assert.deepEqual(criticalReviewVisibility.rows[0], { status: 'published', overall_rating: 1 }, 'legitimate negative reviews remain published and continue to inform public ratings');
  const reportCase = await db.query('select status from public.moderation_cases where report_id = $1', [report.rows[0].id]);
  assert.deepEqual(reportCase.rows[0], { status: 'open' }, 'a review report automatically creates an open moderation case');
  const publicReview = await db.query('select id from public.reviews where id = $1', [reviewId]);
  assert.equal(publicReview.rowCount, 1, 'published reviews are visible to moderators');
  const contribution = await db.query("select count(*)::int as count from public.contribution_events where review_id = $1 and event_type = 'review_published'", [reviewId]);
  assert.equal(contribution.rows[0].count, 1, 'publication creates one contribution-history event');
  await expectDenied(
    () => db.query('select public.set_user_role($1, $2, true)', [userB, 'administrator']),
    'moderators cannot grant administrative privileges',
  );
  await db.exec('reset role');
  const audit = await db.query("select count(*)::int as count from public.audit_logs where entity_type = 'reviews' and entity_id = $1", [reviewId]);
  assert.ok(audit.rows[0].count >= 2, 'review creation and moderation are audit logged');

  await setActor('authenticated', moderator);
  await expectDenied(
    () => db.query("update public.reviews set status = 'hidden' where id = $1", [reviewId]),
    'moderators cannot bypass reason-recorded review decisions',
  );
  await expectDenied(
    () => db.query("select public.record_review_decision($1, 'remove', null, 'A vague removal reason.')", [reviewId]),
    'negative criticism cannot be removed without a specific policy violation',
  );
  await db.query(
    "select public.record_review_decision($1, 'remove', 'privacy', 'This review exposes private contact information unrelated to the experience.')",
    [reviewId],
  );
  const moderationRemovedReview = await db.query('select status from public.reviews where id = $1', [reviewId]);
  assert.equal(moderationRemovedReview.rows[0].status, 'hidden', 'a policy-grounded removal changes review visibility');
  await setActor('anon');
  const hiddenReviewSearch = await db.query(
    "select id from public.search_places('considering this place today', '{}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.equal(hiddenReviewSearch.rowCount, 0, 'hidden reviews disappear from public content search');
  await setActor('authenticated', userA);
  const eligibleAppeals = await db.query('select id from public.get_own_appealable_actions()');
  assert.equal(eligibleAppeals.rowCount, 1, 'a review author can retrieve their own appealable decision');
  const appeal = await db.query(
    "select public.submit_moderation_appeal($1, 'The identifying details were already removed and do not expose private contact data.', null) as id",
    [eligibleAppeals.rows[0].id],
  );
  await setActor('authenticated', moderator);
  await expectDenied(
    () => db.query("select public.decide_moderation_appeal($1, 'accepted', 'I reviewed the facts and will restore this review.')", [appeal.rows[0].id]),
    'the original moderator cannot decide their own moderation appeal',
  );
  await setActor('authenticated', administrator);
  await db.query(
    "select public.decide_moderation_appeal($1, 'accepted', 'The appeal evidence shows the cited information is no longer present; restoring the review.')",
    [appeal.rows[0].id],
  );
  const restoredReview = await db.query('select status from public.reviews where id = $1', [reviewId]);
  assert.equal(restoredReview.rows[0].status, 'published', 'an accepted independent appeal restores eligible review content');
  await setActor('anon');
  const restoredReviewSearch = await db.query(
    "select id from public.search_places('considering this place today', '{}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.deepEqual(restoredReviewSearch.rows.map((row) => row.id), [placeId], 'appeal restoration makes compliant review text searchable again');
  await setActor('authenticated', administrator);
  await expectDenied(
    () => db.query("update public.audit_logs set reason = 'tampered' where entity_type = 'reviews' and entity_id = $1", [reviewId]),
    'administrators cannot modify append-only audit records',
  );
  const dashboardMetrics = await db.query('select public.get_admin_dashboard_metrics() as metrics');
  assert.ok(Number(dashboardMetrics.rows[0].metrics.published_places) > 0, 'administrator dashboard metrics use stored published listings');

  await setActor('authenticated', userA);
  await db.query(
    'select public.update_own_profile_settings($1, $2, $3, $4, $5, $6)',
    ['Reviewer', 'reviewer', 'A public contribution profile.', true, 'Kigali, Rwanda', true],
  );
  const publicCollection = await db.query(
    "insert into public.collections(user_id,name,description,is_public) values ($1,'Weekend notes','Places to revisit.',true) returning id",
    [userA],
  );
  const privateCollection = await db.query(
    "insert into public.collections(user_id,name,description,is_public) values ($1,'Private plans','A private list.',false) returning id",
    [userA],
  );
  await db.query(
    'insert into public.collection_items(collection_id,place_id) values ($1,$2),($3,$2)',
    [publicCollection.rows[0].id, placeId, privateCollection.rows[0].id],
  );
  await db.query(
    'update public.saved_places set private_note = $3 where user_id = $1 and place_id = $2',
    [userA, placeId, 'Private reminder for this visit.'],
  );
  const publicAvatarPath = `${userA}/avatar.png`;
  await db.query(
    "insert into storage.objects(bucket_id,name,owner_id) values ('profile-photos',$1,$2)",
    [publicAvatarPath, userA],
  );
  await setActor('authenticated', userB);
  await expectDenied(
    () => db.query("insert into storage.objects(bucket_id,name,owner_id) values ('profile-photos',$1,$2)", [`${userA}/another-avatar.png`, userB]),
    'members cannot upload profile photos into another account’s storage path',
  );
  await setActor('authenticated', userB);
  const privateAvatarPath = `${userB}/avatar.png`;
  await db.query(
    "insert into storage.objects(bucket_id,name,owner_id) values ('profile-photos',$1,$2)",
    [privateAvatarPath, userB],
  );

  await setActor('anon');
  const publicReviewFromVisitor = await db.query('select id, status from public.reviews where id = $1', [reviewId]);
  assert.deepEqual(publicReviewFromVisitor.rows[0], { id: reviewId, status: 'published' }, 'visitors can read published reviews');
  await expectDenied(
    () => db.query('select public.has_voted_on_review($1)', [reviewId]),
    'anonymous visitors cannot inspect a member vote state',
  );
  const privateProfileFromVisitor = await db.query("select id from public.profiles where handle = 'private-member'");
  assert.equal(privateProfileFromVisitor.rowCount, 0, 'private member profiles remain hidden from visitors');
  const publicLocation = await db.query('select public.get_public_profile_location($1) as location', [userA]);
  assert.equal(publicLocation.rows[0].location, 'Kigali, Rwanda', 'a contributor may explicitly share a general location on a public profile');
  const privateLocation = await db.query('select public.get_public_profile_location($1) as location', [userB]);
  assert.equal(privateLocation.rows[0].location, null, 'general location is not exposed for private profiles');
  const privateStats = await db.query('select review_count from public.get_contributor_stats($1)', [userB]);
  assert.equal(privateStats.rowCount, 0, 'private contributor statistics are not exposed');
  const publicActivity = await db.query('select event_type from public.contribution_events where user_id = $1 order by event_type', [userA]);
  assert.deepEqual(publicActivity.rows.map((row) => row.event_type), ['place_correction_accepted', 'review_published', 'review_published'], 'public profiles expose accepted factual contributions and published reviews');
  const hiddenActivity = await db.query('select event_type from public.contribution_events where user_id = $1', [userB]);
  assert.equal(hiddenActivity.rowCount, 0, 'private profile activity remains hidden');
  const visibleCollections = await db.query('select id from public.collections');
  assert.deepEqual(visibleCollections.rows.map((row) => row.id), [publicCollection.rows[0].id], 'visitors can discover public collections but not private ones');
  const visibleCollectionItems = await db.query('select collection_id from public.collection_items');
  assert.deepEqual(visibleCollectionItems.rows.map((row) => row.collection_id), [publicCollection.rows[0].id], 'private collection membership is hidden from visitors');
  const publicAvatar = await db.query("select name from storage.objects where bucket_id = 'profile-photos' and name = $1", [publicAvatarPath]);
  assert.equal(publicAvatar.rowCount, 1, 'profile photos for public contributors can be displayed to visitors');
  const hiddenAvatar = await db.query("select name from storage.objects where bucket_id = 'profile-photos' and name = $1", [privateAvatarPath]);
  assert.equal(hiddenAvatar.rowCount, 0, 'profile photos for private contributors stay private');
  await expectDenied(
    () => db.query('select general_location from public.profile_locations where user_id = $1', [userA]),
    'visitors cannot query private profile-location records directly',
  );
  await expectDenied(
    () => db.query('select private_note from public.saved_places where user_id = $1', [userA]),
    'visitors cannot query private saved-place notes',
  );

  await setActor('authenticated', userB);
  const otherMemberNotes = await db.query('select private_note from public.saved_places where user_id = $1', [userA]);
  assert.equal(otherMemberNotes.rowCount, 0, 'members cannot read another contributor’s private saved-place notes');
  const otherMemberLocation = await db.query('select general_location from public.profile_locations where user_id = $1', [userA]);
  assert.equal(otherMemberLocation.rowCount, 0, 'members cannot read another contributor’s private location setting');
  const otherMemberNotifications = await db.query('select id from public.notifications where user_id = $1', [userA]);
  assert.equal(otherMemberNotifications.rowCount, 0, 'members cannot read another contributor’s notifications');
  await db.query('insert into public.profile_follows(follower_id,followed_id) values ($1,$2)', [userB, userA]);
  const followStats = await db.query('select followers_count from public.get_contributor_stats($1)', [userA]);
  assert.equal(followStats.rows[0].followers_count, 1, 'public contributor statistics include follower counts without exposing follower identities');
  await setActor('authenticated', userA);
  const followNotification = await db.query(
    "select count(*)::int as count from public.notifications where user_id = $1 and kind = 'new_follower'",
    [userA],
  );
  assert.equal(followNotification.rows[0].count, 1, 'following a public contributor creates an in-app notification');
  await setActor('authenticated', userB);
  await expectDenied(
    () => db.query('insert into public.profile_follows(follower_id,followed_id) values ($1,$2)', [userB, userB]),
    'members cannot follow themselves',
  );
  await db.query('insert into public.review_votes (review_id, user_id) values ($1, $2)', [reviewId, userB]);
  const memberVoteStatus = await db.query('select public.has_voted_on_review($1) as voted', [reviewId]);
  assert.equal(memberVoteStatus.rows[0].voted, true, 'members can check their own vote without querying voter identities');
  const helpfulCount = await db.query('select helpful_count from public.reviews where id = $1', [reviewId]);
  assert.equal(helpfulCount.rows[0].helpful_count, 1, 'helpful votes update the public aggregate without exposing voters');
  await db.query("select public.set_review_vote($1, 'dislike')", [reviewId]);
  const dislikedVote = await db.query('select public.get_review_vote($1) as vote', [reviewId]);
  assert.equal(dislikedVote.rows[0].vote, 'dislike', 'members can change a like into a dislike without exposing vote identities');
  const reactionCounts = await db.query('select helpful_count, dislike_count from public.reviews where id = $1', [reviewId]);
  assert.deepEqual(reactionCounts.rows[0], { helpful_count: 0, dislike_count: 1 }, 'like and dislike totals stay separate');
  await db.query('select public.set_review_vote($1, null::text)', [reviewId]);
  await db.query("select public.set_review_vote($1, 'like')", [reviewId]);
  const restoredCounts = await db.query('select helpful_count, dislike_count from public.reviews where id = $1', [reviewId]);
  assert.deepEqual(restoredCounts.rows[0], { helpful_count: 1, dislike_count: 0 }, 'clearing and restoring a reaction recalculates both totals');
  await setActor('authenticated', userA);
  const helpfulNotification = await db.query(
    "select count(*)::int as count from public.notifications where user_id = $1 and kind = 'helpful_vote' and related_id = $2",
    [userA, reviewId],
  );
  assert.equal(helpfulNotification.rows[0].count, 1, 'helpful votes can notify the review author');

  await setActor('authenticated', userB);
  const rootComment = await db.query(
    "insert into public.comments(review_id,author_id,body) values ($1,$2,'A useful question about the windmill schedule and the evening courtyard.') returning id",
    [reviewId, userB],
  );
  const pendingCommentSearch = await db.query(
    "select id from public.search_places('windmill', '{}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.equal(pendingCommentSearch.rowCount, 0, 'pending comments are excluded from public place search');
  await setActor('authenticated', moderator);
  await db.query(
    "select public.decide_comment($1, 'publish', 'Comment is relevant and follows community rules.')",
    [rootComment.rows[0].id],
  );
  await setActor('anon');
  const publishedCommentSearch = await db.query(
    "select id from public.search_places('windmill', '{}'::jsonb, 'relevance', null, null, 20, 0)",
  );
  assert.deepEqual(publishedCommentSearch.rows.map((row) => row.id), [placeId], 'published comments can discover their review’s place');
  const commentSearchMatch = await db.query(
    'select place_id, match_type, excerpt from public.search_place_review_matches($1::uuid[], $2)',
    [[placeId], 'windmill'],
  );
  assert.equal(commentSearchMatch.rows[0].match_type, 'comment', 'comment matches are identified separately from review matches');
  await setActor('authenticated', userA);
  const replyComment = await db.query(
    "insert into public.comments(review_id,parent_id,author_id,body) values ($1,$2,$3,'Here is some additional context from my visit.') returning id",
    [reviewId, rootComment.rows[0].id, userA],
  );
  assert.equal(replyComment.rowCount, 1, 'the review creator can answer a published discussion');
  await setActor('authenticated', moderator);
  await db.query(
    "select public.decide_comment($1, 'publish', 'Reply is relevant and follows community rules.')",
    [replyComment.rows[0].id],
  );
  await setActor('authenticated', userB);
  const replyNotification = await db.query(
    "select count(*)::int as count from public.notifications where user_id = $1 and kind = 'comment_reply' and related_id = $2",
    [userB, replyComment.rows[0].id],
  );
  assert.equal(replyNotification.rows[0].count, 1, 'publishing a reply notifies the root comment author');
  const nestedReply = await db.query(
    "insert into public.comments(review_id,parent_id,author_id,body) values ($1,$2,$3,'A follow-up in the same discussion thread.') returning id",
    [reviewId, replyComment.rows[0].id, userB],
  );
  await setActor('authenticated', moderator);
  await db.query(
    "select public.decide_comment($1, 'publish', 'Nested reply is relevant and follows community rules.')",
    [nestedReply.rows[0].id],
  );
  const nestedParent = await db.query('select parent_id from public.comments where id = $1', [nestedReply.rows[0].id]);
  assert.equal(nestedParent.rows[0].parent_id, replyComment.rows[0].id, 'published replies can continue the specific discussion thread');
  for (const voterId of extraVoters) {
    await setActor('authenticated', voterId);
    await db.query('insert into public.review_votes(review_id,user_id) values ($1,$2)', [reviewId, voterId]);
  }
  await setActor('authenticated', userA);
  const helpfulAchievement = await db.query(
    "select achievement_id from public.user_achievements where user_id = $1 and achievement_id = 'helpful-contributor'",
    [userA],
  );
  assert.equal(helpfulAchievement.rowCount, 1, 'ten helpful votes can earn an achievement regardless of review rating');

  await setActor('authenticated', userA);
  await expectDenied(
    () => db.query('insert into public.review_votes (review_id, user_id) values ($1, $2)', [reviewId, userA]),
    'review authors cannot vote for their own reviews',
  );
  await expectDenied(
    () => db.query('select user_id from public.review_votes where review_id = $1', [reviewId]),
    'regular users cannot query individual vote identities',
  );

  await setActor('authenticated', userB);
  const bucketPath = `${userA}/${reviewId}/photo.jpg`;
  await expectDenied(
    () => db.query("insert into storage.objects (bucket_id, name, owner_id) values ('review-media', $1, $2)", [bucketPath, userA]),
    'members cannot upload photos to someone else’s review',
  );

  await setActor('authenticated', userA);
  const clinicSubmission = await db.query(
    'select public.submit_review($1, $2, $3, $4, null, $5::jsonb, $6) as id',
    [secondPlaceId, 'Clinic visit', 'A sufficiently detailed account of this clinic visit for people seeking care.', 5, '{"waiting-time":4,"communication":5}', 'past-week'],
  );
  const clinicReviewId = clinicSubmission.rows[0].id;
  const clinicPhotoPath = `${userA}/${clinicReviewId}/clinic.jpg`;
  await db.query(
    "insert into storage.objects (bucket_id, name, owner_id) values ('review-media', $1, $2)",
    [clinicPhotoPath, userA],
  );
  await db.query(
    "insert into public.review_media (review_id, uploaded_by, object_path, mime_type, byte_size) values ($1, $2, $3, 'image/jpeg', 2400)",
    [clinicReviewId, userA, clinicPhotoPath],
  );
  await setActor('authenticated', userB);
  await expectDenied(
    () => db.query('select public.delete_own_review($1)', [clinicReviewId]),
    'another member cannot delete a pending review',
  );
  await setActor('authenticated', userA);
  const deletedPaths = await db.query('select public.delete_own_review($1) as paths', [clinicReviewId]);
  assert.deepEqual(deletedPaths.rows[0].paths, [clinicPhotoPath], 'review deletion returns owned photo paths for storage cleanup');
  const removedReview = await db.query('select id from public.reviews where id = $1', [clinicReviewId]);
  assert.equal(removedReview.rowCount, 0, 'authors can delete their own pending review');
  const mediaCleanup = await db.query(
    'delete from storage.objects where bucket_id = $1 and name = any($2::text[]) returning name',
    ['review-media', deletedPaths.rows[0].paths],
  );
  assert.deepEqual(mediaCleanup.rows, [{ name: clinicPhotoPath }], 'review authors can remove only their own review-photo objects');
  const deletedMediaRecords = await db.query('select id from public.review_media where review_id = $1', [clinicReviewId]);
  assert.equal(deletedMediaRecords.rowCount, 0, 'deleting a review cascades its photo metadata');

  await setActor('authenticated', administrator);
  const category = await db.query(
    `select public.create_place_category(
      'Public services', 'test-public-services', null,
      'Adding a tested public-service category for directory management.'
    ) as id`,
  );
  const subcategory = await db.query(
    `select public.create_place_category(
      'Civic centres', 'test-civic-centres', $1,
      'Adding a verified child category beneath public services.'
    ) as id`,
    [category.rows[0].id],
  );
  await setActor('authenticated', userA);
  await expectDenied(
    () => db.query("update public.place_categories set name = 'Changed by member' where id = $1", [category.rows[0].id]),
    'only administrators manage place categories',
  );
  await setActor('authenticated', administrator);
  const managedCategory = await db.query('select name, parent_id from public.place_categories where id = $1', [subcategory.rows[0].id]);
  assert.deepEqual(managedCategory.rows[0], { name: 'Civic centres', parent_id: category.rows[0].id }, 'administrators can expand the hierarchical place taxonomy');
  await db.query(
    "select public.set_place_status($1, 'suspended', 'Temporarily suspending a test listing for directory-management validation.')",
    [secondPlaceId],
  );
  const managedPlace = await db.query('select status from public.places where id = $1', [secondPlaceId]);
  assert.equal(managedPlace.rows[0].status, 'suspended', 'administrators can manage listing status through an audited function');
  await db.query(
    "select public.set_user_role_with_reason($1, $2, true, 'Verified staff assignment approved by platform administration.')",
    [userB, 'moderator'],
  );
  const grantedRole = await db.query("select role from public.user_roles where user_id = $1 and role = 'moderator'", [userB]);
  assert.equal(grantedRole.rowCount, 1, 'administrators can assign platform roles through the audited role function');
  await db.query(
    "select public.set_user_role_with_reason($1, $2, true, 'Assigning restricted place-management duties to a verified staff account.')",
    [userA, 'staff'],
  );
  const grantedPlaceStaff = await db.query("select role from public.user_roles where user_id = $1 and role = 'staff'", [userA]);
  assert.equal(grantedPlaceStaff.rowCount, 1, 'administrators can assign the separate place-management staff role');
  // Place-management staff may react to published reviews, but cannot mutate review records.
  await db.query(
    "select public.set_user_role_with_reason($1, $2, true, 'Assigning place-management staff to validate permitted review reactions.')",
    [extraVoters[0], 'staff'],
  );
  await db.exec('grant update, delete on public.reviews to authenticated;');
  await setActor('authenticated', extraVoters[0]);
  await expectDenied(
    () => db.query('select * from private.review_vote_count_update_capabilities'),
    'authenticated staff cannot inspect the private review-count authorization table',
  );
  await expectDenied(
    () => db.query('select private.review_vote_count_update_authorized($1)', [reviewId]),
    'authenticated staff cannot invoke the private review-count authorization helper',
  );
  const triggerFunctionPrivilege = await db.query(
    "select has_function_privilege('authenticated', 'public.update_review_helpful_count()', 'EXECUTE') as allowed",
  );
  assert.equal(triggerFunctionPrivilege.rows[0].allowed, false, 'authenticated users cannot invoke the internal review-count trigger function');
  await db.query("select public.set_review_vote($1, 'like')", [reviewId]);
  const staffLike = await db.query('select public.get_review_vote($1) as vote', [reviewId]);
  assert.equal(staffLike.rows[0].vote, 'like', 'place-management staff can like an existing published review');
  await db.query("select public.set_review_vote($1, 'dislike')", [reviewId]);
  const staffDislike = await db.query('select public.get_review_vote($1) as vote', [reviewId]);
  assert.equal(staffDislike.rows[0].vote, 'dislike', 'place-management staff can change their reaction to dislike');
  const staffReactionCounts = await db.query('select helpful_count, dislike_count from public.reviews where id = $1', [reviewId]);
  assert.deepEqual(staffReactionCounts.rows[0], { helpful_count: 9, dislike_count: 1 }, 'staff reactions update only the public aggregate counts');
  await expectDenied(
    () => db.query("update public.reviews set title = 'Staff attempted review edit' where id = $1", [reviewId]),
    'place-management staff cannot directly edit review content',
  );
  await expectDenied(
    () => db.query('delete from public.reviews where id = $1', [reviewId]),
    'place-management staff cannot directly delete reviews',
  );

  await setActor('authenticated', userB);
  await db.query("select set_config('lens.system_review_update', 'on', false)");
  await expectDenied(
    () => db.query('update public.reviews set helpful_count = 999, dislike_count = 999 where id = $1', [reviewId]),
    'a forged custom GUC cannot authorize review aggregate changes',
  );
  await db.query("select set_config('lens.system_review_update', 'off', false)");
  const protectedReactionCounts = await db.query('select helpful_count, dislike_count from public.reviews where id = $1', [reviewId]);
  assert.deepEqual(protectedReactionCounts.rows[0], { helpful_count: 9, dislike_count: 1 }, 'forged aggregate updates leave the reaction totals unchanged');
  await db.exec('revoke update, delete on public.reviews from authenticated;');
  await setActor('authenticated', administrator);
  await db.query(
    "select public.set_user_role_with_reason($1, $2, false, 'Removing the temporary staff reaction permission after regression validation.')",
    [extraVoters[0], 'staff'],
  );
  await setActor('authenticated', userA);
  await expectDenied(
    () => db.query(
      'select public.submit_review($1, $2, $3, 4::smallint, null::date, $4::jsonb)',
      [secondPlaceId, 'Staff review attempt', 'A sufficiently detailed review attempt by a place-management staff member.', '{}'],
    ),
    'place-management staff cannot submit reviews',
  );

  await expectDenied(
    () => db.query(
      'select public.edit_review($1, $2, $3, 4::smallint, null::date, $4::jsonb)',
      [reviewId, 'Staff edit attempt', 'An attempted review edit by a place-management staff member.', '{}'],
    ),
    'place-management staff cannot edit their own reviews',
  );

  await expectDenied(
    () => db.query('select public.delete_own_review($1)', [reviewId]),
    'place-management staff cannot delete their own reviews',
  );

  await setActor('authenticated', administrator);
  await db.query(
    "select public.set_user_role_with_reason($1, $2, false, 'Removing the temporary place-management staff assignment after permission validation.')",
    [userA, 'staff'],
  );
  await db.query(
    "select public.set_user_role_with_reason($1, $2, false, 'Removing the temporary staff reaction permission after regression validation.')",
    [extraVoters[0], 'staff'],
  );
  await expectDenied(
    () => db.query(
      "select public.set_user_role_with_reason($1, $2, true, 'Attempt to assign an unsupported business role.')",
      [userB, 'business_owner'],
    ),
    'the platform role model does not permit business-owner privileges',
  );
  await setActor('authenticated', userB);
  await expectDenied(
    () => db.query(
      "select public.update_community_guidelines('Members must act respectfully and share truthful first-hand experiences. This is a sufficiently long policy document for the permission test.', 'Unauthorized policy edit attempt.')",
    ),
    'moderators cannot change the published community guidelines',
  );
  await setActor('authenticated', administrator);
  const guidelineUpdate = await db.query(
    `select public.update_community_guidelines(
      'Share truthful first-hand experiences, protect personal information, and follow the published rules. A low rating, critical opinion, disagreement, embarrassment or reputational impact is never by itself sufficient grounds to remove a review. Reports require evidence of a genuine policy violation, and affected members may appeal.',
      'Clarifying the protection for negative criticism and evidence-based moderation.'
    ) as version`,
  );
  assert.equal(guidelineUpdate.rows[0].version, 2, 'administrators can publish reasoned, versioned guideline updates');
  const guidelineHistory = await db.query('select version, reason from public.community_guideline_history order by version');
  assert.deepEqual(guidelineHistory.rows.map((item) => item.version), [1, 2], 'previous public guideline versions remain retained');
  await setActor('authenticated', userB);
  await expectDenied(
    () => db.query('select public.get_admin_dashboard_metrics()'),
    'moderators cannot access administrator-only metrics',
  );
  await setActor('authenticated', administrator);
  await db.query(
    "select public.set_platform_setting('review_submissions_enabled', 'false'::jsonb, 'Pause submissions during a tested operations change.')",
  );
  await setActor('authenticated', userA);
  await expectDenied(
    () => db.query(
      'select public.submit_review($1, $2, $3, $4, null, $5::jsonb)',
      [secondPlaceId, 'Test review', 'A sufficiently detailed test review for an active listing.', 4, '{}'],
    ),
    'the review-submission setting is enforced at the database boundary',
  );
  await setActor('authenticated', administrator);
  await db.query(
    "select public.set_platform_setting('review_submissions_enabled', 'true'::jsonb, 'Resume submissions after the tested operations change.')",
  );
  await db.query(
    "select public.set_platform_setting('reports_enabled', 'false'::jsonb, 'Pause reporting during a tested operations change.')",
  );
  await setActor('authenticated', userA);
  await expectDenied(
    () => db.query(
      `insert into public.reports(reporter_id, place_id, reason, details)
       values ($1, $2, 'other', 'A test report that should be blocked by platform configuration.')`,
      [userA, secondPlaceId],
    ),
    'the reporting setting is enforced at the database boundary',
  );
  await setActor('authenticated', administrator);
  await db.query(
    "select public.set_platform_setting('reports_enabled', 'true'::jsonb, 'Resume reporting after the tested operations change.')",
  );
  const restrictionAction = await db.query(
    "select public.issue_account_action($1, 'restrict_user', 'Repeated policy violations require a temporary submission restriction.', 1) as id",
    [userA],
  );
  await setActor('authenticated', userA);
  await expectDenied(
    () => db.query(
      'select public.submit_review($1, $2, $3, $4, null, $5::jsonb)',
      [secondPlaceId, 'Restricted test review', 'A sufficiently detailed test review for an active listing.', 4, '{}'],
    ),
    'an active account restriction blocks new review submissions',
  );
  const restrictionAppeal = await db.query(
    "select public.submit_moderation_appeal($1, 'The cited activity was a duplicate caused by a technical retry, not a deliberate policy violation.', null) as id",
    [restrictionAction.rows[0].id],
  );
  await setActor('authenticated', userB);
  await db.query(
    "select public.decide_moderation_appeal($1, 'accepted', 'The independent review confirms a duplicate technical retry; revoking the temporary restriction.')",
    [restrictionAppeal.rows[0].id],
  );
  await setActor('authenticated', administrator);
  const liftedRestriction = await db.query(
    'select revoked_at from public.user_restrictions where action_id = $1',
    [restrictionAction.rows[0].id],
  );
  assert.ok(liftedRestriction.rows[0].revoked_at, 'an accepted account appeal revokes the associated restriction');

  console.log('Database migration and permission checks passed.');
} finally {
  await db.close();
}

import type { Database } from 'bun:sqlite';

const NOW = `(strftime('%Y-%m-%dT%H:%M:%f000Z', 'now'))`;

const migrations: string[][] = [
  [
    `
    create table users (
      id text primary key,
      email text not null unique,
      password_hash text not null,
      role text not null default 'user',
      created_at text not null default ${NOW},
      last_active_at text not null default ${NOW}
    ) strict
    `,
    `
    create table sessions (
      id text primary key,
      user_id text not null references users(id) on delete cascade,
      expires_at text not null,
      created_at text not null default ${NOW}
    ) strict
    `,
    `
    create table user_profiles (
      user_id text primary key references users(id) on delete cascade,
      onboarding_topics text not null default '[]' check (json_valid(onboarding_topics)),
      explicit_interests text not null default '[]' check (json_valid(explicit_interests)),
      topic_weights text not null default '{}' check (json_valid(topic_weights)),
      keyword_weights text not null default '{}' check (json_valid(keyword_weights)),
      model_version text not null default 'content-v1',
      updated_at text not null default ${NOW}
    ) strict
    `,
    `
    create table content_items (
      id text primary key,
      wikipedia_page_id integer unique,
      title text not null,
      canonical_url text not null,
      summary text not null,
      thumbnail text not null default '',
      language text not null default 'en',
      source_type text not null default 'wikipedia',
      quality_flags text not null default '[]' check (json_valid(quality_flags)),
      quality_score real not null default 0,
      is_published integer not null default 1 check (is_published in (0, 1)),
      fetched_at text not null default ${NOW},
      last_refreshed_at text not null default ${NOW}
    ) strict
    `,
    `
    create table content_features (
      content_item_id text primary key references content_items(id) on delete cascade,
      topics text not null default '[]' check (json_valid(topics)),
      keywords text not null default '[]' check (json_valid(keywords)),
      collections text not null default '[]' check (json_valid(collections)),
      recency_score real not null default 0,
      quality_score real not null default 0,
      updated_at text not null default ${NOW}
    ) strict
    `,
    `
    create table seed_collections (
      id text primary key,
      name text not null unique,
      description text not null default '',
      active integer not null default 0 check (active in (0, 1)),
      created_by text not null references users(id),
      created_at text not null default ${NOW}
    ) strict
    `,
    `
    create table seed_collection_items (
      id text primary key,
      collection_id text not null references seed_collections(id) on delete cascade,
      content_item_id text references content_items(id) on delete cascade,
      seed_type text not null,
      seed_value text not null,
      seed_label text not null default '',
      boost_weight real not null default 1,
      status text not null default 'ready',
      ingestion_error text not null default '',
      created_by text not null references users(id),
      created_at text not null default ${NOW},
      updated_at text not null default ${NOW}
    ) strict
    `,
    `
    create table user_events (
      id text primary key,
      user_id text not null references users(id) on delete cascade,
      content_item_id text not null references content_items(id) on delete cascade,
      event_type text not null,
      dwell_seconds integer not null default 0,
      metadata text not null default '{}' check (json_valid(metadata)),
      created_at text not null default ${NOW}
    ) strict
    `,
    `
    create table recommendation_impressions (
      id text primary key,
      user_id text not null references users(id) on delete cascade,
      content_item_id text not null references content_items(id) on delete cascade,
      request_id text not null,
      rank_position integer not null,
      final_score real not null,
      explanation text not null default '{}' check (json_valid(explanation)),
      score_breakdown text not null default '{}' check (json_valid(score_breakdown)),
      model_version text not null default 'content-v1',
      clicked integer not null default 0 check (clicked in (0, 1)),
      liked integer not null default 0 check (liked in (0, 1)),
      created_at text not null default ${NOW}
    ) strict
    `,
    `create index idx_sessions_user_id on sessions(user_id)`,
    `create index idx_sessions_expires_at on sessions(expires_at)`,
    `create index idx_user_events_user_created_at on user_events(user_id, created_at desc)`,
    `create index idx_user_events_content_item on user_events(content_item_id)`,
    `create index idx_impressions_user_created_at on recommendation_impressions(user_id, created_at desc)`,
    `create index idx_impressions_content_item on recommendation_impressions(content_item_id)`,
    `create index idx_seed_collection_items_collection on seed_collection_items(collection_id, created_at desc)`,
    `create index idx_seed_collection_items_content_item on seed_collection_items(content_item_id)`,
  ],
  // v2: decks that fetch, background jobs, stable feed sessions, reader state,
  // image attribution, quality grades, pageviews, invites and account protection.
  [
    `alter table content_items add column image_file text not null default ''`,
    `alter table content_items add column image_width integer`,
    `alter table content_items add column image_height integer`,
    `alter table content_items add column image_license text not null default ''`,
    `alter table content_items add column image_license_url text not null default ''`,
    `alter table content_items add column image_artist text not null default ''`,
    `alter table content_items add column image_credit text not null default ''`,
    `alter table content_items add column image_source_url text not null default ''`,
    // Null means "not yet verified by the v2 ingester"; startup repairs those rows.
    `alter table content_items add column details_checked_at text`,
    `alter table content_items add column monthly_views integer`,
    `alter table content_items add column views_checked_at text`,
    // Wikipedia's own rating (FA, GA, B … Stub) and article length in bytes.
    `alter table content_items add column grade text not null default ''`,
    `alter table content_items add column body_bytes integer`,
    // Why a stored article may not enter feeds, e.g. 'stub'. Empty means it may.
    `alter table content_items add column skip_reason text not null default ''`,
    // What a member calls themselves. Only they and admins see it.
    `alter table users add column name text`,
    `alter table user_profiles add column wild_rate real not null default 0.2 check (wild_rate between 0 and 1)`,
    // Saves, reads and dismissals before this moment no longer teach the feed.
    `alter table user_profiles add column learning_since text not null default ''`,

    `
    create table topics (
      id text primary key,
      key text not null unique,
      label text not null,
      kind text not null check (kind in ('category', 'search', 'articletopic')),
      value text not null,
      group_name text not null default '',
      starter integer not null default 0 check (starter in (0, 1)),
      cursor text,
      exhausted_at text,
      target_count integer not null default 0,
      article_total integer,
      skipped text not null default '{}' check (json_valid(skipped)),
      created_at text not null default ${NOW}
    ) strict
    `,
    `
    create table user_topics (
      user_id text not null references users(id) on delete cascade,
      topic_id text not null references topics(id) on delete cascade,
      label text,
      weight real not null default 1 check (weight between 0.25 and 3),
      created_at text not null default ${NOW},
      primary key (user_id, topic_id)
    ) strict
    `,
    `
    create table topic_articles (
      topic_id text not null references topics(id) on delete cascade,
      content_item_id text not null references content_items(id) on delete cascade,
      added_at text not null default ${NOW},
      primary key (topic_id, content_item_id)
    ) strict
    `,
    `create index idx_topic_articles_content_item on topic_articles(content_item_id)`,
    `
    create table user_article_states (
      user_id text not null references users(id) on delete cascade,
      content_item_id text not null references content_items(id) on delete cascade,
      first_viewed_at text,
      last_viewed_at text,
      opened_at text,
      liked_at text,
      saved_at text,
      dismissed_at text,
      dismiss_reason text not null default '',
      visible_ms integer not null default 0,
      -- Active time in the in-app reader; read_at is set once it reaches 30 seconds.
      read_ms integer not null default 0,
      read_at text,
      last_read_at text,
      resurfaced_at text,
      primary key (user_id, content_item_id)
    ) strict
    `,
    `create index idx_article_states_saved on user_article_states(user_id, saved_at desc) where saved_at is not null`,
    `create index idx_article_states_viewed on user_article_states(user_id, last_viewed_at desc) where last_viewed_at is not null`,
    `
    create table feed_sessions (
      id text primary key,
      user_id text not null references users(id) on delete cascade,
      created_at text not null default ${NOW},
      last_used_at text not null default ${NOW}
    ) strict
    `,
    `create index idx_feed_sessions_user on feed_sessions(user_id, last_used_at desc)`,
    `
    create table feed_session_items (
      session_id text not null references feed_sessions(id) on delete cascade,
      position integer not null,
      content_item_id text not null references content_items(id) on delete cascade,
      score real not null,
      deck_id text,
      why text not null check (json_valid(why)),
      created_at text not null default ${NOW},
      primary key (session_id, position),
      unique (session_id, content_item_id)
    ) strict
    `,
    `create index idx_feed_session_items_content on feed_session_items(content_item_id)`,
    `
    create table feed_session_moments (
      session_id text not null references feed_sessions(id) on delete cascade,
      position integer not null,
      kind text not null check (kind in ('recap', 'resurface')),
      content_item_id text references content_items(id) on delete cascade,
      payload text not null check (json_valid(payload)),
      primary key (session_id, position)
    ) strict
    `,
    `
    create table feed_queue (
      user_id text not null references users(id) on delete cascade,
      content_item_id text not null references content_items(id) on delete cascade,
      created_at text not null default ${NOW},
      primary key (user_id, content_item_id)
    ) strict
    `,
    // One row per opening of the reader, so repeated reports never add up twice.
    `
    create table reading_sessions (
      user_id text not null references users(id) on delete cascade,
      content_item_id text not null references content_items(id) on delete cascade,
      id text not null,
      active_ms integer not null,
      started_at text not null default ${NOW},
      primary key (user_id, content_item_id, id)
    ) strict
    `,
    // A muted deck or category. article_id is the dismissal that caused it.
    `
    create table mutes (
      id text primary key,
      user_id text not null references users(id) on delete cascade,
      topic_id text references topics(id) on delete cascade,
      category text,
      article_id text references content_items(id) on delete set null,
      created_at text not null default ${NOW},
      until text not null,
      check ((topic_id is null) <> (category is null)),
      unique (user_id, topic_id),
      unique (user_id, category)
    ) strict
    `,
    `
    create table jobs (
      id text primary key,
      type text not null,
      dedupe_key text not null,
      payload text not null default '{}' check (json_valid(payload)),
      result text not null default '{}' check (json_valid(result)),
      priority integer not null default 0,
      status text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
      attempts integer not null default 0,
      run_at text not null default ${NOW},
      last_error text not null default '',
      created_at text not null default ${NOW},
      updated_at text not null default ${NOW}
    ) strict
    `,
    `create unique index idx_jobs_active_dedupe on jobs(dedupe_key) where status in ('queued', 'running')`,
    `create index idx_jobs_ready on jobs(status, priority desc, run_at)`,
    `create index idx_jobs_dedupe on jobs(dedupe_key, updated_at desc)`,
    `
    create table collection_sources (
      collection_id text not null references seed_collections(id) on delete cascade,
      category text not null,
      cursor text,
      exhausted_at text,
      created_by text not null references users(id),
      created_at text not null default ${NOW},
      primary key (collection_id, category)
    ) strict
    `,
    `
    create table invites (
      id text primary key,
      code_hash text not null unique,
      note text not null default '',
      created_by text not null references users(id) on delete cascade,
      created_at text not null default ${NOW},
      expires_at text not null,
      used_at text,
      used_by text references users(id) on delete set null,
      revoked_at text
    ) strict
    `,
    `
    create table trusted_devices (
      token_hash text primary key,
      user_id text not null references users(id) on delete cascade,
      created_at text not null default ${NOW}
    ) strict
    `,
    `create index idx_trusted_devices_user on trusted_devices(user_id, created_at desc)`,
    `
    create table password_resets (
      token_hash text primary key,
      user_id text not null references users(id) on delete cascade,
      created_at text not null default ${NOW},
      expires_at text not null
    ) strict
    `,
    `
    create table rate_limits (
      key text primary key,
      window_ends_at integer not null,
      count integer not null
    ) strict
    `,

    // One link per article and collection: keep the oldest, then enforce it.
    `
    delete from seed_collection_items where rowid in (
      select rowid from (
        select rowid, row_number() over (
          partition by collection_id, content_item_id order by created_at, id
        ) as copy
        from seed_collection_items
        where content_item_id is not null
      ) where copy > 1
    )
    `,
    `
    create unique index idx_seed_collection_items_unique
      on seed_collection_items(collection_id, content_item_id) where content_item_id is not null
    `,
    `
    insert or ignore into collection_sources (collection_id, category, created_by)
    select collection_id,
      trim(case when lower(seed_value) like 'category:%' then substr(seed_value, 10) else seed_value end),
      created_by
    from seed_collection_items where seed_type = 'category'
    `,

    `insert or ignore into user_profiles (user_id) select id from users`,
    // Typed onboarding topics become search topics, so they fetch articles too.
    `
    insert or ignore into topics (id, key, label, kind, value)
    select lower(hex(randomblob(16))), 'search:' || topic, topic, 'search', topic
    from (
      select distinct lower(trim(entry.value)) as topic
      from user_profiles, json_each(user_profiles.onboarding_topics) entry
      where entry.type = 'text'
    ) where length(topic) between 2 and 100
    `,
    `
    insert or ignore into user_topics (user_id, topic_id)
    select user_profiles.user_id, topics.id
    from user_profiles, json_each(user_profiles.onboarding_topics) entry
    join topics on topics.key = 'search:' || lower(trim(entry.value))
    where entry.type = 'text'
    `,
    // Serving used to count as seen. Only a click or like proves the reader saw it.
    `
    insert into user_article_states (
      user_id, content_item_id, first_viewed_at, last_viewed_at, opened_at, liked_at
    )
    select user_id, content_item_id, min(created_at), max(created_at),
      case when max(clicked) = 1 then min(created_at) end,
      case when max(liked) = 1 then min(created_at) end
    from recommendation_impressions
    group by user_id, content_item_id
    having max(clicked) = 1 or max(liked) = 1
    `,
  ],
];

export const SCHEMA_VERSION = migrations.length;

function schemaVersion(database: Database) {
  return (database.query('pragma user_version').get() as { user_version: number }).user_version;
}

/** Existing (non-empty) databases that applySchema would change. */
export function needsMigration(database: Database) {
  const current = schemaVersion(database);
  return current > 0 && current < SCHEMA_VERSION;
}

export function applySchema(database: Database, targetVersion = SCHEMA_VERSION) {
  database.transaction(() => {
    const current = schemaVersion(database);
    if (current > SCHEMA_VERSION) {
      throw new Error(`Database schema version ${current} is newer than supported version ${SCHEMA_VERSION}`);
    }
    if (current >= targetVersion) {
      return;
    }

    for (let version = current; version < targetVersion; version += 1) {
      for (const statement of migrations[version]) {
        database.run(statement);
      }
    }
    database.run(`pragma user_version = ${targetVersion}`);
  }).immediate();
}

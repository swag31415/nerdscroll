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
];

export const SCHEMA_VERSION = migrations.length;

export function applySchema(database: Database) {
  database.transaction(() => {
    const { user_version: current } = database.query('pragma user_version').get() as { user_version: number };
    if (current > SCHEMA_VERSION) {
      throw new Error(`Database schema version ${current} is newer than supported version ${SCHEMA_VERSION}`);
    }

    for (let version = current; version < SCHEMA_VERSION; version += 1) {
      for (const statement of migrations[version]) {
        database.run(statement);
      }
    }
    database.run(`pragma user_version = ${SCHEMA_VERSION}`);
  })();
}

import { db } from '../../src/utils/db';

/** Leaves the queued job as a killed process would. */
export function claimForTest() {
  db.run(`update jobs set status = 'running', attempts = attempts + 1`);
}

export function crashForTest(attempts: number) {
  db.query(`insert into jobs (id, type, dedupe_key, status, attempts) values ('j', 'ingest_topic', 'k', 'running', ?)`).run(attempts);
}

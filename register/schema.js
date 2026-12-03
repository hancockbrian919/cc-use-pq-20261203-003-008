const version = 2

const schemaV1 = `
  CREATE TABLE identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    audience TEXT NOT NULL,
    policy_revision INTEGER NOT NULL,
    policy_digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE copies (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    label TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    state TEXT NOT NULL CHECK (json_valid(state))
  ) STRICT;
  CREATE TABLE events (
    sequence INTEGER PRIMARY KEY,
    copy_id TEXT NOT NULL REFERENCES copies(id),
    revision INTEGER NOT NULL CHECK (revision > 0),
    sender TEXT NOT NULL,
    message_id TEXT NOT NULL,
    previous_hash TEXT NOT NULL,
    event_hash TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL CHECK (json_valid(payload)),
    UNIQUE (copy_id, revision),
    UNIQUE (sender, message_id)
  ) STRICT;
  CREATE TABLE event_access (
    member TEXT NOT NULL,
    sequence INTEGER NOT NULL REFERENCES events(sequence),
    PRIMARY KEY (member, sequence)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX event_access_by_sequence ON event_access(sequence, member);
  CREATE TABLE transfers (
    id TEXT PRIMARY KEY,
    copy_id TEXT NOT NULL REFERENCES copies(id),
    opened_at INTEGER NOT NULL UNIQUE REFERENCES events(sequence),
    closed_at INTEGER UNIQUE REFERENCES events(sequence)
  ) STRICT;
  CREATE TABLE inspections (
    owner TEXT NOT NULL,
    inspection_id TEXT NOT NULL,
    sequence INTEGER NOT NULL UNIQUE REFERENCES events(sequence),
    PRIMARY KEY (owner, inspection_id)
  ) WITHOUT ROWID, STRICT;
  CREATE UNIQUE INDEX one_open_transfer ON transfers(copy_id) WHERE closed_at IS NULL;
`

const crossSchema = `
  CREATE TABLE cross_identity (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    self_federation TEXT NOT NULL,
    agreement_revision_digest TEXT NOT NULL
  ) STRICT;
  CREATE TABLE cross_transfers (
    cross_id TEXT PRIMARY KEY,
    transfer_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    copy_id TEXT,
    state TEXT NOT NULL CHECK (json_valid(state)),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    UNIQUE (transfer_id, route_id)
  ) STRICT;
  CREATE TABLE cross_events (
    sequence INTEGER PRIMARY KEY,
    cross_id TEXT NOT NULL REFERENCES cross_transfers(cross_id),
    revision INTEGER NOT NULL CHECK (revision >= 0),
    sender TEXT NOT NULL,
    message_id TEXT,
    notice_id TEXT,
    kind TEXT NOT NULL,
    previous_hash TEXT NOT NULL,
    event_hash TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL CHECK (json_valid(payload))
  ) STRICT;
  CREATE TABLE cross_access (
    member TEXT NOT NULL,
    sequence INTEGER NOT NULL REFERENCES cross_events(sequence),
    PRIMARY KEY (member, sequence)
  ) WITHOUT ROWID, STRICT;
  CREATE INDEX cross_access_by_sequence ON cross_access(sequence, member);
  CREATE TABLE cross_outbox (
    notice_id TEXT PRIMARY KEY,
    cross_id TEXT,
    next_hop INTEGER NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('queued', 'delivered', 'dead')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    notice TEXT NOT NULL CHECK (json_valid(notice)),
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE cross_relay_log (
    notice_id TEXT NOT NULL,
    route_id TEXT NOT NULL,
    route_revision INTEGER NOT NULL,
    kind TEXT NOT NULL,
    position INTEGER NOT NULL,
    forwarded_at INTEGER NOT NULL,
    sealed_digest TEXT NOT NULL,
    PRIMARY KEY (notice_id, position)
  ) WITHOUT ROWID, STRICT;
`

export function transaction(db, write, work) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], '事务处理及回滚均失败')
    }
    throw error
  }
}

export function configure(db) {
  db.exec('PRAGMA busy_timeout = 4000')
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  db.exec('PRAGMA foreign_keys = ON')
  transaction(db, true, () => {
    const actual = db.prepare('PRAGMA user_version').get().user_version
    if (actual === version) {
      return
    }
    if (actual !== 0 && actual !== 1) {
      throw new Error('数据库版本与当前接力站不兼容')
    }
    if (actual === 0) {
      db.exec(schemaV1)
    }
    db.exec(crossSchema)
    db.exec('PRAGMA user_version = 2')
  })
}

export function statements(db) {
  return {
    identity: db.prepare('SELECT audience, policy_revision, policy_digest FROM identity WHERE singleton = 1'),
    insertIdentity: db.prepare('INSERT INTO identity VALUES (1, ?, ?, ?)'),
    updatePolicy: db.prepare('UPDATE identity SET policy_revision = ?, policy_digest = ? WHERE singleton = 1'),
    copy: db.prepare('SELECT id, owner, label, revision, state FROM copies WHERE id = ?'),
    insertCopy: db.prepare('INSERT INTO copies VALUES (?, ?, ?, 0, ?)'),
    changeCopy: db.prepare('UPDATE copies SET revision = ?, state = ? WHERE id = ? AND revision = ?'),
    head: db.prepare('SELECT sequence, event_hash FROM events ORDER BY sequence DESC LIMIT 1'),
    message: db.prepare('SELECT sequence, payload, event_hash FROM events WHERE sender = ? AND message_id = ?'),
    insertEvent: db.prepare(`
      INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    addAccess: db.prepare('INSERT INTO event_access VALUES (?, ?)'),
    transfer: db.prepare('SELECT copy_id, opened_at, closed_at FROM transfers WHERE id = ?'),
    startTransfer: db.prepare('INSERT INTO transfers VALUES (?, ?, ?, NULL)'),
    inspection: db.prepare('SELECT sequence FROM inspections WHERE owner = ? AND inspection_id = ?'),
    addInspection: db.prepare('INSERT INTO inspections VALUES (?, ?, ?)'),
    closeTransfer: db.prepare('UPDATE transfers SET closed_at = ? WHERE id = ? AND copy_id = ? AND closed_at IS NULL'),
    activity: db.prepare(`
      SELECT e.sequence, e.payload
      FROM event_access a JOIN events e ON a.sequence = e.sequence
      WHERE a.member = ? AND a.sequence > ?
      ORDER BY a.sequence LIMIT ?
    `),
    copyActivity: db.prepare(`
      SELECT e.sequence, e.payload
      FROM event_access a JOIN events e ON a.sequence = e.sequence
      WHERE a.member = ? AND a.sequence > ? AND e.copy_id = ?
      ORDER BY a.sequence LIMIT ?
    `),
    hasHistory: db.prepare(`
      SELECT 1 FROM event_access a JOIN events e ON a.sequence = e.sequence
      WHERE a.member = ? AND e.copy_id = ? LIMIT 1
    `),
    crossIdentity: db.prepare('SELECT self_federation, agreement_revision_digest FROM cross_identity WHERE singleton = 1'),
    insertCrossIdentity: db.prepare('INSERT INTO cross_identity VALUES (1, ?, ?)'),
    updateCrossIdentity: db.prepare('UPDATE cross_identity SET agreement_revision_digest = ? WHERE singleton = 1'),
    crossTransfer: db.prepare('SELECT cross_id, state FROM cross_transfers WHERE cross_id = ?'),
    crossTransferByRef: db.prepare('SELECT cross_id, state FROM cross_transfers WHERE transfer_id = ? AND route_id = ?'),
    insertCrossTransfer: db.prepare('INSERT INTO cross_transfers VALUES (?, ?, ?, ?, ?, ?)'),
    changeCrossTransfer: db.prepare('UPDATE cross_transfers SET state = ?, revision = ? WHERE cross_id = ? AND revision = ?'),
    crossHead: db.prepare('SELECT sequence, event_hash FROM cross_events ORDER BY sequence DESC LIMIT 1'),
    crossNotice: db.prepare('SELECT sequence, payload FROM cross_events WHERE notice_id = ?'),
    crossMessage: db.prepare('SELECT sequence, payload, event_hash FROM cross_events WHERE sender = ? AND message_id = ?'),
    insertCrossEvent: db.prepare(`
      INSERT INTO cross_events
        (sequence, cross_id, revision, sender, message_id, notice_id, kind, previous_hash, event_hash, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    addCrossAccess: db.prepare('INSERT INTO cross_access VALUES (?, ?)'),
    crossActivity: db.prepare(`
      SELECT e.sequence, e.payload
      FROM cross_access a JOIN cross_events e ON a.sequence = e.sequence
      WHERE a.member = ? AND a.sequence > ?
      ORDER BY a.sequence LIMIT ?
    `),
    crossTransferActivity: db.prepare(`
      SELECT e.sequence, e.payload
      FROM cross_access a JOIN cross_events e ON a.sequence = e.sequence
      WHERE a.member = ? AND a.sequence > ? AND e.cross_id = ?
      ORDER BY a.sequence LIMIT ?
    `),
    hasCrossHistory: db.prepare(`
      SELECT 1 FROM cross_access a JOIN cross_events e ON a.sequence = e.sequence
      WHERE a.member = ? AND e.cross_id = ? LIMIT 1
    `),
    crossOutboxQueued: db.prepare('SELECT * FROM cross_outbox WHERE state = ? ORDER BY notice_id LIMIT ?'),
    crossOutboxGet: db.prepare('SELECT * FROM cross_outbox WHERE notice_id = ?'),
    insertCrossOutbox: db.prepare('INSERT INTO cross_outbox VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
    markCrossOutbox: db.prepare('UPDATE cross_outbox SET state = ?, attempts = attempts + 1, last_error = ?, updated_at = ? WHERE notice_id = ?'),
    relayLog: db.prepare('SELECT * FROM cross_relay_log WHERE route_id = ? ORDER BY forwarded_at LIMIT ?'),
    insertRelayLog: db.prepare('INSERT INTO cross_relay_log VALUES (?, ?, ?, ?, ?, ?, ?)'),
  }
}

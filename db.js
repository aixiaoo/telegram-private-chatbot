const USER_COLUMNS = new Set([
    "thread_id", "title", "closed", "trusted", "verified_until", "banned",
    "needs_verify_until", "verify_cooldown_until", "verified_at", "verify_method"
]);

function userState(row) {
    if (!row) return null;
    const now = Math.floor(Date.now() / 1000);
    return {
        userId: Number(row.user_id),
        thread_id: row.thread_id,
        title: row.title || "",
        closed: !!row.closed,
        banned: !!row.banned,
        verifiedAt: row.verified_at,
        verifiedUntil: row.verified_until,
        verifyMethod: row.verify_method,
        verified: row.trusted ? "trusted" : (row.verified_until > now ? "1" : null),
        needsVerify: row.needs_verify_until > now,
        cooldown: row.verify_cooldown_until > now
    };
}

export async function getUser(db, userId) {
    return userState(await db.prepare("SELECT * FROM users WHERE user_id = ?").bind(userId).first());
}

export async function getUserByThread(db, threadId) {
    if (!Number.isSafeInteger(threadId)) return null;
    return userState(await db.prepare("SELECT * FROM users WHERE thread_id = ?").bind(threadId).first());
}

export async function saveUser(db, userId, fields) {
    const columns = Object.keys(fields);
    if (!columns.length || columns.some(column => !USER_COLUMNS.has(column))) throw new Error("Invalid user fields");
    await db.prepare(`INSERT INTO users (user_id, ${columns.join(", ")})
        VALUES (?, ${columns.map(() => "?").join(", ")})
        ON CONFLICT(user_id) DO UPDATE SET
        ${columns.map(column => `${column} = excluded.${column}`).join(", ")}, updated_at = unixepoch()`)
        .bind(Number(userId), ...columns.map(column => fields[column])).run();
}

export async function getChallenge(db, by, value) {
    const column = by === "user" ? "user_id" : "verify_id";
    const row = await db.prepare(`SELECT * FROM verification_challenges WHERE ${column} = ? AND expires_at > unixepoch()`)
        .bind(value).first();
    if (!row) return null;
    return {
        verifyId: row.verify_id,
        userId: Number(row.user_id),
        answerIndex: row.answer_index,
        options: JSON.parse(row.options_json),
        pending_ids: JSON.parse(row.pending_ids_json),
        failed_attempts: row.failed_attempts,
        pending_overflow_warned: !!row.pending_overflow_warned
    };
}

export async function saveChallenge(db, verifyId, state, ttl) {
    await db.batch([
        db.prepare("INSERT INTO users (user_id) VALUES (?) ON CONFLICT DO NOTHING").bind(state.userId),
        db.prepare(`INSERT INTO verification_challenges
            (verify_id, user_id, answer_index, options_json, pending_ids_json, failed_attempts, pending_overflow_warned, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch() + ?)
            ON CONFLICT(user_id) DO UPDATE SET
                verify_id = excluded.verify_id, answer_index = excluded.answer_index,
                options_json = excluded.options_json, pending_ids_json = excluded.pending_ids_json,
                failed_attempts = excluded.failed_attempts, pending_overflow_warned = excluded.pending_overflow_warned,
                expires_at = excluded.expires_at, updated_at = unixepoch()`)
            .bind(verifyId, state.userId, state.answerIndex, JSON.stringify(state.options),
                JSON.stringify(state.pending_ids || []), state.failed_attempts || 0,
                state.pending_overflow_warned ? 1 : 0, ttl)
    ]);
}

export async function deleteChallenge(db, by, value) {
    const column = by === "user" ? "user_id" : "verify_id";
    await db.prepare(`DELETE FROM verification_challenges WHERE ${column} = ?`).bind(value).run();
}

export async function findMessage(db, by, chatId, messageId, direction = null) {
    const columns = {
        private: ["user_id", "private_message_id"],
        topic: ["thread_id", "topic_message_id"],
        chat: ["supergroup_id", "topic_message_id"]
    }[by];
    const row = await db.prepare(`SELECT m.*, u.banned, u.closed, u.thread_id AS current_thread_id
        FROM message_mappings m JOIN users u ON u.user_id = m.user_id
        WHERE m.${columns[0]} = ? AND m.${columns[1]} = ? AND m.expires_at > unixepoch()
        ${direction ? "AND m.direction = ?" : ""}`)
        .bind(by === "chat" ? String(chatId) : chatId, messageId, ...(direction ? [direction] : [])).first();
    if (!row) return null;
    return {
        direction: row.direction, userId: row.user_id, privateMessageId: row.private_message_id, supergroupId: row.supergroup_id,
        threadId: row.thread_id, topicMessageId: row.topic_message_id, isText: !!row.is_text,
        privateReactionMessageId: row.private_reaction_message_id ?? row.private_message_id,
        topicReactionMessageId: row.topic_reaction_message_id ?? row.topic_message_id,
        banned: !!row.banned, closed: !!row.closed, currentThreadId: row.current_thread_id
    };
}

export async function saveMessage(db, record) {
    await db.prepare(`INSERT INTO message_mappings
        (direction, user_id, private_message_id, supergroup_id, thread_id, topic_message_id, is_text, expires_at,
         private_reaction_message_id, topic_reaction_message_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, unixepoch() + 604800, ?, ?)
        ON CONFLICT DO NOTHING`)
        .bind(record.direction, record.userId, record.privateMessageId, String(record.supergroupId),
            record.threadId, record.topicMessageId, record.isText ? 1 : 0,
            record.privateReactionMessageId ?? record.privateMessageId,
            record.topicReactionMessageId ?? record.topicMessageId).run();
}

export async function checkRateLimit(db, userId, scope, limit, window) {
    const row = await db.prepare(`INSERT INTO rate_limits (scope, user_id, count, window_expires_at)
        VALUES (?, ?, 1, unixepoch() + ?)
        ON CONFLICT(scope, user_id) DO UPDATE SET
            count = CASE WHEN window_expires_at <= unixepoch() THEN 1 ELSE count + 1 END,
            window_expires_at = CASE WHEN window_expires_at <= unixepoch() THEN unixepoch() + ? ELSE window_expires_at END
        WHERE window_expires_at <= unixepoch() OR count < ?
        RETURNING count`)
        .bind(scope, userId, window, window, limit).first();
    return { allowed: !!row, remaining: row ? limit - row.count : 0 };
}

export async function acquireLock(db, key, ttl) {
    const token = crypto.randomUUID();
    const row = await db.prepare(`INSERT INTO runtime_locks (key, value, expires_at)
        VALUES (?, ?, unixepoch() + ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at
        WHERE runtime_locks.expires_at <= unixepoch() RETURNING key`)
        .bind(key, token, ttl).first();
    return row ? token : null;
}

export async function releaseLock(db, key, token) {
    await db.prepare("DELETE FROM runtime_locks WHERE key = ? AND value = ?").bind(key, token).run();
}

export async function cleanupExpiredD1Rows(db) {
    const tables = ["verification_challenges", "message_mappings", "reaction_states", "pending_forwards", "media_groups", "runtime_locks"];
    await db.batch([
        ...tables.map(table => db.prepare(`DELETE FROM ${table} WHERE expires_at <= unixepoch()`)),
        db.prepare("DELETE FROM rate_limits WHERE window_expires_at <= unixepoch()")
    ]);
}

export async function listTopicUsers(db, after) {
    const result = await db.prepare(`SELECT * FROM users WHERE user_id > ? AND thread_id IS NOT NULL
        ORDER BY user_id LIMIT 20`).bind(after).all();
    return result.results.map(userState);
}

export async function appendMediaGroup(db, key, { direction, targetChat, threadId, item }, ttl) {
    const row = await db.prepare(`INSERT INTO media_groups
        (key, direction, target_chat, thread_id, items_json, last_ts, expires_at)
        VALUES (?, ?, ?, ?, json_array(json(?)), ?, unixepoch() + ?)
        ON CONFLICT(key) DO UPDATE SET
            items_json = CASE WHEN expires_at <= unixepoch() THEN excluded.items_json
                WHEN EXISTS (SELECT 1 FROM json_each(items_json) WHERE json_extract(value, '$.msg_id') = ?)
                THEN items_json ELSE json_insert(items_json, '$[#]', json(?)) END,
            last_ts = MAX(last_ts + 1, excluded.last_ts), expires_at = excluded.expires_at
        RETURNING last_ts`)
        .bind(key, direction, String(targetChat), threadId ?? null, JSON.stringify(item), Date.now(), ttl,
            item.msg_id, JSON.stringify(item)).first();
    return row.last_ts;
}

export async function getMediaGroup(db, key) {
    const row = await db.prepare("SELECT * FROM media_groups WHERE key = ? AND expires_at > unixepoch()")
        .bind(key).first();
    return row ? { direction: row.direction, targetChat: row.target_chat, threadId: row.thread_id,
        items: JSON.parse(row.items_json), last_ts: row.last_ts } : null;
}

export async function deleteMediaGroup(db, key, ts) {
    await db.prepare("DELETE FROM media_groups WHERE key = ? AND last_ts = ?").bind(key, ts).run();
}

export async function acceptReaction(db, chatId, messageId, order, reaction) {
    return await db.prepare(`INSERT INTO reaction_states (chat_id, message_id, update_order, reaction_json, expires_at)
        VALUES (?, ?, ?, ?, unixepoch() + 86400)
        ON CONFLICT(chat_id, message_id) DO UPDATE SET
            update_order = excluded.update_order, reaction_json = excluded.reaction_json,
            expires_at = excluded.expires_at, updated_at = unixepoch()
        WHERE reaction_states.expires_at <= unixepoch() OR excluded.update_order > reaction_states.update_order
        RETURNING update_order`)
        .bind(String(chatId), messageId, order, JSON.stringify(reaction)).first();
}

export async function getReaction(db, chatId, messageId) {
    const row = await db.prepare("SELECT update_order, reaction_json FROM reaction_states WHERE chat_id = ? AND message_id = ? AND expires_at > unixepoch()")
        .bind(String(chatId), messageId).first();
    return row ? { order: row.update_order, reaction: JSON.parse(row.reaction_json) } : null;
}

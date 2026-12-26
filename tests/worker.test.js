import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import worker from "../worker.js";
import { saveUser, getUser, saveMessage, findMessage, checkRateLimit, listTopicUsers,
    acquireLock, releaseLock, acceptReaction, getReaction, appendMediaGroup, getMediaGroup } from "../db.js";

function database() {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(readFileSync(new URL("../migrations/0001_d1_schema.sql", import.meta.url), "utf8"));
    sqlite.exec(readFileSync(new URL("../migrations/0002_reaction_album_targets.sql", import.meta.url), "utf8"));
    sqlite.exec(readFileSync(new URL("../migrations/0003_verification.sql", import.meta.url), "utf8"));
    const db = {
        sqlite,
        writes: 0,
        prepare(query) {
            const statement = sqlite.prepare(query);
            let values = [];
            return {
                bind(...args) { values = args; return this; },
                async first() {
                    const row = statement.get(...values) || null;
                    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(query) && row) db.writes++;
                    return row;
                },
                async all() { return { results: statement.all(...values) }; },
                async run() {
                    const result = statement.run(...values);
                    db.writes += Number(result.changes);
                    return result;
                }
            };
        },
        async batch(statements) {
            sqlite.exec("BEGIN");
            try {
                const result = [];
                for (const statement of statements) result.push(await statement.run());
                sqlite.exec("COMMIT");
                return result;
            } catch (error) {
                sqlite.exec("ROLLBACK");
                throw error;
            }
        }
    };
    return db;
}

test("D1 state, atomic counters, locks, and deletion-safe pagination", async () => {
    const db = database();
    await saveUser(db, 1, { thread_id: 10, title: "User", trusted: 1, banned: 1 });
    await saveUser(db, 1, { closed: 1 });
    assert.equal((await getUser(db, 1)).banned, true);
    assert.equal((await getUser(db, 1)).verified, "trusted");
    assert.equal((await getUser(db, 1)).thread_id, 10);
    assert.equal((await checkRateLimit(db, 1, "message", 2, 60)).allowed, true);
    assert.equal((await checkRateLimit(db, 1, "message", 2, 60)).allowed, true);
    const writes = db.writes;
    assert.equal((await checkRateLimit(db, 1, "message", 2, 60)).allowed, false);
    assert.equal(db.writes, writes);
    const token = await acquireLock(db, "cleanup", 60);
    assert.ok(token);
    assert.equal(await acquireLock(db, "cleanup", 60), null);
    await releaseLock(db, "cleanup", "wrong-token");
    assert.equal(await acquireLock(db, "cleanup", 60), null);
    await releaseLock(db, "cleanup", token);
    assert.ok(await acquireLock(db, "cleanup", 60));
    for (let id = 2; id <= 21; id++) await saveUser(db, id, { thread_id: id + 100 });
    const page = await listTopicUsers(db, 0);
    assert.equal(page.length, 20);
    db.sqlite.exec("UPDATE users SET thread_id = NULL WHERE user_id <= 20");
    assert.deepEqual((await listTopicUsers(db, page.at(-1).userId)).map(user => user.userId), [21]);
    db.sqlite.close();
});

test("reaction updates reject stale orders without writes and retain clear state", async () => {
    const db = database();
    const emoji = [{ type: "emoji", emoji: "👍" }];
    assert.ok(await acceptReaction(db, "-1001", 10, 2, emoji));
    const writes = db.writes;
    assert.equal(await acceptReaction(db, "-1001", 10, 1, []), null);
    assert.equal(await acceptReaction(db, "-1001", 10, 2, emoji), null);
    assert.equal(db.writes, writes);
    assert.ok(await acceptReaction(db, "-1001", 10, 3, []));
    assert.deepEqual(await getReaction(db, "-1001", 10), { order: 3, reaction: [] });
    db.sqlite.close();
});

test("media aggregation appends atomically and deduplicates delivery", async () => {
    const db = database();
    const group = { direction: "p2t", targetChat: "-1001", threadId: 10 };
    await appendMediaGroup(db, "album", { ...group, item: { msg_id: 1 } }, 60);
    await appendMediaGroup(db, "album", { ...group, item: { msg_id: 2 } }, 60);
    await appendMediaGroup(db, "album", { ...group, item: { msg_id: 1 } }, 60);
    assert.deepEqual((await getMediaGroup(db, "album")).items.map(item => item.msg_id), [1, 2]);
    db.sqlite.close();
});

test("webhook reaction mapping, permissions, retries, and album targets", async () => {
    const db = database();
    await saveUser(db, 456, { thread_id: 10, title: "User", trusted: 1 });
    await saveMessage(db, { direction: "p2t", userId: 456, privateMessageId: 101,
        supergroupId: "-100123", threadId: 10, topicMessageId: 201,
        privateReactionMessageId: 100, topicReactionMessageId: 200 });
    assert.equal((await findMessage(db, "private", 456, 101)).topicReactionMessageId, 200);
    const env = { DB: db, WEBHOOK_SECRET: "test_secret", BOT_TOKEN: "123:test", SUPERGROUP_ID: "-100123", ADMIN_IDS: "789" };
    const calls = [];
    let failure = false;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        calls.push({ method: url.split("/").at(-1), body: JSON.parse(options.body) });
        return Response.json(failure ? { ok: false, error_code: 500, description: "Temporary failure" } : { ok: true, result: true });
    };
    const post = (reaction, id) => worker.fetch(new Request("https://example.test", {
        method: "POST", headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test_secret" },
        body: JSON.stringify({ update_id: id, message_reaction: reaction })
    }), env, { waitUntil() {} });
    const reaction = { chat: { id: 456, type: "private" }, message_id: 101,
        user: { id: 456 }, new_reaction: [{ type: "emoji", emoji: "👍" }] };
    try {
        assert.equal((await post(reaction, 1)).status, 200);
        assert.equal(calls.at(-1).body.message_id, 200);
        await post({ ...reaction, chat: { id: -100123, type: "supergroup" }, message_id: 201,
            user: { id: 789 }, new_reaction: [] }, 2);
        assert.equal(calls.at(-1).body.message_id, 100);
        assert.deepEqual(calls.at(-1).body.reaction, []);
        const count = calls.length;
        await post({ ...reaction, user: undefined, actor_chat: { id: -100123 } }, 3);
        await post({ ...reaction, user: { id: 123, is_bot: true } }, 4);
        await post(reaction, 0);
        assert.equal(calls.length, count);
        failure = true;
        assert.equal((await post(reaction, 5)).status, 503);
        failure = false;
        assert.equal((await post(reaction, 5)).status, 200);
        const beforeBurst = calls.length;
        const writes = db.writes;
        await Promise.all([post(reaction, 7), post({ ...reaction, new_reaction: [] }, 9), post(reaction, 8)]);
        assert.equal(db.writes - writes, 1);
        assert.equal(calls.length - beforeBurst, 1);
        assert.deepEqual(calls.at(-1).body.reaction, []);
        await saveUser(db, 456, { banned: 1 });
        const beforeBanned = calls.length;
        await post(reaction, 10);
        assert.equal(calls.length, beforeBanned);
        const missing = await worker.fetch(new Request("https://example.test", { method: "POST" }), {}, {});
        assert.equal(missing.status, 503);
    } finally {
        globalThis.fetch = originalFetch;
        db.sqlite.close();
    }
});

test("verification, pending delivery, album forwarding and daily expiry", async t => {
    const db = database();
    t.after(() => db.sqlite.close());
    const env = { DB: db, WEBHOOK_SECRET: "test_secret", BOT_TOKEN: "123:test", SUPERGROUP_ID: "-100123", ADMIN_IDS: "789" };
    const tasks = [];
    const ctx = { waitUntil(p) { tasks.push(p); } };
    const from = { id: 456, first_name: "Test" };
    const chat = { id: 456, type: "private" };
    const post = update => worker.fetch(new Request("https://example.test", {
        method: "POST", headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": "test_secret" }, body: JSON.stringify(update)
    }), env, ctx);
    t.mock.method(globalThis, "fetch", async url => {
        const method = url.split("/").at(-1);
        const results = {
            createForumTopic: { message_thread_id: 10 },
            forwardMessage: { message_id: 201, message_thread_id: 10 },
            sendMediaGroup: [202, 203].map(message_id => ({ message_id, message_thread_id: 10 }))
        };
        return Response.json({ ok: true, result: results[method] || true });
    });
    await post({ message: { chat, from, message_id: 101, text: "hello" } });
    const challenge = db.sqlite.prepare("SELECT * FROM verification_challenges").get();
    await post({ callback_query: { id: "1", from, message: { message_id: 1 },
        data: `verify:${challenge.verify_id}:${challenge.answer_index}` } });
    assert.equal((await getUser(db, 456)).verified, "1");
    assert.equal((await findMessage(db, "private", 456, 101)).topicMessageId, 201);
    for (const id of [103, 102]) {
        await post({ message: { chat, from, message_id: id, media_group_id: "album", photo: [{ file_id: String(id) }] } });
    }
    await Promise.all(tasks);
    const second = await findMessage(db, "private", 456, 103);
    assert.equal(second.topicMessageId, 203);
    assert.equal(second.topicReactionMessageId, 202);
    assert.equal(second.privateReactionMessageId, 102);
    db.sqlite.exec("UPDATE message_mappings SET expires_at = 0 WHERE private_message_id = 101");
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 11, 2), cron: "0 * * * *" }, env, ctx);
    await Promise.all(tasks);
    assert.equal(db.sqlite.prepare("SELECT count(*) AS n FROM message_mappings").get().n, 2);
});


test("webhook authentication, promotion filtering and verification metadata", async t => {
    const db = database();
    t.after(() => db.sqlite.close());
    const env = { DB: db, BOT_TOKEN: "123:test", SUPERGROUP_ID: "-100123", ADMIN_IDS: "789", WEBHOOK_SECRET: "secret" };
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
        calls.push(JSON.parse(options.body));
        return Response.json({ ok: true, result: true });
    });
    const post = (body, secret = "secret", path = "/") => worker.fetch(new Request("https://example.test" + path, {
        method: "POST", headers: { "content-type": "application/json", "X-Telegram-Bot-Api-Secret-Token": secret },
        body: JSON.stringify(body)
    }), env, {});
    const msg = { chat: { id: 42, type: "private" }, from: { id: 42 }, message_id: 12, text: "你好 https://example.com" };
    assert.equal((await post({ message: msg }, "wrong")).status, 401);
    assert.equal(db.writes, 0);
    assert.equal((await post({ token: "wrong" }, "", "/activate")).status, 403);
    assert.equal(calls.length, 0);
    await post({ token: env.BOT_TOKEN }, "", "/activate");
    assert.equal(calls.at(-1).secret_token, "secret");
    const ad = "稳赚高回报 https://example.com";
    await post({ message: { ...msg, text: undefined, caption: ad } });
    const challenge = () => db.sqlite.prepare("SELECT * FROM verification_challenges").get();
    assert.equal(challenge(), undefined);
    await post({ message: msg });
    assert.equal(challenge().pending_ids_json, "[12]");
    await post({ edited_message: { ...msg, text: ad } });
    assert.equal(challenge().pending_ids_json, "[]");
    await post({ callback_query: { id: "a", from: msg.from, message: { message_id: 13 },
        data: `verify:${challenge().verify_id}:${challenge().answer_index}` } });
    assert.ok((await getUser(db, 42)).verifiedAt);
    await post({ message: { ...msg, text: ad } });
    assert.match(calls.at(-1).text, /未转发/);
    await saveUser(db, 42, { thread_id: 10 });
    const admin = text => post({ message: { chat: { id: -100123 }, from: { id: 789 }, message_thread_id: 10, text } });
    await admin("/info");
    assert.match(calls.at(-1).text, /数学题.*北京时间.*剩余有效期/s);
    assert.match(calls.at(-1).text, /UID: \[42\]\(tg:\/\/user\?id=42\)/);
    await saveUser(db, 42, { title: "测试 @foo_bar" });
    await admin("/info");
    assert.match(calls.at(-1).text, /UID: \[42\]\(https:\/\/t\.me\/foo_bar\)/);
    await admin("/trust");
    await admin("/info");
    assert.match(calls.at(-1).text, /管理员信任.*永久/s);
    await admin("/reset");
    assert.equal((await getUser(db, 42)).verifiedAt, null);
    assert.equal((await getUser(db, 42)).verifyMethod, null);
});

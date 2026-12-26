import { getUser, getUserByThread, saveUser, getChallenge, saveChallenge, deleteChallenge, findMessage, saveMessage, checkRateLimit, acquireLock, releaseLock, cleanupExpiredD1Rows, listTopicUsers, appendMediaGroup, getMediaGroup, deleteMediaGroup, acceptReaction, getReaction } from "./db.js";

// Cloudflare Worker：Telegram 双向机器人

const BOT_NAME = "telegram-private-chatbot";
const APP_VERSION = "__APP_VERSION__";
const WEBHOOK_ALLOWED_UPDATES = ["message", "edited_message", "callback_query", "message_reaction"];

// --- 配置常量 ---
const CONFIG = {
    VERIFY_ID_LENGTH: 12,
    VERIFY_EXPIRE_SECONDS: 300,         // 5分钟
    VERIFY_MAX_FAILED_ATTEMPTS: 2,      // 答错次数达到上限后重置验证，防止穷举按钮
    VERIFY_FAIL_COOLDOWN_SECONDS: 600,  // 答错达到上限后冷却 10 分钟
    VERIFIED_EXPIRE_SECONDS: 2592000,   // 30天
    MEDIA_GROUP_EXPIRE_SECONDS: 60,
    MEDIA_GROUP_DELAY_MS: 3000,         // 3秒（从2秒增加）
    PENDING_MAX_MESSAGES: 10,           // 验证期间最多暂存的消息数
    REACTION_DEBOUNCE_MS: 200,           // 合并短时间内连续的点赞/取消点赞
    REACTION_API_TIMEOUT_MS: 3000,
    ADMIN_CACHE_TTL_SECONDS: 300,       // 管理员权限缓存 5 分钟
    NEEDS_REVERIFY_TTL_SECONDS: 600,    // 标记需重新验证的 TTL（用于并发兜底）
    RATE_LIMIT_MESSAGE: 45,
    RATE_LIMIT_VERIFY: 5,
    RATE_LIMIT_WINDOW: 60,
    BUTTON_COLUMNS: 2,
    MAX_TITLE_LENGTH: 128,
    MAX_NAME_LENGTH: 30,
    API_TIMEOUT_MS: 10000,
    CLEANUP_BATCH_SIZE: 5,
    MAX_CLEANUP_DISPLAY: 20,
    CLEANUP_LOCK_TTL_SECONDS: 1800,     // /cleanup 防并发锁 30 分钟
    THREAD_HEALTH_TTL_MS: 60000
};

const ADMIN_COMMANDS = new Set([
    "/close",
    "/open",
    "/ban",
    "/unban",
    "/trust",
    "/reset",
    "/info",
    "/cleanup"
]);

const ACTIVATION_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Telegram Private Chatbot</title>
<style>
body{font-family:Arial,sans-serif;background:#f6f7f9;color:#17202a;margin:0;padding:32px}
.box{max-width:520px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:24px}
h1{font-size:22px;margin:0 0 8px}
p{line-height:1.6;color:#4b5563}
label{display:block;font-weight:600;margin:18px 0 8px}
input{box-sizing:border-box;width:100%;padding:11px;border:1px solid #cfd6df;border-radius:6px;font-size:14px}
button{margin-top:14px;padding:11px 16px;border:0;border-radius:6px;background:#0f766e;color:#fff;font-size:14px;cursor:pointer}
button:disabled{opacity:.65;cursor:wait}
.status{display:inline-block;margin:8px 0 10px;padding:5px 10px;border-radius:999px;background:#e5e7eb;font-size:13px}
.ok{background:#dcfce7;color:#166534}.err{background:#fee2e2;color:#991b1b}
#result{display:none;margin-top:16px;padding:12px;border-radius:6px;background:#f3f4f6;white-space:pre-wrap}
.tip{font-size:13px;color:#6b7280}
</style>
</head>
<body>
<main class="box">
<h1>Telegram Private Chatbot</h1>
<div class="tip">Version ${APP_VERSION}</div>
<div id="health" class="status">检查状态中...</div>
<p>部署完成后，在这里输入 Bot Token 设置 Telegram Webhook。Token 只用于本次激活请求，不会写入数据库。</p>
<label for="token">Bot Token</label>
<input id="token" type="password" autocomplete="off" placeholder="123456:ABC-DEF...">
<button id="activate" type="button">激活 Webhook</button>
<div id="result"></div>
<p class="tip">请先配置 WEBHOOK_SECRET，再用当前机器人的 Token 激活。</p>
</main>
<script>
const healthEl=document.getElementById("health");
const resultEl=document.getElementById("result");
const button=document.getElementById("activate");
async function checkHealth(){
  try{
    const res=await fetch("/health");
    const data=await res.json();
    healthEl.textContent=data.status==="ok"?"运行中":"配置不完整";
    healthEl.className="status "+(data.status==="ok"?"ok":"err");
  }catch(e){
    healthEl.textContent="状态检查失败";
    healthEl.className="status err";
  }
}
async function activate(){
  const token=document.getElementById("token").value.trim();
  resultEl.style.display="block";
  if(!token){resultEl.className="err";resultEl.textContent="请先输入 Bot Token";return}
  button.disabled=true;
  resultEl.className="";
  resultEl.textContent="正在设置 Webhook...";
  try{
    const res=await fetch("/activate",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token})});
    const data=await res.json();
    resultEl.className=data.ok?"ok":"err";
    resultEl.textContent=data.ok?"Webhook 激活成功。":("激活失败： "+(data.description||res.status));
  }catch(e){
    resultEl.className="err";
    resultEl.textContent="激活失败： "+e.message;
  }finally{
    button.disabled=false;
  }
}
button.addEventListener("click",activate);
checkHealth();
</script>
</body>
</html>`;

// 线程健康检查缓存，减少频繁探测请求
const threadHealthCache = new Map();
// 管理员权限缓存（实例内）
const adminStatusCache = new Map();
const pendingReactions = new Map();
// --- 辅助工具函数 ---

// 结构化日志系统
const Logger = {
    /**
     * 记录信息级别日志
     * @param {string} action - 操作名称
     * @param {object} data - 附加数据
     */
    info(action, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'INFO',
            action,
            ...data
        };
        console.log(JSON.stringify(log));
    },

    /**
     * 记录警告级别日志
     * @param {string} action - 操作名称
     * @param {object} data - 附加数据
     */
    warn(action, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'WARN',
            action,
            ...data
        };
        console.warn(JSON.stringify(log));
    },

    /**
     * 记录错误级别日志
     * @param {string} action - 操作名称
     * @param {Error|string} error - 错误对象或消息
     * @param {object} data - 附加数据
     */
    error(action, error, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'ERROR',
            action,
            error: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
            ...data
        };
        console.error(JSON.stringify(log));
    },

    /**
     * 记录调试级别日志
     * @param {string} action - 操作名称
     * @param {object} data - 附加数据
     */
    debug(action, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'DEBUG',
            action,
            ...data
        };
        console.log(JSON.stringify(log));
    }
};

// 加密安全的随机数生成
function secureRandomInt(min, max) {
    const range = max - min;
    const bytes = new Uint32Array(1);
    crypto.getRandomValues(bytes);
    return min + (bytes[0] % range);
}

function secureRandomId(length = 12) {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return Array.from(bytes).map(b => chars[b % chars.length]).join('');
}

function generateMathChallenge() {
    const a = secureRandomInt(6, 30);
    const b = secureRandomInt(3, 20);
    const useSubtraction = secureRandomInt(0, 2) === 1;
    const c = useSubtraction ? secureRandomInt(1, Math.min(15, a + b)) : secureRandomInt(2, 12);
    const answer = useSubtraction ? a + b - c : a + b + c;
    const question = useSubtraction
        ? `请计算：${a} + ${b} - ${c} = ?`
        : `请计算：${a} + ${b} + ${c} = ?`;

    const options = new Set([String(answer)]);
    while (options.size < 4) {
        const delta = secureRandomInt(-9, 10);
        if (delta === 0) continue;
        const candidate = answer + delta;
        if (candidate >= 0) options.add(String(candidate));
    }

    return {
        question,
        correct: String(answer),
        options: shuffleArray(Array.from(options))
    };
}

function normalizeTgDescription(description) {
    return (description || "").toString().toLowerCase();
}

function isTopicMissingOrDeleted(description) {
    const desc = normalizeTgDescription(description);
    return desc.includes("thread not found") ||
           desc.includes("thread_not_found") ||
           desc.includes("topic not found") ||
           desc.includes("topic_not_found") ||
           desc.includes("topicidinvalid") ||
           desc.includes("topic_id_invalid") ||
           desc.includes("topic id invalid") ||
           desc.includes("message thread not found") ||
           desc.includes("message_thread_not_found") ||
           desc.includes("topic deleted") ||
           desc.includes("topic_deleted") ||
           desc.includes("thread deleted") ||
           desc.includes("thread_deleted") ||
           desc.includes("forum topic not found") ||
           desc.includes("forum_topic_not_found") ||
           desc.includes("topic closed permanently");
}

function isNoopForumTopicEdit(description) {
    const desc = normalizeTgDescription(description);
    return desc.includes("not modified") ||
           desc.includes("not_modified") ||
           desc.includes("topic_not_modified") ||
           desc.includes("nothing to change") ||
           desc.includes("no parameters to change");
}

async function getOrCreateUserTopicRec(from, env, userId) {
    const existing = await getUser(env.DB, userId);
    if (existing && existing.thread_id) return existing;
    const lockKey = `topic:${userId}`;
    let token = await acquireLock(env.DB, lockKey, 30);
    for (let attempt = 0; !token && attempt < 10; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 200));
        const current = await getUser(env.DB, userId);
        if (current?.thread_id) return current;
        token = await acquireLock(env.DB, lockKey, 30);
    }
    if (!token) throw new Error("Topic creation in progress");
    try {
        const again = await getUser(env.DB, userId);
        if (again && again.thread_id) return again;
        return await createTopic(from, env, userId);
    } finally {
        await releaseLock(env.DB, lockKey, token);
    }
}

function withMessageThreadId(body, threadId) {
    if (threadId === undefined || threadId === null) return body;
    return { ...body, message_thread_id: threadId };
}

async function probeForumThread(env, expectedThreadId, { userId, reason, mode = "action", topicTitle } = {}) {
    let method = "sendChatAction";
    let body = {
        chat_id: env.SUPERGROUP_ID,
        message_thread_id: expectedThreadId,
        action: "typing"
    };

    if (mode === "edit") {
        const name = String(topicTitle || "").trim().substring(0, CONFIG.MAX_TITLE_LENGTH);
        if (!name) {
            Logger.warn('thread_probe_missing_topic_title', { userId, expectedThreadId, reason });
            return { status: "unknown_error", description: "missing topic title for strict probe" };
        }

        method = "editForumTopic";
        body = {
            chat_id: env.SUPERGROUP_ID,
            message_thread_id: expectedThreadId,
            name
        };
    }

    const res = await tgCall(env, method, body);

    if (res.ok) return { status: "ok" };

    if (mode === "edit" && isNoopForumTopicEdit(res.description)) {
        return { status: "ok" };
    }

    if (isTopicMissingOrDeleted(res.description)) {
        return { status: "missing", description: res.description };
    }

    Logger.warn('thread_probe_failed_unknown', {
        userId,
        expectedThreadId,
        reason,
        mode,
        errorDescription: res.description
    });
    return { status: "unknown_error", description: res.description };
}

async function resetUserVerificationAndRequireReverify(env, { userId, oldThreadId, pendingMsgId, reason }) {
    await cleanupDeletedTopicUserState(env, { userId, threadId: oldThreadId, needsVerify: true });
    Logger.info("verification_reset_due_to_topic_loss", { userId, oldThreadId, pendingMsgId, reason });
    await sendVerificationChallenge(userId, env, pendingMsgId || null);
}

async function cleanupDeletedTopicUserState(env, { userId, threadId, needsVerify = false }) {
    await env.DB.batch([
        env.DB.prepare(`UPDATE users SET thread_id = NULL, title = NULL, closed = 0,
            trusted = 0, verified_until = NULL, verified_at = NULL, verify_method = NULL, needs_verify_until = ?, verify_cooldown_until = NULL,
            updated_at = unixepoch() WHERE user_id = ? AND thread_id = ?`)
            .bind(needsVerify ? Math.floor(Date.now() / 1000) + CONFIG.NEEDS_REVERIFY_TTL_SECONDS : null, Number(userId), threadId),
        env.DB.prepare(`DELETE FROM verification_challenges WHERE user_id = ?
            AND EXISTS (SELECT 1 FROM users WHERE user_id = ? AND thread_id IS NULL)`)
            .bind(Number(userId), Number(userId))
    ]);
    threadHealthCache.delete(threadId);
}

function parseAdminIdAllowlist(env) {
    const raw = (env.ADMIN_IDS || "").toString().trim();
    if (!raw) return null;
    const ids = raw.split(/[,;\s]+/g).map(s => s.trim()).filter(Boolean);
    const set = new Set();
    for (const id of ids) {
        const n = Number(id);
        if (!Number.isFinite(n)) continue;
        set.add(String(n));
    }
    return set.size > 0 ? set : null;
}

async function isAdminUser(env, userId) {
    const allowlist = parseAdminIdAllowlist(env);
    if (allowlist && allowlist.has(String(userId))) return true;

    const cacheKey = String(userId);
    const now = Date.now();
    const cached = adminStatusCache.get(cacheKey);
    if (cached && (now - cached.ts < CONFIG.ADMIN_CACHE_TTL_SECONDS * 1000)) {
        return cached.isAdmin;
    }

    try {
        const res = await tgCall(env, "getChatMember", {
            chat_id: env.SUPERGROUP_ID,
            user_id: userId
        });

        const status = res.result?.status;
        const isAdmin = res.ok && (status === "creator" || status === "administrator");
        adminStatusCache.set(cacheKey, { ts: now, isAdmin });
        return isAdmin;
    } catch (e) {
        Logger.warn('admin_check_failed', { userId });
        return false;
    }
}

// Fisher-Yates 洗牌算法
function shuffleArray(arr) {
    const array = [...arr];
    for (let i = array.length - 1; i > 0; i--) {
        const j = secureRandomInt(0, i + 1);
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

function isStartCommand(text) {
    return /^\/start(?:@\w+)?(?:\s|$)/.test((text || "").trim());
}

function getCommandName(text) {
    const command = (text || "").trim().split(/\s+/)[0] || "";
    const normalized = command.split("@")[0].toLowerCase();
    return normalized.startsWith("/") ? normalized : "";
}

function isAdminCommand(text) {
    return ADMIN_COMMANDS.has(getCommandName(text));
}

function jsonResponse(data, init = {}) {
    return new Response(JSON.stringify(data), {
        ...init,
        headers: {
            "content-type": "application/json; charset=utf-8",
            ...(init.headers || {})
        }
    });
}

function htmlResponse(html, init = {}) {
    return new Response(html, {
        ...init,
        headers: {
            "content-type": "text/html; charset=utf-8",
            ...(init.headers || {})
        }
    });
}

function getPublicWorkerUrl(request) {
    const url = new URL(request.url);
    return url.origin;
}

function validSecret(env) {
    return /^[A-Za-z0-9_-]{1,256}$/.test(env.WEBHOOK_SECRET || "");
}

async function handleActivate(request, env) {
    if (!validSecret(env) || !env.BOT_TOKEN) {
        return jsonResponse({ ok: false, description: "请先配置 BOT_TOKEN 和 WEBHOOK_SECRET" }, { status: 503 });
    }
    let body;
    try {
        body = await request.json();
    } catch (e) {
        return jsonResponse({ ok: false, description: "Invalid JSON body" }, { status: 400 });
    }

    const token = (body.token || "").toString().trim();
    if (!token) {
        return jsonResponse({ ok: false, description: "Missing Bot Token" }, { status: 400 });
    }

    if (token !== env.BOT_TOKEN) {
        return jsonResponse({ ok: false, description: "Bot Token 不匹配" }, { status: 403 });
    }
    const res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: getPublicWorkerUrl(request), secret_token: env.WEBHOOK_SECRET,
            allowed_updates: WEBHOOK_ALLOWED_UPDATES })
    });
    const result = await res.json();
    return jsonResponse(result, { status: res.ok ? 200 : 502 });
}

function handleHealth(env) {
    const missing = [];
    const hasD1 = typeof env.DB?.prepare === "function";
    if (!hasD1) missing.push("DB");
    if (!validSecret(env)) missing.push("WEBHOOK_SECRET");
    if (!env.BOT_TOKEN) missing.push("BOT_TOKEN");
    if (!env.SUPERGROUP_ID) missing.push("SUPERGROUP_ID");

    return jsonResponse({
        status: missing.length === 0 ? "ok" : "config_incomplete",
        worker: BOT_NAME,
        version: APP_VERSION,
        time: new Date().toISOString(),
        bindings: {
            DB: hasD1,
            BOT_TOKEN: !!env.BOT_TOKEN,
            SUPERGROUP_ID: !!env.SUPERGROUP_ID,
            WEBHOOK_SECRET: validSecret(env)
        },
        missing
    });
}

async function rememberMessageMapping(env, record) {
    await saveMessage(env.DB, { ...record, supergroupId: env.SUPERGROUP_ID });
}

async function rememberP2TMessage(env, { userId, privateMessageId, threadId, topicMessageId, isText = false }) {
    if (!userId || !privateMessageId || !threadId || !topicMessageId) return;
    await rememberMessageMapping(env, {
        direction: "p2t",
        userId: Number(userId),
        privateMessageId: Number(privateMessageId),
        threadId: Number(threadId),
        topicMessageId: Number(topicMessageId),
        isText: !!isText
    });
}

async function rememberT2PMessage(env, { userId, privateMessageId, threadId, topicMessageId, isText = false }) {
    if (!userId || !privateMessageId || !threadId || !topicMessageId) return;
    await rememberMessageMapping(env, {
        direction: "t2p",
        userId: Number(userId),
        privateMessageId: Number(privateMessageId),
        threadId: Number(threadId),
        topicMessageId: Number(topicMessageId),
        isText: !!isText
    });
}

async function resolveTopicReplyId(env, userId, msg) {
    const replyId = msg.reply_to_message?.message_id;
    if (!replyId) return null;

    const mapped = await findMessage(env.DB, "private", userId, replyId);
    return mapped?.topicMessageId || null;
}

async function resolvePrivateReplyId(env, threadId, msg) {
    const replyId = msg.reply_to_message?.message_id;
    if (!replyId) return null;

    const mapped = await findMessage(env.DB, "topic", threadId, replyId);
    return mapped?.privateMessageId || null;
}

function withReplyTo(body, replyToMessageId) {
    if (!replyToMessageId) return body;
    return { ...body, reply_to_message_id: replyToMessageId };
}

async function sendMessageWithOptionalReply(env, body, replyToMessageId) {
    const withReply = withReplyTo(body, replyToMessageId);
    const res = await tgCall(env, "sendMessage", withReply);
    if (res.ok || !replyToMessageId) return res;

    Logger.warn('send_message_reply_fallback', {
        chatId: body.chat_id,
        replyToMessageId,
        errorDescription: res.description
    });
    return await tgCall(env, "sendMessage", body);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET") {
        if (url.pathname === "/health") {
            return handleHealth(env);
        }
        return htmlResponse(ACTIVATION_PAGE);
    }

    if (request.method === "POST" && url.pathname === "/activate") {
        return await handleActivate(request, env);
    }

    // 环境自检
    if (typeof env.DB?.prepare !== "function") return new Response("Error: D1 database not bound as DB.", { status: 503 });
    if (!env.BOT_TOKEN) return new Response("Error: BOT_TOKEN not set.", { status: 503 });
    if (!env.SUPERGROUP_ID) return new Response("Error: SUPERGROUP_ID not set.", { status: 503 });

    // 【修复 #7】规范化环境变量，统一为字符串类型
    const normalizedEnv = {
        ...env,
        SUPERGROUP_ID: String(env.SUPERGROUP_ID),
        BOT_TOKEN: String(env.BOT_TOKEN)
    };

    // 验证 SUPERGROUP_ID 格式
    if (!normalizedEnv.SUPERGROUP_ID.startsWith("-100")) {
        return new Response("Error: SUPERGROUP_ID must start with -100");
    }

    if (request.method !== "POST") return new Response("OK");

    if (!validSecret(normalizedEnv)) return new Response("Webhook not configured", { status: 503 });
    if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== normalizedEnv.WEBHOOK_SECRET) {
        Logger.warn('webhook_secret_mismatch', { path: url.pathname });
        return new Response("Unauthorized", { status: 401 });
    }

    // 验证 Content-Type
    const contentType = request.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
        Logger.warn('invalid_content_type', { contentType });
        return new Response("OK");
    }

    let update;
    try {
      update = await request.json();

      // 验证基本结构
      if (!update || typeof update !== 'object') {
          Logger.warn('invalid_json_structure', { update: typeof update });
          return new Response("OK");
      }
    } catch (e) {
      Logger.error('json_parse_failed', e);
      return new Response("OK");
    }

    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, normalizedEnv, ctx);
      return new Response("OK");
    }

    if (update.edited_message) {
      await handleEditedMessage(update.edited_message, normalizedEnv);
      return new Response("OK");
    }

    if (update.message_reaction) {
      try {
        await handleMessageReaction(update.message_reaction, normalizedEnv, update.update_id);
        return new Response("OK");
      } catch (e) {
        Logger.error("message_reaction_failed", e);
        return new Response("Reaction sync failed", { status: 503 });
      }
    }

    const msg = update.message;
    if (!msg) return new Response("OK");


    if (msg.chat && msg.chat.type === "private") {
      try {
        await handlePrivateMessage(msg, normalizedEnv, ctx);
      } catch (e) {
        // 不向用户泄露技术细节
        const errText = `⚠️ 系统繁忙，请稍后再试。`;
        await tgCall(normalizedEnv, "sendMessage", { chat_id: msg.chat.id, text: errText });
        Logger.error('private_message_failed', e, { userId: msg.chat.id });
      }
      return new Response("OK");
    }

    // 【修复 #7】使用字符串比较
    if (msg.chat && String(msg.chat.id) === normalizedEnv.SUPERGROUP_ID) {
        if (msg.forum_topic_closed && msg.message_thread_id) {
            await updateThreadStatus(msg.message_thread_id, true, normalizedEnv);
            return new Response("OK");
        }
        if (msg.forum_topic_reopened && msg.message_thread_id) {
            await updateThreadStatus(msg.message_thread_id, false, normalizedEnv);
            return new Response("OK");
        }
        // 【修复】支持 General 话题和普通话题
        // General 话题的 message_thread_id 可能不存在，或者等于 1
        const text = (msg.text || "").trim();
        const isCommand = !!text && text.startsWith("/");
        if (msg.message_thread_id || isCommand) {
            await handleAdminReply(msg, normalizedEnv, ctx);
            return new Response("OK");
        }
    }

    return new Response("OK");
  },

  async scheduled(event, env, ctx) {
    if (typeof env.DB?.prepare !== "function" || !env.BOT_TOKEN || !env.SUPERGROUP_ID) {
        Logger.warn('scheduled_cleanup_config_incomplete', {
            DB: typeof env.DB?.prepare === "function",
            BOT_TOKEN: !!env.BOT_TOKEN,
            SUPERGROUP_ID: !!env.SUPERGROUP_ID
        });
        return;
    }

    const normalizedEnv = {
        ...env,
        SUPERGROUP_ID: String(env.SUPERGROUP_ID),
        BOT_TOKEN: String(env.BOT_TOKEN)
    };

    ctx.waitUntil((async () => {
        if (new Date(event.scheduledTime).getUTCHours() === 0) {
            await cleanupExpiredD1Rows(normalizedEnv.DB);
        }
        await handleScheduledCleanup(normalizedEnv, event.cron, event.scheduledTime);
    })());
  },
};

// ---------------- 核心业务逻辑 ----------------

function isPromotion(msg, user) {
    if (user?.verified === "trusted") return false;
    if (user?.verified && (user.verifiedAt ? Date.now() / 1000 - user.verifiedAt >= 86400 : user.thread_id)) return false;
    const text = (msg.text || msg.caption || "").normalize("NFKC").toLowerCase()
        .replace(/[\u200b-\u200f\ufeff]/g, "");
    const links = (text.match(/https?:\/\/|(?:^|\s)(?:t\.me\/|telegram\.me\/|www\.|@[a-z0-9_]{5,})/g) || []).length
        + (msg.entities || msg.caption_entities || []).filter(e => e.type === "text_link").length;
    const pitch = /日赚|稳赚|高返佣|高回报|免费领|兼职刷单|博彩|送彩金|拉群推广|加群领取|guaranteed profit|earn money|free airdrop/;
    const contact = /加我|私聊我|联系我|点击加入|立即注册|dm me|join now/;
    return (pitch.test(text) && (links > 0 || contact.test(text))) || (links >= 3 && contact.test(text));
}

async function rejectPromotion(msg, env) {
    Logger.info("promotion_blocked", { userId: msg.chat.id, messageId: msg.message_id });
    await tgCall(env, "sendMessage", { chat_id: msg.chat.id, text: "这条消息疑似推广，未转发。请去掉推广内容后重新发送。" });
}

function verificationDetails(user) {
    const method = user.verifyMethod === 1 ? "数学题" : user.verifyMethod === 2 || user.verified === "trusted"
        ? "管理员信任" : user.verifiedUntil ? "历史记录（方式未知）" : "无记录";
    const time = user.verifiedAt ? new Date((user.verifiedAt + 28800) * 1000).toISOString().slice(0, 19).replace("T", " ") + "（北京时间）" : "未知";
    const minutes = Math.ceil((user.verifiedUntil - Date.now() / 1000) / 60);
    const left = user.verified === "trusted" ? "永久" : !user.verifiedUntil ? "无" : minutes <= 0 ? "已过期"
        : `${Math.floor(minutes / 1440)} 天 ${Math.floor(minutes / 60) % 24} 小时 ${minutes % 60} 分钟`;
    return `验证方式：${method}\n验证时间：${time}\n剩余有效期：${left}\n对话状态：${user.closed ? "关闭" : "开启"}`;
}

async function handlePrivateMessage(msg, env, ctx) {
  const userId = msg.chat.id;

  const rateLimit = await checkRateLimit(env.DB, userId, 'message', CONFIG.RATE_LIMIT_MESSAGE, CONFIG.RATE_LIMIT_WINDOW);
  if (!rateLimit.allowed) {
      await tgCall(env, "sendMessage", {
          chat_id: userId,
          text: "⚠️ 发送过于频繁，请稍后再试。"
      });
      return;
  }

  const text = (msg.text || "").trim();
  const isStart = isStartCommand(text);

  if (text.startsWith("/") && !isStart) {
      if (isAdminCommand(text)) {
          await tgCall(env, "sendMessage", {
              chat_id: userId,
              text: "这个按钮只有我的主人才能按哦～你直接发送消息就好啦。"
          });
      }
      return;
  }

  const us = await getUser(env.DB, userId);

  if (us?.banned) return;
  if (isPromotion(msg, us)) return rejectPromotion(msg, env);

  if (!us?.verified) {
    const pendingMsgId = isStart ? null : msg.message_id;
    await sendVerificationChallenge(userId, env, pendingMsgId);
    return;
  }

  if (isStart) {
    await tgCall(env, "sendMessage", {
        chat_id: userId,
        text: "✅ 您已通过验证，可以直接发送消息。"
    });
    return;
  }

  await forwardToTopic(msg, userId, env, ctx, us);
}

async function handleEditedMessage(msg, env) {
    if (msg.chat?.type === "private" && (msg.text || msg.caption)) {
        const user = await getUser(env.DB, msg.chat.id);
        if (user?.banned || user?.closed) return;
        if (isPromotion(msg, user)) {
            await env.DB.prepare(`UPDATE verification_challenges SET pending_ids_json = (
                SELECT json_group_array(value) FROM json_each(pending_ids_json) WHERE value != ?
            ) WHERE user_id = ? AND expires_at > unixepoch()
              AND EXISTS (SELECT 1 FROM json_each(pending_ids_json) WHERE value = ?)`)
                .bind(msg.message_id, msg.chat.id, msg.message_id).run();
            return rejectPromotion(msg, env);
        }
        if (!user?.verified || user.needsVerify) return;
    }
    if (!msg.text) return;

    if (msg.chat?.type === "private") {
        const userId = msg.chat.id;
        const mapped = await findMessage(env.DB, "private", userId, msg.message_id, "p2t");
        if (!mapped?.isText || !mapped.topicMessageId) return;

        const res = await tgCall(env, "editMessageText", {
            chat_id: env.SUPERGROUP_ID,
            message_id: mapped.topicMessageId,
            text: msg.text
        });

        if (!res.ok) {
            Logger.warn('edit_sync_private_to_topic_failed', {
                userId,
                privateMessageId: msg.message_id,
                topicMessageId: mapped.topicMessageId,
                errorDescription: res.description
            });
        }
        return;
    }

    if (msg.chat && String(msg.chat.id) === env.SUPERGROUP_ID && msg.message_thread_id) {
        const senderId = msg.from?.id;
        if (!senderId || !(await isAdminUser(env, senderId))) return;

        const mapped = await findMessage(env.DB, "topic", msg.message_thread_id, msg.message_id, "t2p");
        if (!mapped?.isText || !mapped.privateMessageId || !mapped.userId) return;

        const res = await tgCall(env, "editMessageText", {
            chat_id: mapped.userId,
            message_id: mapped.privateMessageId,
            text: msg.text
        });

        if (!res.ok) {
            Logger.warn('edit_sync_topic_to_private_failed', {
                userId: mapped.userId,
                threadId: msg.message_thread_id,
                topicMessageId: msg.message_id,
                privateMessageId: mapped.privateMessageId,
                errorDescription: res.description
            });
        }
    }
}

function normalizeReactionForSet(reactions) {
    if (!Array.isArray(reactions)) return [];
    return reactions
        .filter((reaction) => reaction && (reaction.type === "emoji" || reaction.type === "custom_emoji"))
        .map((reaction) => {
            if (reaction.type === "emoji") return { type: "emoji", emoji: reaction.emoji };
            return { type: "custom_emoji", custom_emoji_id: reaction.custom_emoji_id };
        })
        .filter((reaction) => reaction.emoji || reaction.custom_emoji_id)
        .slice(0, 1);
}

async function handleMessageReaction(update, env, updateId) {
    const reactor = update.user;
    if (!reactor?.id || reactor.is_bot || !Number.isSafeInteger(updateId) ||
        !update.message_id || !Array.isArray(update.new_reaction)) return;
    const isPrivate = update.chat?.type === "private";
    if (isPrivate) {
        if (reactor.id !== update.chat.id) return;
    } else {
        if (String(update.chat?.id) !== env.SUPERGROUP_ID) return;
        if (!(await isAdminUser(env, reactor.id))) return;
    }

    const reaction = normalizeReactionForSet(update.new_reaction);
    if (update.new_reaction?.length && !reaction.length) return;
    const mapped = await findMessage(env.DB, isPrivate ? "private" : "chat", update.chat.id, update.message_id);
    if (!mapped || mapped.supergroupId !== env.SUPERGROUP_ID || mapped.banned || mapped.closed || mapped.currentThreadId !== mapped.threadId) return;
    const chatId = isPrivate ? env.SUPERGROUP_ID : mapped.userId;
    const messageId = isPrivate ? mapped.topicReactionMessageId : mapped.privateReactionMessageId;
    const target = `${chatId}:${messageId}`;
    if (pendingReactions.get(target) >= updateId) return;
    pendingReactions.set(target, updateId);
    try {
        await new Promise(resolve => setTimeout(resolve, CONFIG.REACTION_DEBOUNCE_MS));
        if (pendingReactions.get(target) !== updateId) return;
    } finally {
        if (pendingReactions.get(target) === updateId) pendingReactions.delete(target);
    }

    const accepted = await acceptReaction(env.DB, chatId, messageId, updateId, reaction);
    let state = accepted ? { order: updateId, reaction } : await getReaction(env.DB, chatId, messageId);
    if (!state || state.order !== updateId) return;

    for (let attempt = 0; attempt < 3; attempt++) {
        const result = await tgCall(env, "setMessageReaction", {
            chat_id: chatId,
            message_id: messageId,
            reaction: state.reaction
        }, CONFIG.REACTION_API_TIMEOUT_MS);
        if (!result.ok) {
            Logger.warn("reaction_sync_failed", { chatId, messageId, description: result.description });
            if (result.error_code === 429 || result.error_code >= 500 || result.description === "Request timeout") {
                throw new Error(result.description);
            }
            return;
        }
        const latest = await getReaction(env.DB, chatId, messageId);
        if (!latest || latest.order === state.order) return;
        state = latest;
    }
    throw new Error("Reaction state changed while syncing");
}

async function handleUnsafeTopicDelivery(env, { userId, threadId, pendingMsgId, deliveredMessageId, reason, logName, details = {} }) {
    Logger.warn(logName, {
        userId,
        expectedThreadId: threadId,
        deliveredMessageId,
        ...details
    });

    if (deliveredMessageId) {
        try {
            await tgCall(env, "deleteMessage", {
                chat_id: env.SUPERGROUP_ID,
                message_id: deliveredMessageId
            });
        } catch (e) {
            Logger.warn('unsafe_topic_delivery_delete_failed', {
                userId,
                expectedThreadId: threadId,
                deliveredMessageId,
                reason,
                errorMessage: e.message
            });
        }
    }

    await resetUserVerificationAndRequireReverify(env, {
        userId,
        oldThreadId: threadId,
        pendingMsgId,
        reason
    });
}

async function forwardToTopic(msg, userId, env, ctx, us) {
    const snapshot = us || await getUser(env.DB, userId);
    if (snapshot?.banned) return;
    const needsVerify = !snapshot?.verified || snapshot.needsVerify;
    if (needsVerify) {
        await sendVerificationChallenge(userId, env, msg.message_id || null);
        return;
    }

    let rec = snapshot;

    if (rec && rec.closed) {
        await tgCall(env, "sendMessage", { chat_id: userId, text: "🚫 当前对话已被管理员关闭。" });
        return;
    }

    if (!rec || !rec.thread_id) {
        rec = await getOrCreateUserTopicRec(msg.from, env, userId);
        if (!rec || !rec.thread_id) {
            throw new Error("创建话题失败");
        }
    }

    const cached = threadHealthCache.get(rec.thread_id);
    if (!cached || Date.now() - cached >= CONFIG.THREAD_HEALTH_TTL_MS) {
        const probe = await probeForumThread(env, rec.thread_id, {
            userId, reason: "health_check", mode: "edit", topicTitle: rec.title
        });
        if (probe.status === "missing") {
            await resetUserVerificationAndRequireReverify(env, {
                userId, oldThreadId: rec.thread_id, pendingMsgId: msg.message_id, reason: "health_check:missing"
            });
            return;
        }
        if (probe.status === "ok") threadHealthCache.set(rec.thread_id, Date.now());
    }

    if (msg.media_group_id) {
        await handleMediaGroup(msg, env, ctx, {
            direction: "p2t",
            targetChat: env.SUPERGROUP_ID,
            threadId: rec.thread_id
        });
        return;
    }

    if (msg.text) {
        const replyToMessageId = await resolveTopicReplyId(env, userId, msg);
        const res = await sendMessageWithOptionalReply(env, {
            chat_id: env.SUPERGROUP_ID,
            message_thread_id: rec.thread_id,
            text: msg.text
        }, replyToMessageId);

        if (!res.ok) {
            const desc = normalizeTgDescription(res.description);
            if (isTopicMissingOrDeleted(desc)) {
                Logger.warn('text_forward_failed_topic_missing', {
                    userId,
                    threadId: rec.thread_id,
                    errorDescription: res.description
                });
                await resetUserVerificationAndRequireReverify(env, {
                    userId,
                    oldThreadId: rec.thread_id,
                    pendingMsgId: msg.message_id,
                    reason: "text_forward_failed_topic_missing"
                });
                return;
            }

            if (desc.includes("chat not found")) throw new Error(`群组ID错误: ${env.SUPERGROUP_ID}`);
            if (desc.includes("not enough rights")) throw new Error("机器人权限不足 (需 Manage Topics)");
            throw new Error(`文本转发失败: ${res.description}`);
        }

        if (!res.result?.message_id) {
            throw new Error("文本转发失败: Telegram 未返回 message_id");
        }

        const resThreadId = res.result?.message_thread_id;
        if (resThreadId === undefined || resThreadId === null) {
            await handleUnsafeTopicDelivery(env, {
                userId,
                threadId: rec.thread_id,
                pendingMsgId: msg.message_id,
                deliveredMessageId: res.result.message_id,
                reason: "text_forward_missing_thread_id",
                logName: "text_forward_missing_thread_id"
            });
            return;
        }

        if (Number(resThreadId) !== Number(rec.thread_id)) {
            await handleUnsafeTopicDelivery(env, {
                userId,
                threadId: rec.thread_id,
                pendingMsgId: msg.message_id,
                deliveredMessageId: res.result.message_id,
                reason: "text_forward_redirected_to_general",
                logName: "text_forward_redirected_to_general",
                details: { actualThreadId: resThreadId }
            });
            return;
        }

        await rememberP2TMessage(env, {
            userId,
            privateMessageId: msg.message_id,
            threadId: rec.thread_id,
            topicMessageId: res.result.message_id,
            isText: true
        });
        return;
    }

    const res = await tgCall(env, "forwardMessage", {
        chat_id: env.SUPERGROUP_ID,
        from_chat_id: userId,
        message_id: msg.message_id,
        message_thread_id: rec.thread_id,
    });

    // 检测 Telegram 静默重定向到 General 的情况
    const resThreadId = res.result?.message_thread_id;
    if (res.ok && (resThreadId === undefined || resThreadId === null)) {
        await handleUnsafeTopicDelivery(env, {
            userId,
            threadId: rec.thread_id,
            pendingMsgId: msg.message_id,
            deliveredMessageId: res.result?.message_id,
            reason: "forward_missing_thread_id",
            logName: "forward_missing_thread_id"
        });
        return;
    }

    if (res.ok && Number(resThreadId) !== Number(rec.thread_id)) {
        await handleUnsafeTopicDelivery(env, {
            userId,
            threadId: rec.thread_id,
            pendingMsgId: msg.message_id,
            deliveredMessageId: res.result?.message_id,
            reason: "forward_redirected_to_general",
            logName: "forward_redirected_to_general",
            details: { actualThreadId: resThreadId }
        });
        return;
    }

    // 【修复2】增强错误处理，双重保险
    // 如果上面的测试没有捕获到，这里再次检测
    if (!res.ok) {
        const desc = normalizeTgDescription(res.description);
        if (isTopicMissingOrDeleted(desc)) {
            Logger.warn('forward_failed_topic_missing', {
                userId,
                threadId: rec.thread_id,
                errorDescription: res.description
            });
            await resetUserVerificationAndRequireReverify(env, {
                userId,
                oldThreadId: rec.thread_id,
                pendingMsgId: msg.message_id,
                reason: "forward_failed_topic_missing"
            });
            return;
        }

        if (desc.includes("chat not found")) throw new Error(`群组ID错误: ${env.SUPERGROUP_ID}`);
        if (desc.includes("not enough rights")) throw new Error("机器人权限不足 (需 Manage Topics)");

        // 如果forwardMessage失败，尝试使用copyMessage作为降级方案
        const copyRes = await tgCall(env, "copyMessage", {
            chat_id: env.SUPERGROUP_ID,
            from_chat_id: userId,
            message_id: msg.message_id,
            message_thread_id: rec.thread_id
        });
        if (copyRes.ok && copyRes.result?.message_id) {
            await rememberP2TMessage(env, {
                userId,
                privateMessageId: msg.message_id,
                threadId: rec.thread_id,
                topicMessageId: copyRes.result.message_id,
                isText: false
            });
        }
        return;
    }

    if (res.ok && res.result?.message_id) {
        await rememberP2TMessage(env, {
            userId,
            privateMessageId: msg.message_id,
            threadId: rec.thread_id,
            topicMessageId: res.result.message_id,
            isText: false
        });
    }
}

async function handleAdminReply(msg, env, ctx) {
  const threadId = msg.message_thread_id;
  const text = (msg.text || "").trim();
  const senderId = msg.from?.id;

  // 仅允许管理员在群内操作与回信，防止任意群成员向用户私聊注入消息
  if (!senderId || !(await isAdminUser(env, senderId))) {
      return;
  }

  // 【修复】允许在任何话题执行 /cleanup 命令
  if (text === "/cleanup") {
      // /cleanup 可能处理较久，使用 waitUntil 防止 webhook 请求超时导致“卡住”
      ctx.waitUntil(handleCleanupCommand(threadId, env));
      return;
  }

  const topicUser = await getUserByThread(env.DB, threadId);
  if (!topicUser) return;
  const userId = topicUser.userId;

  // --- 指令区域 ---

  if (text === "/close") {
      await saveUser(env.DB, userId, { closed: 1 });
      await tgCall(env, "closeForumTopic", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId });
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "🚫 **对话已强制关闭**", parse_mode: "Markdown" });
      return;
  }

  if (text === "/open") {
      await saveUser(env.DB, userId, { closed: 0 });
      await tgCall(env, "reopenForumTopic", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId });
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "✅ **对话已恢复**", parse_mode: "Markdown" });
      return;
  }

  if (text === "/reset") {
      await env.DB.batch([
          env.DB.prepare("UPDATE users SET trusted = 0, verified_until = NULL, verified_at = NULL, verify_method = NULL, needs_verify_until = NULL, verify_cooldown_until = NULL WHERE user_id = ?").bind(userId),
          env.DB.prepare("DELETE FROM verification_challenges WHERE user_id = ?").bind(userId)
      ]);
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "🔄 **验证重置**", parse_mode: "Markdown" });
      return;
  }

  if (text === "/trust") {
      await saveUser(env.DB, userId, { trusted: 1, verified_until: null, needs_verify_until: null, verified_at: Math.floor(Date.now() / 1000), verify_method: 2 });
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "🌟 **已设置永久信任**", parse_mode: "Markdown" });
      return;
  }

  if (text === "/ban") {
      await saveUser(env.DB, userId, { banned: 1 });
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "🚫 **用户已封禁**", parse_mode: "Markdown" });
      return;
  }

  if (text === "/unban") {
      await saveUser(env.DB, userId, { banned: 0 });
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "✅ **用户已解封**", parse_mode: "Markdown" });
      return;
  }

  if (text === "/info") {
      const userRec = topicUser;
      const verifyStatus = topicUser.verified;
      const banStatus = topicUser.banned;

      const profileUrl = buildUserProfileUrl(userId, userRec?.title);
      const info = `👤 **用户信息**\nUID: [${userId}](${profileUrl})\nTopic ID: \`${threadId}\`\n话题标题: ${userRec?.title || "未知"}\n验证状态: ${verifyStatus ? (verifyStatus === 'trusted' ? '🌟 永久信任' : '✅ 已验证') : '❌ 未验证'}\n封禁状态: ${banStatus ? '🚫 已封禁' : '✅ 正常'}\n${verificationDetails(topicUser)}\nLink: [点击私聊](${profileUrl})`;
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: info, parse_mode: "Markdown" });
      return;
  }

  // 转发管理员消息给用户
  if (msg.media_group_id) {
    await handleMediaGroup(msg, env, ctx, { direction: "t2p", targetChat: userId, threadId: undefined });
    return;
  }

  if (msg.text) {
      const replyToMessageId = await resolvePrivateReplyId(env, threadId, msg);
      const res = await sendMessageWithOptionalReply(env, {
          chat_id: userId,
          text: msg.text
      }, replyToMessageId);

      if (res.ok && res.result?.message_id) {
          await rememberT2PMessage(env, {
              userId,
              privateMessageId: res.result.message_id,
              threadId,
              topicMessageId: msg.message_id,
              isText: true
          });
      }
      return;
  }

  const res = await tgCall(env, "copyMessage", {
      chat_id: userId,
      from_chat_id: env.SUPERGROUP_ID,
      message_id: msg.message_id
  });
  if (res.ok && res.result?.message_id) {
      await rememberT2PMessage(env, {
          userId,
          privateMessageId: res.result.message_id,
          threadId,
          topicMessageId: msg.message_id,
          isText: false
      });
  }
}

// ---------------- 验证模块 (纯本地) ----------------

async function sendVerificationChallenge(userId, env, pendingMsgId) {
    const user = await getUser(env.DB, userId);
    const cooldown = user?.cooldown;
    if (cooldown) {
        Logger.info('verification_cooldown_active', { userId, hasPending: !!pendingMsgId });
        await tgCall(env, "sendMessage", {
            chat_id: userId,
            text: "⚠️ 验证暂时冷却中，请10分钟后再试。"
        });
        return;
    }

    // 【修复 #1】检查是否已有进行中的验证
    const existingState = await getChallenge(env.DB, "user", userId);
    const existingChallenge = existingState?.verifyId;
    if (existingChallenge) {
        // 有正在进行的验证：仅将新消息加入待发送队列，避免重复下发题目/触发验证限速
        const state = existingState;

        // D1 状态可能存在不一致/过期：自愈清理后重新下发
        if (!state || state.userId !== userId) {
            await deleteChallenge(env.DB, "user", userId);
        } else {
            if (pendingMsgId) {
                let pendingIds = [];
                if (Array.isArray(state.pending_ids)) {
                    pendingIds = state.pending_ids.slice();
                } else if (state.pending) {
                    pendingIds = [state.pending];
                }

                if (!pendingIds.includes(pendingMsgId)) {
                    if (pendingIds.length >= CONFIG.PENDING_MAX_MESSAGES) {
                        if (state.pending_overflow_warned) {
                            await deleteChallenge(env.DB, "user", userId);
                            await saveUser(env.DB, userId, { verify_cooldown_until: Math.floor(Date.now() / 1000) + CONFIG.VERIFY_FAIL_COOLDOWN_SECONDS });
                            await tgCall(env, "sendMessage", {
                                chat_id: userId,
                                text: "消息太多啦，我先帮你冷静10分钟，稍后再来验证吧。"
                            });
                            Logger.warn('verification_pending_overflow_cooldown', {
                                userId,
                                verifyId: existingChallenge,
                                pendingCount: pendingIds.length
                            });
                            return;
                        }

                        state.pending_overflow_warned = true;
                        state.pending_ids = pendingIds;
                        delete state.pending;
                        await saveChallenge(env.DB, existingChallenge, state, CONFIG.VERIFY_EXPIRE_SECONDS);
                        await tgCall(env, "sendMessage", {
                            chat_id: userId,
                            text: "先完成上面的验证哦～这条消息我不收啦。"
                        });
                        Logger.info('verification_pending_overflow_warned', {
                            userId,
                            verifyId: existingChallenge,
                            pendingCount: pendingIds.length
                        });
                        return;
                    }

                    pendingIds.push(pendingMsgId);
                    state.pending_ids = pendingIds;
                    delete state.pending;
                    await saveChallenge(env.DB, existingChallenge, state, CONFIG.VERIFY_EXPIRE_SECONDS);
                }
            }
            Logger.debug('verification_duplicate_skipped', { userId, verifyId: existingChallenge, hasPending: !!pendingMsgId });
            return;
        }
    }

    // 验证请求速率限制：仅在需要创建新挑战时检查
    const verifyLimit = await checkRateLimit(env.DB, userId, 'verify', CONFIG.RATE_LIMIT_VERIFY, 300);
    if (!verifyLimit.allowed) {
        await tgCall(env, "sendMessage", {
            chat_id: userId,
            text: "⚠️ 验证请求过于频繁，请5分钟后再试。"
        });
        return;
    }

    const challenge = generateMathChallenge();

    // 【修复 #9】使用加密安全的ID生成
    const verifyId = secureRandomId(CONFIG.VERIFY_ID_LENGTH);

    // 【修复 #6】使用答案索引而非文本，避免截断问题
    const answerIndex = challenge.options.indexOf(challenge.correct);

    const state = {
        answerIndex: answerIndex,      // 存储索引
        options: challenge.options,     // 存储完整选项列表
        pending_ids: pendingMsgId ? [pendingMsgId] : [],
        failed_attempts: 0,
        pending_overflow_warned: false,
        userId: userId                  // 添加用户ID验证
    };

    await saveChallenge(env.DB, verifyId, state, CONFIG.VERIFY_EXPIRE_SECONDS);


    Logger.info('verification_sent', {
        userId,
        verifyId,
        question: challenge.question,
        pendingCount: state.pending_ids.length
    });

    // 【修复 #6】按钮使用索引而非文本
    const buttons = challenge.options.map((opt, idx) => ({
        text: opt,
        callback_data: `verify:${verifyId}:${idx}`  // 使用索引
    }));

    const keyboard = [];
    for (let i = 0; i < buttons.length; i += CONFIG.BUTTON_COLUMNS) {
        keyboard.push(buttons.slice(i, i + CONFIG.BUTTON_COLUMNS));
    }

    await tgCall(env, "sendMessage", {
        chat_id: userId,
        text: `🛡️ **人机验证**\n\n${challenge.question}\n\n请点击下方按钮回答 (回答正确后将自动发送您刚才的消息)。`,
        parse_mode: "Markdown",
        reply_markup: { inline_keyboard: keyboard }
    });
}

async function handleCallbackQuery(query, env, ctx) {
    try {
        const data = query.data;
        if (!data.startsWith("verify:")) return;

        const parts = data.split(":");
        if (parts.length !== 3) return;

        const verifyId = parts[1];
        const selectedIndex = parseInt(parts[2]);  // 【修复 #6】用户选择的索引
        const userId = query.from.id;

        const state = await getChallenge(env.DB, "id", verifyId);
        if (!state) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 验证已过期，请重发消息",
                show_alert: true
            });
            return;
        }

        // 【修复 #1】验证用户ID匹配
        if (state.userId && state.userId !== userId) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 无效的验证",
                show_alert: true
            });
            return;
        }

        // 【修复 #6】验证索引有效性
        if (isNaN(selectedIndex) || selectedIndex < 0 || selectedIndex >= state.options.length) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 无效选项",
                show_alert: true
            });
            return;
        }

        if (selectedIndex === state.answerIndex) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "✅ 验证通过"
            });

            Logger.info('verification_passed', {
                userId,
                verifyId,
                selectedOption: state.options[selectedIndex]
            });

            // 30天有效期 - 使用配置常量
            const now = Math.floor(Date.now() / 1000);
            await saveUser(env.DB, userId, { trusted: 0, verified_until: now + CONFIG.VERIFIED_EXPIRE_SECONDS,
                needs_verify_until: null, verified_at: now, verify_method: 1 });

            // 【修复 #1】清理所有相关挑战
            await deleteChallenge(env.DB, "id", verifyId);

            await tgCall(env, "editMessageText", {
                chat_id: userId,
                message_id: query.message.message_id,
                text: "✅ **验证成功**\n\n您现在可以自由对话了。",
                parse_mode: "Markdown"
            });

            const hasPending = (Array.isArray(state.pending_ids) && state.pending_ids.length > 0) || !!state.pending;
            if (hasPending) {
                try {
                    let pendingIds = [];
                    if (Array.isArray(state.pending_ids)) {
                        pendingIds = state.pending_ids.slice();
                    } else if (state.pending) {
                        pendingIds = [state.pending];
                    }

                    // 限制一次性转发量，避免用户恶意堆积导致执行超时
                    if (pendingIds.length > CONFIG.PENDING_MAX_MESSAGES) {
                        pendingIds = pendingIds.slice(pendingIds.length - CONFIG.PENDING_MAX_MESSAGES);
                    }

                    let forwardedCount = 0;
                    for (const pendingId of pendingIds) {
                        if (!pendingId) continue;
                        const alreadyForwarded = await env.DB.prepare("SELECT 1 FROM pending_forwards WHERE user_id = ? AND private_message_id = ? AND expires_at > unixepoch()")
                            .bind(userId, pendingId).first();
                        if (alreadyForwarded) {
                            Logger.info('message_forward_duplicate_skipped', { userId, messageId: pendingId });
                            continue;
                        }

                        const fakeMsg = {
                            message_id: pendingId,
                            chat: { id: userId, type: "private" },
                            from: query.from,
                        };

                        await forwardToTopic(fakeMsg, userId, env, ctx);
                        await env.DB.prepare("INSERT INTO pending_forwards (user_id, private_message_id, expires_at) VALUES (?, ?, unixepoch() + 3600) ON CONFLICT(user_id, private_message_id) DO NOTHING").bind(userId, pendingId).run();
                        forwardedCount++;
                    }

                    if (forwardedCount > 0) {
                        await tgCall(env, "sendMessage", {
                            chat_id: userId,
                            text: `📩 刚才的 ${forwardedCount} 条消息已帮您送达。`
                        });
                    }
                } catch (e) {
                    Logger.error('pending_message_forward_failed', e, { userId });
                    await tgCall(env, "sendMessage", {
                        chat_id: userId,
                        text: "⚠️ 自动发送失败，请重新发送您的消息。"
                    });
                }
            }
        } else {
            const failedAttempts = Number(state.failed_attempts || 0) + 1;
            const shouldResetChallenge = failedAttempts >= CONFIG.VERIFY_MAX_FAILED_ATTEMPTS;

            Logger.info('verification_failed', {
                userId,
                verifyId,
                selectedIndex,
                correctIndex: state.answerIndex,
                failedAttempts,
                resetChallenge: shouldResetChallenge
            });

            if (shouldResetChallenge) {
                await deleteChallenge(env.DB, "id", verifyId);
                await saveUser(env.DB, userId, { verify_cooldown_until: Math.floor(Date.now() / 1000) + CONFIG.VERIFY_FAIL_COOLDOWN_SECONDS });

                await tgCall(env, "answerCallbackQuery", {
                    callback_query_id: query.id,
                    text: "❌ 答案错误次数过多，请10分钟后再试",
                    show_alert: true
                });

                if (query.message?.message_id) {
                    try {
                        await tgCall(env, "editMessageText", {
                            chat_id: userId,
                            message_id: query.message.message_id,
                            text: "❌ **验证失败**\n\n请10分钟后重新发送消息获取新的验证题。",
                            parse_mode: "Markdown"
                        });
                    } catch (e) {
                        Logger.warn('verification_failure_message_edit_failed', { userId, verifyId });
                    }
                }
                return;
            }

            state.failed_attempts = failedAttempts;
            await saveChallenge(env.DB, verifyId, state, CONFIG.VERIFY_EXPIRE_SECONDS);

            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 答案错误",
                show_alert: true
            });
        }
    } catch (e) {
        Logger.error('callback_query_error', e, {
            userId: query.from?.id,
            callbackData: query.data
        });
        await tgCall(env, "answerCallbackQuery", {
            callback_query_id: query.id,
            text: `⚠️ 系统错误，请重试`,
            show_alert: true
        });
    }
}

// ---------------- 辅助函数 ----------------

/**
 * 【修复 #8】批量清理命令处理函数（优化并发性能）
 *
 * 功能说明：
 * 1. 检查所有用户的话题记录
 * 2. 找出话题ID已不存在（被删除）的用户
 * 3. 删除这些用户的话题状态记录和验证状态
 * 4. 让他们下次发消息时重新验证并创建新话题
 *
 * 使用场景：
 * - 管理员手动删除了多个用户话题后
 * - 需要批量重置这些用户的状态
 *
 * @param {number} threadId - 当前话题ID（通常在General话题中调用）
 * @param {object} env - 环境变量对象
 */
async function handleCleanupCommand(threadId, env) {
    const lockAcquired = await acquireCleanupLock(env);
    if (!lockAcquired) {
        await tgCall(env, "sendMessage", withMessageThreadId({
            chat_id: env.SUPERGROUP_ID,
            text: "⏳ **已有清理任务正在运行，请稍后再试。**",
            parse_mode: "Markdown"
        }, threadId));
        return;
    }

    let progressMessageId = null;

    try {
        const progress = await tgCall(env, "sendMessage", withMessageThreadId({
            chat_id: env.SUPERGROUP_ID,
            text: "🔄 **正在扫描需要清理的用户...**",
            parse_mode: "Markdown"
        }, threadId));
        progressMessageId = progress.ok ? progress.result?.message_id : null;

        await cleanupExpiredD1Rows(env.DB);
        const summary = await runCleanup(env, { reason: "manual_cleanup" });
        const reportText = formatCleanupReport(summary);

        Logger.info('cleanup_completed', {
            cleanedCount: summary.cleanedCount,
            errorCount: summary.errorCount,
            totalUsers: summary.scannedCount
        });

        await editOrSendCleanupMessage(env, { threadId, messageId: progressMessageId, text: reportText });

    } catch (e) {
        Logger.error('cleanup_failed', e, { threadId });
        await editOrSendCleanupMessage(env, {
            threadId,
            messageId: progressMessageId,
            text: `❌ **清理过程出错**\n\n错误信息: \`${e.message}\``
        });
    } finally {
        await releaseCleanupLock(env, lockAcquired);
    }
}

async function editOrSendCleanupMessage(env, { threadId, messageId, text }) {
    if (messageId) {
        const edited = await tgCall(env, "editMessageText", {
            chat_id: env.SUPERGROUP_ID,
            message_id: messageId,
            text,
            parse_mode: "Markdown"
        });
        if (edited.ok) return;

        Logger.warn('cleanup_report_edit_failed', {
            threadId,
            messageId,
            errorDescription: edited.description
        });
    }

    await tgCall(env, "sendMessage", withMessageThreadId({
        chat_id: env.SUPERGROUP_ID,
        text,
        parse_mode: "Markdown"
    }, threadId));
}

async function handleScheduledCleanup(env, cron, scheduledTime) {
    const cursor = await env.DB.prepare("SELECT value FROM runtime_locks WHERE key = 'cleanup_cursor'").first();
    const date = new Date(scheduledTime);
    if (!cursor && !(date.getUTCDate() === 1 && date.getUTCHours() === 3)) return;
    const lockAcquired = await acquireCleanupLock(env);
    if (!lockAcquired) {
        Logger.warn('scheduled_cleanup_skipped_locked', { cron });
        return;
    }

    try {
        const summary = await runCleanup(env, { reason: "scheduled_cleanup" });
        Logger.info('scheduled_cleanup_completed', {
            cron,
            cleanedCount: summary.cleanedCount,
            errorCount: summary.errorCount,
            totalUsers: summary.scannedCount
        });
    } catch (e) {
        Logger.error('scheduled_cleanup_failed', e, { cron });
    } finally {
        await releaseCleanupLock(env, lockAcquired);
    }
}

async function acquireCleanupLock(env) {
    return await acquireLock(env.DB, "cleanup", CONFIG.CLEANUP_LOCK_TTL_SECONDS);
}

async function releaseCleanupLock(env, token) {
    await releaseLock(env.DB, "cleanup", token);
}

async function runCleanup(env, { reason } = {}) {
    let cleanedCount = 0;
    let errorCount = 0;
    const cleanedUsers = [];
    const cleanupErrors = [];

    const saved = await env.DB.prepare("SELECT value FROM runtime_locks WHERE key = 'cleanup_cursor'").first();
    let cursor = Number(saved?.value || 0);
    const users = await listTopicUsers(env.DB, cursor);
    const scannedCount = users.length;

    for (let i = 0; i < users.length; i += CONFIG.CLEANUP_BATCH_SIZE) {
        const batch = users.slice(i, i + CONFIG.CLEANUP_BATCH_SIZE);

        const results = await Promise.allSettled(
            batch.map(async (rec) => {
                if (!rec || !rec.thread_id) return null;

                const userId = rec.userId;
                const topicThreadId = rec.thread_id;

                const probe = await probeForumThread(env, topicThreadId, {
                    userId,
                    reason: reason || "cleanup_check",
                    mode: "edit",
                    topicTitle: rec.title
                });

                if (probe.status === "missing") {
                    await cleanupDeletedTopicUserState(env, {
                        userId,
                        threadId: topicThreadId
                    });

                    return {
                        userId,
                        threadId: topicThreadId,
                        title: rec.title || "未知"
                    };
                } else if (probe.status === "unknown_error") {
                    Logger.warn('cleanup_probe_failed_unknown', {
                        userId,
                        threadId: topicThreadId,
                        errorDescription: probe.description
                    });
                    return {
                        error: true,
                        userId,
                        threadId: topicThreadId,
                        description: probe.description || "unknown error"
                    };
                }

                return null;
            })
        );

        results.forEach(result => {
            if (result.status === 'fulfilled' && result.value?.error) {
                errorCount++;
                cleanupErrors.push(result.value);
            } else if (result.status === 'fulfilled' && result.value) {
                cleanedCount++;
                cleanedUsers.push(result.value);
                Logger.info('cleanup_user', {
                    userId: result.value.userId,
                    threadId: result.value.threadId
                });
            } else if (result.status === 'rejected') {
                errorCount++;
                Logger.error('cleanup_batch_error', result.reason);
            }
        });

        if (i + CONFIG.CLEANUP_BATCH_SIZE < users.length) {
            await new Promise(r => setTimeout(r, 600));
        }
    }

    cursor = users.length === 20 ? users.at(-1).userId : 0;
    if (cursor) {
        await env.DB.prepare(`INSERT INTO runtime_locks (key, value, expires_at)
            VALUES ('cleanup_cursor', ?, unixepoch() + 31536000)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at`)
            .bind(String(cursor)).run();
    } else {
        await env.DB.prepare("DELETE FROM runtime_locks WHERE key = 'cleanup_cursor'").run();
    }

    return { scannedCount, cleanedCount, errorCount, cleanedUsers, cleanupErrors, hasMore: !!cursor };
}

function formatCleanupReport({ scannedCount, cleanedCount, errorCount, cleanedUsers, cleanupErrors, hasMore }) {
    let reportText = `✅ **清理完成**\n\n`;
    reportText += `📊 **统计信息**\n`;
    reportText += `- 扫描用户数: ${scannedCount}\n`;
    reportText += `- 已清理用户数: ${cleanedCount}\n`;
    reportText += `- 错误数: ${errorCount}\n\n`;

    if (cleanedCount > 0) {
        reportText += `🗑️ **已清理的用户** (话题已删除):\n`;
        for (const user of cleanedUsers.slice(0, CONFIG.MAX_CLEANUP_DISPLAY)) {
            reportText += `- UID: \`${user.userId}\` | 话题: ${user.title}\n`;
        }
        if (cleanedUsers.length > CONFIG.MAX_CLEANUP_DISPLAY) {
            reportText += `\n...(还有 ${cleanedUsers.length - CONFIG.MAX_CLEANUP_DISPLAY} 个用户)\n`;
        }
        reportText += `\n💡 这些用户下次发消息时将重新进行人机验证并创建新话题。`;
    } else {
        reportText += `✨ 没有发现需要清理的用户记录。`;
    }

    if (cleanupErrors.length > 0) {
        reportText += `\n\n⚠️ **探测异常**\n`;
        for (const error of cleanupErrors.slice(0, 5)) {
            reportText += `- UID: \`${error.userId}\` | ${error.description}\n`;
        }
        if (cleanupErrors.length > 5) {
            reportText += `\n...(还有 ${cleanupErrors.length - 5} 个异常)\n`;
        }
    }

    if (hasMore) reportText += "\n\n还有用户待扫描，定时任务将继续处理，也可再次执行 /cleanup。";
    return reportText;
}

// ---------------- 其他辅助函数 ----------------

// 为话题建立 thread->user 映射，避免管理员命令时全量反查
async function createTopic(from, env, userId) {
    const title = buildTopicTitle(from);
    if (!env.SUPERGROUP_ID.toString().startsWith("-100")) throw new Error("SUPERGROUP_ID必须以-100开头");
    const res = await tgCall(env, "createForumTopic", { chat_id: env.SUPERGROUP_ID, name: title });
    if (!res.ok) throw new Error(`创建话题失败: ${res.description}`);
    const rec = { thread_id: res.result.message_thread_id, title, closed: false };
    await saveUser(env.DB, userId, { thread_id: rec.thread_id, title: rec.title, closed: rec.closed ? 1 : 0 });
    return rec;
}

// 【修复 #2】更新话题状态 - 修复异步操作未等待
async function updateThreadStatus(threadId, isClosed, env) {
    await env.DB.prepare("UPDATE users SET closed = ?, updated_at = unixepoch() WHERE thread_id = ?")
        .bind(isClosed ? 1 : 0, threadId).run();
}

function buildUserProfileUrl(userId, title) {
    const match = /(?:^|\s)@([A-Za-z0-9_]+)\s*$/.exec(title || "");
    return match ? `https://t.me/${match[1]}` : `tg://user?id=${userId}`;
}

// 改进的话题标题构建（清理特殊字符）
function buildTopicTitle(from) {
  const firstName = (from.first_name || "").trim().substring(0, CONFIG.MAX_NAME_LENGTH);
  const lastName = (from.last_name || "").trim().substring(0, CONFIG.MAX_NAME_LENGTH);

  // 清理 username
  let username = "";
  if (from.username) {
      username = from.username
          .replace(/[^\w]/g, '')  // 只保留字母数字下划线
          .substring(0, 20);
  }

  // 移除控制字符和换行符
  const cleanName = (firstName + " " + lastName)
      .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  const name = cleanName || "User";
  const usernameStr = username ? ` @${username}` : "";

  // Telegram 话题标题最大长度为 128 字符
  const title = (name + usernameStr).substring(0, CONFIG.MAX_TITLE_LENGTH);

  return title;
}

// 改进的 Telegram API 调用（添加超时和 HTTPS 强制）
async function tgCall(env, method, body, timeout = CONFIG.API_TIMEOUT_MS) {
  let base = env.API_BASE || "https://api.telegram.org";

  // 【修复 #20】强制 HTTPS
  if (base.startsWith("http://")) {
      Logger.warn('api_http_upgraded', { originalBase: base });
      base = base.replace("http://", "https://");
  }

  // 验证 URL 格式
  try {
      new URL(`${base}/test`);
  } catch (e) {
      Logger.error('api_base_invalid', e, { base });
      base = "https://api.telegram.org";
  }

  // 【修复 #13】添加超时控制
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
      const resp = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!resp.ok && resp.status >= 500) {
          Logger.warn('telegram_api_server_error', {
              method,
              status: resp.status
          });
      }

      const result = await resp.json();

      // 记录速率限制
      if (!result.ok && result.description && result.description.includes('Too Many Requests')) {
          const retryAfter = result.parameters?.retry_after || 5;
          Logger.warn('telegram_api_rate_limit', {
              method,
              retryAfter
          });
      }

      return result;
  } catch (e) {
      clearTimeout(timeoutId);

      if (e.name === 'AbortError') {
          Logger.error('telegram_api_timeout', e, { method, timeout });
          return { ok: false, description: 'Request timeout' };
      }

      Logger.error('telegram_api_failed', e, { method });
      throw e;
  }
}

async function handleMediaGroup(msg, env, ctx, { direction, targetChat, threadId }) {
    const groupId = msg.media_group_id;
    const key = `${direction}:${msg.chat.id}:${groupId}`;
    const item = extractMedia(msg);
    if (!item) {
        await tgCall(env, "copyMessage", withMessageThreadId({
            chat_id: targetChat,
            from_chat_id: msg.chat.id,
            message_id: msg.message_id
        }, threadId));
        return;
    }
    const ts = await appendMediaGroup(env.DB, key, {
        direction, targetChat, threadId,
        item: { ...item, msg_id: msg.message_id, userId: direction === "p2t" ? msg.chat.id : targetChat,
            sourceThreadId: direction === "p2t" ? threadId : msg.message_thread_id }
    }, CONFIG.MEDIA_GROUP_EXPIRE_SECONDS);
    ctx.waitUntil(delaySend(env, key, ts));
}

// 【修复 #15, #19】改进的媒体提取（支持更多类型，不修改原数组）
function extractMedia(msg) {
    // 图片
    if (msg.photo && msg.photo.length > 0) {
        const highestResolution = msg.photo[msg.photo.length - 1];  // 不使用 pop()
        return {
            type: "photo",
            id: highestResolution.file_id,
            cap: msg.caption || ""
        };
    }

    // 视频
    if (msg.video) {
        return {
            type: "video",
            id: msg.video.file_id,
            cap: msg.caption || ""
        };
    }

    // 文档
    if (msg.document) {
        return {
            type: "document",
            id: msg.document.file_id,
            cap: msg.caption || ""
        };
    }

    // 音频
    if (msg.audio) {
        return {
            type: "audio",
            id: msg.audio.file_id,
            cap: msg.caption || ""
        };
    }

    // 动图
    if (msg.animation) {
        return {
            type: "animation",
            id: msg.animation.file_id,
            cap: msg.caption || ""
        };
    }

    // 语音和视频消息不支持 media group
    return null;
}

// 【修复 #12, #28】改进媒体组延迟发送
async function delaySend(env, key, ts) {
    await new Promise(r => setTimeout(r, CONFIG.MEDIA_GROUP_DELAY_MS));

    const rec = await getMediaGroup(env.DB, key);

    if (rec && rec.last_ts === ts) {
        // 验证媒体数组
        if (!rec.items || rec.items.length === 0) {
            Logger.warn('media_group_empty', { key });
            await deleteMediaGroup(env.DB, key, ts);
            return;
        }

        rec.items.sort((a, b) => a.msg_id - b.msg_id);
        const media = rec.items.map((it, i) => {
            if (!it.type || !it.id) {
                Logger.warn('media_group_invalid_item', { key, item: it });
                return null;
            }
            // 【修复 #28】限制 caption 长度
            const caption = i === 0 ? (it.cap || "").substring(0, 1024) : "";
            return { 
                type: it.type,
                media: it.id,
                caption
            };
        }).filter(Boolean);  // 过滤掉无效项

        if (media.length > 0) {
            try {
                const result = await tgCall(env, "sendMediaGroup", withMessageThreadId({
                    chat_id: rec.targetChat,
                    media
                }, rec.threadId));

                if (!result.ok) {
                    Logger.error('media_group_send_failed', result.description, {
                        key,
                        mediaCount: media.length
                    });
                } else {
                    for (let i = 0; i < result.result.length; i++) {
                        const item = rec.items[i];
                        const delivered = result.result[i];
                        await rememberMessageMapping(env, {
                            direction: rec.direction,
                            userId: item.userId,
                            privateMessageId: rec.direction === "p2t" ? item.msg_id : delivered.message_id,
                            threadId: item.sourceThreadId,
                            topicMessageId: rec.direction === "p2t" ? delivered.message_id : item.msg_id,
                            privateReactionMessageId: rec.direction === "p2t" ? rec.items[0].msg_id : result.result[0].message_id,
                            topicReactionMessageId: rec.direction === "p2t" ? result.result[0].message_id : rec.items[0].msg_id,
                            isText: false
                        });
                    }
                    Logger.info('media_group_sent', {
                        key,
                        mediaCount: media.length,
                        targetChat: rec.targetChat
                    });
                }
            } catch (e) {
                Logger.error('media_group_send_exception', e, { key });
            }
        }

        await deleteMediaGroup(env.DB, key, ts);
    }
}

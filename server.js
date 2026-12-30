const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const mongoose = require('mongoose');

const VERSION = '1.5.5';
const PORT = parseInt(process.env.PORT, 10) || 3000;
const DB_FILE = path.join(__dirname, 'db.json');
const MONGODB_URI = process.env.MONGODB_URI;
const SERVER_PIN = process.env.SERVER_PIN;

const CONTENT_THRESHOLD = 200;
const MAX_CONTENT_CHARS = 14 * 1024 * 1024;    // Safe headroom under MongoDB's 16MB BSON doc limit
const PULL_RESPONSE_BUDGET_CHARS = 2.5 * 1024 * 1024; // ~2.5MB max serialized payload per pull page
const BOGUS_PLACEHOLDER = 'Content missing. Usage: Delete this item.';

const app = express();
let mongoReady = false;

// --- GZIP COMPRESSION HELPER (Zero extra dependencies) ---
function sendCompressedJson(req, res, payload) {
    const jsonStr = JSON.stringify(payload);
    const acceptEncoding = req.headers['accept-encoding'] || '';

    if (jsonStr.length > 1024 && acceptEncoding.includes('gzip')) {
        zlib.gzip(Buffer.from(jsonStr, 'utf8'), (err, compressed) => {
            if (err) {
                res.type('application/json').send(jsonStr);
                return;
            }
            res.setHeader('Content-Encoding', 'gzip');
            res.setHeader('Vary', 'Accept-Encoding');
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.send(compressed);
        });
    } else {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.send(jsonStr);
    }
}

// --- LOGGING ---
app.use((req, res, next) => {
    console.log(`[REQ] ${req.method} ${req.url} (${req.get('Content-Length') || 0}B)`);
    next();
});

// --- CORS (Includes x-auth-pin for browser preflight!) ---
const corsOptions = {
    origin: '*',
    methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Content-Length', 'X-Requested-With', 'x-auth-pin']
};
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// Safe body limit (50MB prevents OOM DoS on 512MB Render containers while easily handling sync batches)
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// --- MONGODB SCHEMA ---
// Top-level `updatedAt` stores the monotonic server clock at write time (eliminates cross-device clock skew).
// `data.updatedAt` stores the logical edit timestamp (used for Last-Write-Wins conflict resolution).
const ArticleSchema = new mongoose.Schema({
    id: { type: String, required: true },
    namespace: { type: String, required: true },
    updatedAt: { type: Number, default: 0 },
    data: { type: Object }
}, { strict: false });

ArticleSchema.index({ namespace: 1, id: 1 }, { unique: true });
ArticleSchema.index({ namespace: 1, updatedAt: 1, id: 1 });

const Article = mongoose.model('Article', ArticleSchema);

// Namespace-level metadata (e.g. folder display aliases)
const NamespaceMetaSchema = new mongoose.Schema({
    namespace: { type: String, required: true, unique: true },
    aliases: { type: Object, default: {} },
    aliasesUpdatedAt: { type: Number, default: 0 }
}, { strict: false });

const NamespaceMeta = mongoose.model('NamespaceMeta', NamespaceMetaSchema);

// --- LOCAL FILE STORAGE (O(1) Map Index + Debounced Atomic Writes) ---
let db = { articles: [] };
// namespace -> Map<id, { serverUpdatedAt: number, data: object }>
const localIndex = new Map();
// namespace -> { aliases: Object, aliasesUpdatedAt: number }
const localMeta = new Map();
let saveTimer = null;
let saveInFlight = false;
let savePending = false;

function buildLocalIndex() {
    localIndex.clear();
    localMeta.clear();
    if (db.__meta__ && typeof db.__meta__ === 'object') {
        for (const [ns, meta] of Object.entries(db.__meta__)) {
            if (meta && typeof meta === 'object') {
                localMeta.set(ns, {
                    aliases: (meta.aliases && typeof meta.aliases === 'object') ? { ...meta.aliases } : {},
                    aliasesUpdatedAt: Number(meta.aliasesUpdatedAt || 0)
                });
            }
        }
    }
    for (const [ns, list] of Object.entries(db)) {
        if (ns === '__meta__' || !Array.isArray(list)) continue;
        const map = new Map();
        for (let i = 0; i < list.length; i++) {
            const item = list[i];
            if (item && item.id !== undefined) {
                const id = String(item.id);
                const serverUpdatedAt = Number(item._serverUpdatedAt || item.updatedAt || item.savedAt || 0);
                map.set(id, { serverUpdatedAt, data: item });
            }
        }
        localIndex.set(ns, map);
    }
}

function getLocalNamespaceMap(namespace) {
    let map = localIndex.get(namespace);
    if (!map) {
        map = new Map();
        localIndex.set(namespace, map);
    }
    return map;
}

function serializeLocalDb() {
    const out = {};
    for (const [ns, map] of localIndex.entries()) {
        const arr = [];
        for (const rec of map.values()) {
            arr.push(rec.data);
        }
        out[ns] = arr;
    }
    if (localMeta.size > 0) {
        out.__meta__ = {};
        for (const [ns, meta] of localMeta.entries()) {
            out.__meta__[ns] = meta;
        }
    }
    return JSON.stringify(out);
}

async function flushLocalDbAsync() {
    if (saveInFlight) {
        savePending = true;
        return;
    }
    saveInFlight = true;
    savePending = false;
    const tmpFile = DB_FILE + '.tmp';
    try {
        await fs.promises.writeFile(tmpFile, serializeLocalDb(), 'utf8');
        await fs.promises.rename(tmpFile, DB_FILE);
    } catch (err) {
        console.error('[LocalDB] Atomic save failed:', err);
    } finally {
        saveInFlight = false;
        if (savePending) {
            setImmediate(flushLocalDbAsync);
        }
    }
}

function scheduleLocalSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
        saveTimer = null;
        flushLocalDbAsync();
    }, 300);
}

function flushLocalDbSync() {
    if (MONGODB_URI) return;
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    try {
        const tmpFile = DB_FILE + '.tmp';
        fs.writeFileSync(tmpFile, serializeLocalDb(), 'utf8');
        fs.renameSync(tmpFile, DB_FILE);
    } catch (err) {
        console.error('[LocalDB] Shutdown flush failed:', err);
    }
}

if (!MONGODB_URI) {
    if (fs.existsSync(DB_FILE)) {
        try {
            db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
            buildLocalIndex();
            console.log(`[LocalDB] Loaded ${DB_FILE}`);
        } catch (e) {
            console.error('[LocalDB] Failed to load DB, starting fresh:', e.message);
            db = { articles: [] };
            buildLocalIndex();
        }
    } else {
        buildLocalIndex();
    }
}

// --- MIDDLEWARE: AUTH & DB READINESS ---
function timingSafeEqualStr(a, b) {
    const bufA = Buffer.from(String(a || ''), 'utf8');
    const bufB = Buffer.from(String(b || ''), 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
}

const validateApiPin = (req, res, next) => {
    if (!SERVER_PIN) return next();
    const clientPin = req.headers['x-auth-pin'];
    if (clientPin && timingSafeEqualStr(clientPin, SERVER_PIN)) {
        return next();
    }
    console.log(`[AUTH] Blocked request from ${req.ip} - Invalid/Missing PIN`);
    return res.status(401).json({ error: 'Unauthorized: Invalid Server PIN' });
};

const requireDbReady = (req, res, next) => {
    if (MONGODB_URI && !mongoReady) {
        return res.status(503).json({ error: 'Database connecting, please retry shortly.' });
    }
    next();
};

// --- SHARED MERGE / CONTENT-PROTECTION HELPER ---
function normalizeIncomingItem(raw) {
    if (!raw || raw.id === undefined || raw.id === null) return null;
    const item = { ...raw, id: String(raw.id) };
    delete item._syncedUpdatedAt;
    if (item.content === BOGUS_PLACEHOLDER) {
        item.content = '';
    }
    if (typeof item.content === 'string' && item.content.length > MAX_CONTENT_CHARS) {
        item.content = '<!-- Content truncated on server (>14MB) -->\n' +
            item.content.substring(0, MAX_CONTENT_CHARS) + '\n\n...[Truncated]';
    }
    return item;
}

function hasEmbeddedImages(html) {
    if (typeof html !== 'string' || !html) return false;
    return html.includes('data:image/') ||
        html.includes('data:binary/octet-stream;base64,') ||
        html.includes('data:application/octet-stream;base64,');
}

/**
 * Merges an incoming client item against an existing server record.
 * - Uses logical `data.updatedAt` for LWW conflict resolution.
 * - Assigns monotonic `serverUpdatedAt = Date.now()` on every accepted write so cross-device
 *   clock skew never causes missed pulls.
 */
function resolveArticleMerge(existingData, rawIncoming, serverNow) {
    const incoming = normalizeIncomingItem(rawIncoming);
    if (!incoming) return { action: 'skip' };

    const incomingTs = Number(incoming.updatedAt || incoming.savedAt || serverNow);
    const incomingContent = typeof incoming.content === 'string' ? incoming.content : '';

    if (!existingData) {
        incoming.updatedAt = incomingTs;
        if (incoming.deleted) incoming.content = '';
        return {
            action: 'upsert',
            mergedItem: incoming,
            serverUpdatedAt: serverNow,
            healed: false,
            protectedContent: false
        };
    }

    const existingTs = Number(existingData.updatedAt || existingData.savedAt || 0);
    const existingContent = typeof existingData.content === 'string' ? existingData.content : '';
    const existingContentTs = Number(existingData.contentUpdatedAt || 0);
    const incomingContentTs = Number(incoming.contentUpdatedAt || 0);

    const serverComplete = existingContent.length >= CONTENT_THRESHOLD;
    const clientComplete = incomingContent.length >= CONTENT_THRESHOLD;
    const serverHasImages = hasEmbeddedImages(existingContent);
    const clientHasImages = hasEmbeddedImages(incomingContent);

    // 1. Content Healing:
    //    (a) server has incomplete content, client brings full content; OR
    //    (b) server lacks embedded images while client has embedded images (and server wasn't explicitly compressed/edited later)
    if (!incoming.deleted && (
        (!serverComplete && clientComplete) ||
        (!serverHasImages && clientHasImages && (existingContentTs === 0 || incomingContentTs >= existingContentTs))
    )) {
        const healedTs = Math.max(incomingTs, existingTs + 1, serverNow);
        const merged = {
            ...existingData,
            ...incoming,
            content: incomingContent,
            contentUpdatedAt: Math.max(incomingContentTs, existingContentTs),
            updatedAt: healedTs
        };
        return {
            action: 'upsert',
            mergedItem: merged,
            serverUpdatedAt: serverNow,
            healed: true,
            protectedContent: false
        };
    }

    // 2. Reject stale writes (older client timestamp must not overwrite newer server edits)
    if (incomingTs < existingTs) {
        return { action: 'skip' };
    }

    // 2b. Skip identical no-op writes when updatedAt matches (prevents WiredTiger MVCC
    //     storage bloat and cascading re-pulls across devices)
    if (incomingTs === existingTs) {
        const sameMeta =
            (existingData.folder || '') === (incoming.folder || '') &&
            Boolean(existingData.deleted) === Boolean(incoming.deleted) &&
            Boolean(existingData.starred) === Boolean(incoming.starred) &&
            Boolean(existingData.archived) === Boolean(incoming.archived) &&
            (existingData.title || '') === (incoming.title || '') &&
            (existingData.archiveLink || '') === (incoming.archiveLink || '') &&
            Number(existingData.contentUpdatedAt || 0) === incomingContentTs;
        const sameContent =
            existingContent.length === incomingContent.length &&
            existingContent === incomingContent;
        if (sameMeta && (sameContent || (serverComplete && !clientComplete))) {
            return { action: 'skip' };
        }
    }

    // 3. Content & Image Protection:
    //    (a) server has complete content while client pushed metadata-only/short content; OR
    //    (b) server has embedded images while client pushed image-stripped HTML without a newer explicit contentUpdatedAt
    if (!incoming.deleted && (
        (serverComplete && !clientComplete) ||
        (serverComplete && serverHasImages && !clientHasImages && incomingContentTs <= existingContentTs)
    )) {
        const merged = {
            ...existingData,
            ...incoming,
            content: existingContent,
            contentUpdatedAt: existingContentTs || incomingContentTs,
            updatedAt: incomingTs
        };
        return {
            action: 'upsert',
            mergedItem: merged,
            serverUpdatedAt: serverNow,
            healed: false,
            protectedContent: true
        };
    }

    // 4. Standard update (newer/equal timestamp, or deletion tombstone)
    const merged = { ...existingData, ...incoming, updatedAt: incomingTs };
    if (merged.deleted) {
        merged.content = '';
    }
    return {
        action: 'upsert',
        mergedItem: merged,
        serverUpdatedAt: serverNow,
        healed: false,
        protectedContent: false
    };
}

// Merge incoming folderAliases with server namespace metadata
async function syncNamespaceAliases(namespace, incomingAliases) {
    let existing = { aliases: {}, aliasesUpdatedAt: 0 };

    if (mongoReady) {
        const doc = await NamespaceMeta.findOne({ namespace }, { aliases: 1, aliasesUpdatedAt: 1, _id: 0 }).lean();
        if (doc) {
            existing = {
                aliases: (doc.aliases && typeof doc.aliases === 'object') ? { ...doc.aliases } : {},
                aliasesUpdatedAt: Number(doc.aliasesUpdatedAt || 0)
            };
        }
    } else {
        const rec = localMeta.get(namespace);
        if (rec) {
            existing = { aliases: { ...rec.aliases }, aliasesUpdatedAt: rec.aliasesUpdatedAt };
        }
    }

    if (incomingAliases && typeof incomingAliases === 'object') {
        const inMap = (incomingAliases.map && typeof incomingAliases.map === 'object')
            ? incomingAliases.map
            : incomingAliases;
        const inTs = Number(incomingAliases.updatedAt || 0);
        const inKeys = Object.keys(inMap).filter(k => typeof inMap[k] === 'string' && inMap[k].trim());

        if (inKeys.length > 0) {
            let changed = false;
            const mergedMap = { ...existing.aliases };

            if (inTs >= existing.aliasesUpdatedAt) {
                // Newer alias map: merge keys, letting incoming overwrite conflicts
                for (const k of inKeys) {
                    if (mergedMap[k] !== inMap[k]) {
                        mergedMap[k] = inMap[k];
                        changed = true;
                    }
                }
            } else {
                // Older alias map: only fill keys missing on server
                for (const k of inKeys) {
                    if (!mergedMap[k]) {
                        mergedMap[k] = inMap[k];
                        changed = true;
                    }
                }
            }

            if (changed) {
                const newTs = Math.max(existing.aliasesUpdatedAt, inTs, Date.now());
                existing = { aliases: mergedMap, aliasesUpdatedAt: newTs };
                if (mongoReady) {
                    await NamespaceMeta.updateOne(
                        { namespace },
                        { $set: { aliases: mergedMap, aliasesUpdatedAt: newTs } },
                        { upsert: true }
                    );
                } else {
                    localMeta.set(namespace, existing);
                    scheduleLocalSave();
                }
            }
        }
    }

    return { map: existing.aliases, updatedAt: existing.aliasesUpdatedAt };
}

// Helper to apply byte budget to a candidate list of docs ({ id, updatedAt, data })
function applyByteBudget(candidateDocs, limit) {
    const selected = [];
    let approxChars = 0;
    let truncatedByBudget = false;

    const maxItems = Math.min(candidateDocs.length, limit);
    for (let i = 0; i < maxItems; i++) {
        const doc = candidateDocs[i];
        const data = doc.data || {};
        const itemChars = (typeof data.content === 'string' ? data.content.length : 0) + 1024;
        if (selected.length > 0 && approxChars + itemChars > PULL_RESPONSE_BUDGET_CHARS) {
            truncatedByBudget = true;
            break;
        }
        selected.push(doc);
        approxChars += itemChars;
    }

    const hasMore = truncatedByBudget || candidateDocs.length > selected.length;
    const lastDoc = selected.length > 0 ? selected[selected.length - 1] : null;
    const nextCursor = (hasMore && lastDoc)
        ? { updatedAt: Number(lastDoc.updatedAt || 0), id: String(lastDoc.id) }
        : null;

    return {
        updatesForClient: selected.map(d => d.data),
        hasMore,
        nextCursor
    };
}

// --- SYNC ENDPOINT ---
app.post('/api/sync/:namespace', requireDbReady, validateApiPin, async (req, res) => {
    try {
        const { namespace } = req.params;
        const changes = Array.isArray(req.body.changes) ? req.body.changes : [];
        const lastSync = parseInt(req.body.lastSync, 10) || 0;
        const cursor = req.body.cursor && typeof req.body.cursor === 'object' ? req.body.cursor : null;

        // Honor limit === 0 so push-only batches do NOT wastefully pull & transmit articles
        const rawLimit = req.body.limit;
        const isPushOnly = rawLimit === 0 || rawLimit === '0';

        let limit = 25;
        if (!isPushOnly && rawLimit !== undefined && !isNaN(parseInt(rawLimit, 10))) {
            limit = Math.min(50, Math.max(1, parseInt(rawLimit, 10)));
        }
        const page = Math.max(0, parseInt(req.body.page, 10) || 0);

        const serverNow = Date.now();

        // 1. PROCESS INCOMING CHANGES (PUSH)
        let healedCount = 0;
        let protectedCount = 0;
        let skippedStale = 0;

        if (changes.length > 0) {
            if (mongoReady) {
                const incomingIds = changes
                    .map(item => (item && item.id !== undefined ? String(item.id) : null))
                    .filter(Boolean);
                const existingDocs = await Article.find(
                    { namespace, id: { $in: incomingIds } },
                    { id: 1, updatedAt: 1, data: 1 }
                ).lean();

                const existingMap = new Map();
                for (let i = 0; i < existingDocs.length; i++) {
                    existingMap.set(String(existingDocs[i].id), existingDocs[i].data);
                }

                const bulkOps = [];
                for (let i = 0; i < changes.length; i++) {
                    const existing = existingMap.get(String(changes[i]?.id));
                    const decision = resolveArticleMerge(existing, changes[i], serverNow);
                    if (decision.action === 'skip') {
                        skippedStale++;
                        continue;
                    }
                    if (decision.healed) healedCount++;
                    if (decision.protectedContent) protectedCount++;

                    existingMap.set(decision.mergedItem.id, decision.mergedItem);

                    bulkOps.push({
                        updateOne: {
                            filter: { namespace, id: decision.mergedItem.id },
                            update: {
                                $set: {
                                    updatedAt: decision.serverUpdatedAt,
                                    data: decision.mergedItem
                                }
                            },
                            upsert: true
                        }
                    });
                }

                if (bulkOps.length > 0) {
                    const result = await Article.bulkWrite(bulkOps, { ordered: false });
                    console.log(`[${namespace}] Push: ${bulkOps.length} ops (mod=${result.modifiedCount}, upserted=${result.upsertedCount}, healed=${healedCount}, protected=${protectedCount}, staleSkipped=${skippedStale})`);
                }
            } else {
                const nsMap = getLocalNamespaceMap(namespace);
                let dirty = false;

                for (let i = 0; i < changes.length; i++) {
                    const existingRec = nsMap.get(String(changes[i]?.id));
                    const decision = resolveArticleMerge(existingRec ? existingRec.data : null, changes[i], serverNow);
                    if (decision.action === 'skip') {
                        skippedStale++;
                        continue;
                    }
                    if (decision.healed) healedCount++;
                    if (decision.protectedContent) protectedCount++;

                    decision.mergedItem._serverUpdatedAt = decision.serverUpdatedAt;
                    nsMap.set(decision.mergedItem.id, {
                        serverUpdatedAt: decision.serverUpdatedAt,
                        data: decision.mergedItem
                    });
                    dirty = true;
                }

                if (dirty) {
                    scheduleLocalSave();
                    console.log(`[${namespace}] Local Push: ${changes.length} recv (healed=${healedCount}, protected=${protectedCount}, staleSkipped=${skippedStale})`);
                }
            }
        }

        // Process optional folderAliases sync
        const aliasesPayload = req.body.aliases ? await syncNamespaceAliases(namespace, req.body.aliases) : null;

        // Fast return for push-only requests (limit: 0)
        if (isPushOnly) {
            return sendCompressedJson(req, res, {
                changes: [],
                serverTime: Date.now(),
                hasMore: false,
                nextCursor: null,
                totalUpdates: 0,
                ...(aliasesPayload ? { aliases: aliasesPayload } : {})
            });
        }

        // 2. OUTGOING CHANGES (PULL — supports O(1) cursor pagination AND legacy page offset)
        let candidateDocs = [];
        let totalUpdates = 0;

        if (mongoReady) {
            let query;
            let skip = 0;
            if (cursor && cursor.updatedAt !== undefined && cursor.id !== undefined) {
                const cTs = Number(cursor.updatedAt);
                const cId = String(cursor.id);
                query = {
                    namespace,
                    $or: [
                        { updatedAt: { $gt: cTs } },
                        { updatedAt: cTs, id: { $gt: cId } }
                    ]
                };
            } else {
                query = { namespace, updatedAt: { $gte: lastSync } };
                skip = page * limit;
            }

            let cursorQuery = Article.find(query, { id: 1, updatedAt: 1, data: 1, _id: 0 })
                .sort({ updatedAt: 1, id: 1 });
            if (skip > 0) cursorQuery = cursorQuery.skip(skip);

            candidateDocs = await cursorQuery.limit(limit + 1).lean();
            totalUpdates = candidateDocs.length;
        } else {
            const nsMap = getLocalNamespaceMap(namespace);
            const all = [];
            for (const [id, rec] of nsMap.entries()) {
                const ts = rec.serverUpdatedAt || 0;
                if (cursor && cursor.updatedAt !== undefined && cursor.id !== undefined) {
                    const cTs = Number(cursor.updatedAt);
                    const cId = String(cursor.id);
                    if (ts > cTs || (ts === cTs && id > cId)) {
                        all.push({ id, updatedAt: ts, data: rec.data });
                    }
                } else if (ts >= lastSync) {
                    all.push({ id, updatedAt: ts, data: rec.data });
                }
            }
            all.sort((a, b) => a.updatedAt - b.updatedAt || (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));

            totalUpdates = all.length;
            const start = (cursor && cursor.id !== undefined) ? 0 : (page * limit);
            candidateDocs = all.slice(start, start + limit + 1);
        }

        const { updatesForClient, hasMore, nextCursor } = applyByteBudget(candidateDocs, limit);
        const syncedAliases = aliasesPayload || (!cursor && page === 0 ? await syncNamespaceAliases(namespace, null) : null);

        console.log(`[${namespace}] Pull: mode=${cursor ? 'cursor' : 'page:' + page} limit=${limit} sent=${updatesForClient.length} hasMore=${hasMore}`);

        return sendCompressedJson(req, res, {
            changes: updatesForClient,
            serverTime: Date.now(),
            hasMore,
            nextCursor,
            totalUpdates,
            ...(syncedAliases ? { aliases: syncedAliases } : {})
        });

    } catch (e) {
        console.error('[Sync] Error:', e);
        return res.status(500).json({ error: e.message });
    }
});

// --- SINGLE ARTICLE FETCH ---
app.get('/api/article/:namespace/:id', requireDbReady, validateApiPin, async (req, res) => {
    try {
        const { namespace, id } = req.params;
        let article = null;

        if (mongoReady) {
            const doc = await Article.findOne({ namespace, id: String(id) }, { data: 1, _id: 0 }).lean();
            if (doc) article = doc.data;
        } else {
            const rec = getLocalNamespaceMap(namespace).get(String(id));
            article = rec ? rec.data : null;
        }

        if (article) {
            return sendCompressedJson(req, res, { success: true, article });
        }
        return res.status(404).json({ success: false, error: 'Article not found' });
    } catch (e) {
        console.error('[Article Fetch] Error:', e);
        return res.status(500).json({ success: false, error: e.message });
    }
});

// --- STATS ENDPOINT (Server-side MongoDB aggregation -> zero HTML transferred into Node RAM!) ---
app.get('/api/stats/:namespace', requireDbReady, validateApiPin, async (req, res) => {
    try {
        const { namespace } = req.params;
        let total = 0;
        let incomplete = 0;
        let incompleteArticles = [];

        if (mongoReady) {
            const [agg] = await Article.aggregate([
                { $match: { namespace } },
                {
                    $project: {
                        _id: 0,
                        id: 1,
                        title: { $ifNull: ['$data.title', 'Untitled'] },
                        deleted: { $eq: ['$data.deleted', true] },
                        isLinkOnly: { $eq: ['$data.isLinkOnly', true] },
                        contentLength: {
                            $cond: [
                                { $eq: [{ $type: '$data.content' }, 'string'] },
                                { $strLenCP: '$data.content' },
                                0
                            ]
                        }
                    }
                },
                {
                    $facet: {
                        totalCount: [{ $match: { deleted: false } }, { $count: 'count' }],
                        incompleteCount: [
                            { $match: { deleted: false, isLinkOnly: false, contentLength: { $lt: CONTENT_THRESHOLD } } },
                            { $count: 'count' }
                        ],
                        incompleteSample: [
                            { $match: { deleted: false, isLinkOnly: false, contentLength: { $lt: CONTENT_THRESHOLD } } },
                            { $limit: 20 },
                            { $project: { id: 1, title: 1, contentLength: 1 } }
                        ]
                    }
                }
            ]);

            total = agg?.totalCount?.[0]?.count || 0;
            incomplete = agg?.incompleteCount?.[0]?.count || 0;
            incompleteArticles = agg?.incompleteSample || [];
        } else {
            const nsMap = getLocalNamespaceMap(namespace);
            for (const rec of nsMap.values()) {
                const article = rec.data;
                if (!article || article.deleted) continue;
                total++;
                if (article.isLinkOnly) continue;
                const content = typeof article.content === 'string' ? article.content : '';
                if (content.length < CONTENT_THRESHOLD) {
                    incomplete++;
                    if (incompleteArticles.length < 20) {
                        incompleteArticles.push({
                            id: article.id,
                            title: article.title || 'Untitled',
                            contentLength: content.length
                        });
                    }
                }
            }
        }

        console.log(`[${namespace}] Stats: total=${total}, incomplete=${incomplete}`);
        return sendCompressedJson(req, res, { namespace, total, incomplete, incompleteArticles });
    } catch (e) {
        console.error('[Stats] Error:', e);
        return res.status(500).json({ error: e.message });
    }
});

// --- RESET NAMESPACE ENDPOINT (Wipes server DB cleanly before re-seeding from clean backup) ---
app.post('/api/reset/:namespace', requireDbReady, validateApiPin, async (req, res) => {
    try {
        const { namespace } = req.params;
        if (!req.body || req.body.confirm !== 'RESET') {
            return res.status(400).json({ success: false, error: 'Missing confirm: "RESET"' });
        }

        let deletedArticles = 0;
        let droppedCollection = false;
        if (mongoReady) {
            const delRes = await Article.deleteMany({ namespace });
            deletedArticles = delRes.deletedCount || 0;
            await NamespaceMeta.deleteOne({ namespace });

            // Reclaim WiredTiger disk space on Atlas Free Tier (M0) by dropping empty collections
            // and recreating their indexes (deleteMany alone leaves storageSize allocated).
            const remainingArticles = await Article.countDocuments({});
            if (remainingArticles === 0) {
                try {
                    await Article.collection.drop();
                    droppedCollection = true;
                } catch (dropErr) {
                    if (dropErr && dropErr.code !== 26 && dropErr.codeName !== 'NamespaceNotFound') {
                        console.warn(`[${namespace}] Article collection drop warning:`, dropErr.message);
                    }
                }
                await Article.createIndexes();
            }

            const remainingMeta = await NamespaceMeta.countDocuments({});
            if (remainingMeta === 0) {
                try {
                    await NamespaceMeta.collection.drop();
                } catch (dropErr) {
                    if (dropErr && dropErr.code !== 26 && dropErr.codeName !== 'NamespaceNotFound') {
                        console.warn(`[${namespace}] NamespaceMeta collection drop warning:`, dropErr.message);
                    }
                }
                await NamespaceMeta.createIndexes();
            }
        } else {
            const nsMap = localIndex.get(namespace);
            deletedArticles = nsMap ? nsMap.size : 0;
            localIndex.delete(namespace);
            localMeta.delete(namespace);
            flushLocalDbSync();
        }

        console.log(`[${namespace}] RESET complete: deleted ${deletedArticles} articles and aliases (droppedCollection=${droppedCollection})`);
        return res.json({ success: true, namespace, deletedArticles, droppedCollection });
    } catch (e) {
        console.error('[Reset] Error:', e);
        return res.status(500).json({ success: false, error: e.message });
    }
});

// --- HEALTH / WAKE-UP ENDPOINT ---
app.get('/', (req, res) => {
    const mode = MONGODB_URI ? (mongoReady ? 'mongodb' : 'mongodb-connecting') : 'local';
    res.send(`ReadNext Sync Server v${VERSION} Running (${mode}).`);
});

// --- GRACEFUL SHUTDOWN ---
process.on('SIGINT', () => {
    flushLocalDbSync();
    process.exit(0);
});
process.on('SIGTERM', () => {
    flushLocalDbSync();
    process.exit(0);
});

// --- STARTUP (Await MongoDB connection before accepting traffic if MONGODB_URI is configured) ---
async function start() {
    if (MONGODB_URI) {
        try {
            await mongoose.connect(MONGODB_URI);
            mongoReady = true;
            console.log('[MongoDB] Connected to MongoDB Atlas');
        } catch (err) {
            console.error('[MongoDB] Initial connection failed:', err.message);
            mongoose.connection.on('connected', () => {
                mongoReady = true;
                console.log('[MongoDB] Reconnected');
            });
        }
        mongoose.connection.on('disconnected', () => {
            mongoReady = false;
            console.warn('[MongoDB] Disconnected');
        });
    } else {
        console.log('[LocalDB] No MONGODB_URI set. Using local file storage (db.json).');
    }

    app.listen(PORT, '0.0.0.0', () => {
        console.log(`ReadNext Server v${VERSION} running on http://0.0.0.0:${PORT}`);
        console.log(`Sync Endpoint: http://0.0.0.0:${PORT}/api/sync/:namespace`);
    });
}

start();

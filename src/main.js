import { Actor, log } from 'apify';
import { setTimeout as sleep } from 'node:timers/promises';
import { pushDataWithinLimit } from './charging.js';
import { CATEGORIES, LayoutError, SOURCE, dateIso, listRequest, parseDetails, parseList, sanitize } from './recalls.js';

const USER_AGENT = 'japan-product-recalls-actor/1.0';
const MAX_RETRIES = 3;
const MAX_SEEN = 20_000;
const MAX_PENDING = 10_000;
const MAX_FAILURES = 5;

class InputError extends Error {}

class RequestError extends Error {
    constructor(status, url) {
        super('HTTP ' + status + ' for ' + url);
        this.status = status;
    }
}

function readInput(input) {
    const {
        categories = [], keywords = [], dateFrom = '', fetchDetails = true, maxItems = 100,
        requestIntervalMs = 3000, onlyNew = false, stateKey = 'default',
    } = input;
    if (!Array.isArray(categories) || !categories.every((category) => CATEGORIES.includes(category))) {
        throw new InputError('categories must contain only supported product categories.');
    }
    if (!Array.isArray(keywords) || !keywords.every((keyword) => typeof keyword === 'string')) {
        throw new InputError('keywords must be a list of strings.');
    }
    if (dateFrom !== '' && (typeof dateFrom !== 'string' || dateIso(dateFrom) !== dateFrom)) {
        throw new InputError('dateFrom must be a valid YYYY-MM-DD date.');
    }
    if (typeof fetchDetails !== 'boolean' || typeof onlyNew !== 'boolean') {
        throw new InputError('fetchDetails and onlyNew must be booleans.');
    }
    if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 5000) {
        throw new InputError('maxItems must be an integer between 1 and 5000.');
    }
    if (!Number.isInteger(requestIntervalMs) || requestIntervalMs < 2000 || requestIntervalMs > 2_147_483_647) {
        throw new InputError('requestIntervalMs must be an integer between 2000 and 2147483647.');
    }
    if (typeof stateKey !== 'string' || !/^[a-zA-Z0-9_-]{1,50}$/.test(stateKey)) {
        throw new InputError('stateKey must contain 1 to 50 letters, digits, hyphens or underscores.');
    }
    return {
        categories: [...new Set(categories)], keywords: keywords.map((word) => word.trim()).filter(Boolean),
        dateFrom, fetchDetails, maxItems, requestIntervalMs, onlyNew, stateKey,
    };
}

function retryAfterMs(value) {
    if (!value) return 0;
    if (/^\d+$/u.test(value)) return Number(value) * 1000;
    return Math.max(0, Date.parse(value) - Date.now()) || 0;
}

function createFetcher(intervalMs) {
    let lastStarted = -Infinity;
    return async ({ url, method = 'GET', body }) => {
        for (let attempt = 0; ; attempt++) {
            const wait = Math.ceil(lastStarted + intervalMs - performance.now());
            if (wait > 0) await sleep(wait);
            lastStarted = performance.now();
            let failure;
            let retryAfter = 0;
            try {
                const response = await fetch(url, {
                    method, body, redirect: 'manual', headers: { 'User-Agent': USER_AGENT },
                    signal: AbortSignal.timeout(30_000),
                });
                if (response.ok) return await response.text();
                failure = new RequestError(response.status, url);
                retryAfter = retryAfterMs(response.headers.get('Retry-After'));
                await response.body?.cancel();
            } catch (err) {
                failure ??= new Error('Could not read ' + url + ': ' + sanitize(err.message));
            }

            const retryable = !(failure instanceof RequestError) || failure.status === 429
                || (failure.status >= 500 && failure.status <= 599);
            if (attempt === MAX_RETRIES || !retryable || retryAfter > 60_000) throw failure;
            const backoff = Math.max(retryAfter, 2000 * 2 ** attempt);
            log.warning('Request failed, will retry: ' + sanitize(failure.message));
            await sleep(backoff);
        }
    };
}

async function* scanLists(input, fetchText) {
    const categories = input.categories.length ? input.categories : [null];
    const lists = categories.map((category) => ({ category, request: listRequest(category), page: 1, lastDate: null }));
    while (lists.some((list) => list.request)) {
        const batch = [];
        for (const list of lists) {
            if (!list.request) continue;
            const { entries, next, page } = parseList(await fetchText(list.request), list.category);
            if (page !== list.page) throw new LayoutError('Recall list did not advance to the requested page.');
            for (const entry of entries) {
                if (list.lastDate && entry.registeredDate > list.lastDate) {
                    throw new LayoutError('Recall list is no longer sorted by descending registration date.');
                }
                list.lastDate = entry.registeredDate;
                batch.push(entry);
            }
            list.request = input.dateFrom && list.lastDate && list.lastDate < input.dateFrom ? null : next;
            list.page++;
        }
        yield batch;
    }
}

function matches(entry, input) {
    return (!input.categories.length || input.categories.includes(entry.category))
        && (!input.dateFrom || entry.registeredDate >= input.dateFrom)
        && (!input.keywords.length || input.keywords.some((keyword) => entry.title.includes(keyword)));
}

async function run(input) {
    const fetchText = createFetcher(input.requestIntervalMs);
    const store = input.onlyNew ? await Actor.openKeyValueStore('japan-product-recalls-state') : null;
    const seenKey = 'seen-' + input.stateKey;
    const pendingKey = 'pending-' + input.stateKey;
    const seen = new Set(store ? (await store.getValue(seenKey)) ?? [] : []);
    const pendingIn = store ? (await store.getValue(pendingKey)) ?? [] : [];
    const pending = new Map(pendingIn.filter((entry) => !seen.has(entry.recallId) && matches(entry, input))
        .map((entry) => [entry.recallId, entry]));
    const attempted = new Set();
    let pushed = 0;
    let failedDetails = 0;
    let chargeLimitReached = false;

    try {
        for await (const entries of scanLists(input, fetchText)) {
            for (const entry of entries) {
                if (seen.has(entry.recallId) || !matches(entry, input)) continue;
                const prior = pending.get(entry.recallId);
                pending.set(entry.recallId, prior ? { ...entry, failCount: prior.failCount } : entry);
            }

            const candidates = [...pending.values()].filter((entry) => !attempted.has(entry.recallId))
                .sort((a, b) => (a.failCount ?? 0) - (b.failCount ?? 0) || b.registeredDate.localeCompare(a.registeredDate));
            for (const entry of candidates) {
                if (pushed === input.maxItems) break;
                const { failCount, ...summary } = entry;
                attempted.add(entry.recallId);
                let details = {};
                if (input.fetchDetails) {
                    try {
                        details = parseDetails(await fetchText({ url: entry.url }), entry);
                    } catch (err) {
                        failedDetails++;
                        entry.failCount = (failCount ?? 0) + 1;
                        if (err.status !== 404) throw err;
                        log.warning('Recall detail unavailable: ' + sanitize(err.message));
                        continue;
                    }
                }

                const result = await pushDataWithinLimit(Actor, {
                    reason: null, hazard: null, severity: null, targetDetails: null, salesPeriod: null,
                    contactOrganization: null, companyNoticeUrl: null, attachments: [],
                    ...summary, ...details, source: SOURCE,
                });
                chargeLimitReached = result?.eventChargeLimitReached === true;
                if (chargeLimitReached) log.warning('Pay-per-event charge limit reached. Stopping dataset output.');
                if (chargeLimitReached && result.chargedCount === 0) break;
                seen.add(entry.recallId);
                pending.delete(entry.recallId);
                pushed++;
                if (chargeLimitReached) break;
            }
            if (chargeLimitReached || pushed === input.maxItems) break;
        }
    } finally {
        if (store) {
            // Save successful pushes first so a stale pending entry cannot emit a duplicate.
            await store.setValue(seenKey, [...seen].slice(-MAX_SEEN));
            const keep = [];
            for (const entry of pending.values()) {
                if ((entry.failCount ?? 0) >= MAX_FAILURES) {
                    log.warning('Giving up on recall ' + entry.recallId + ' after ' + MAX_FAILURES + ' failed runs.');
                } else {
                    keep.push(entry);
                }
            }
            if (keep.length > MAX_PENDING) log.warning('Reached the pending recall limit of ' + MAX_PENDING + '.');
            await store.setValue(pendingKey, keep.slice(0, MAX_PENDING));
        }
    }

    await Actor.setValue('RUN_SUMMARY', {
        pushed, failedDetails, pending: store ? pending.size : 0,
        ...(chargeLimitReached && { stopReason: 'spendingLimit' }),
    });
    if (!chargeLimitReached && !pushed && failedDetails) throw new Error('Every matching recall detail request failed.');
    log.info('Pushed ' + pushed + ' recalls' + (failedDetails ? ' (' + failedDetails + ' details unavailable)' : '') + '.');
}

try {
    await Actor.init();
    await run(readInput((await Actor.getInput()) ?? {}));
    await Actor.exit();
} catch (err) {
    const message = (err instanceof InputError ? 'Invalid input: ' : '') + sanitize(err.message);
    log.error(message);
    await Actor.exit({ exitCode: 1, statusMessage: message });
}

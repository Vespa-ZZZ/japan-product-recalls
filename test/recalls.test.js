import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Actor, log } from 'apify';
import { load } from 'cheerio';
import { CATEGORIES, LayoutError, dateIso, listRequest, parseDetails, parseList, sanitize } from '../src/recalls.js';

function fixture(name) {
    return readFileSync(new URL('./fixtures/' + name + '.html', import.meta.url), 'utf8');
}

test('uses the published list routes and preserves leading zeroes in recall IDs', () => {
    const $ = load(fixture('home'));
    const homeNav = $('#global_nav');
    assert.equal(homeNav.find('#screenkbn02').text(), '重要なお知らせ');
    assert.equal(homeNav.find('#screenkbn03').text(), '新規登録情報');
    assert.equal(homeNav.find('#screenkbn04').text(), '高齢者向け');
    assert.equal(homeNav.find('#screenkbn05').text(), 'こども向け');
    assert.equal(new URL(listRequest().url).pathname + new URL(listRequest().url).search,
        homeNav.find('#screenkbn03 a').attr('href'));
    for (const [index, category] of CATEGORIES.entries()) {
        assert.equal(new URL(listRequest(category).url).searchParams.get('category'), String(index + 1));
    }
    const { entries, page } = parseList(fixture('new-list'));
    assert.equal(entries.length, 15);
    assert.equal(page, 1);
    assert.deepEqual(entries[0], {
        recallId: '00000036165',
        url: 'https://www.recall.caa.go.jp/result/detail.php?rcl=00000036165&screenkbn=06',
        registeredDate: '2026-11-20',
        title: 'たかた「豆腐をとろとろにする鍋」 - 交換／回収',
        category: '食料品',
        company: 'たかた',
        product: '豆腐をとろとろにする鍋',
        recallType: '交換／回収',
    });
    assert.ok($('a[href*="rcl=00000036165"][href*="screenkbn=06"]').length);
});

test('reads the next page from the public form and validates the requested category', () => {
    const first = parseList(fixture('appliances-list'), '家電製品');
    assert.equal(first.entries.length, 15);
    assert.equal(first.next.method, 'POST');
    assert.deepEqual(Object.fromEntries(first.next.body), {
        search: '', viewCount: '15', screenkbn: '01', category: '2',
        viewCountdden: '15', portarorder: '2', actionorder: '0', pagingHidden: '1',
    });
    const second = parseList(fixture('appliances-list-page-2'), '家電製品');
    assert.equal(second.page, 2);
    assert.equal(second.entries[0].recallId, '00000035640');
    assert.equal(second.next.body.get('pagingHidden'), '2');
    assert.throws(() => parseList(fixture('appliances-list'), '食料品'), LayoutError);
});

test('stops on changed or token-bearing pagination and distinguishes an explicit zero-result page', () => {
    const html = fixture('appliances-list');
    assert.throws(() => parseList(html.replace('</form>', '<input name="token" value="changed"></form>')), LayoutError);
    assert.throws(() => parseList(html.replace('950件中', '合計')), LayoutError);
    assert.throws(() => parseList('<h1>Maintenance</h1>'), LayoutError);
    assert.throws(() => parseList(html.replace(/<td class="new_window">/u, '<td>')), LayoutError);
    assert.deepEqual(parseList('<div class="search_result"><div class="search_result_main"></div>'
        + '<div class="result_nav_box"><p>0件</p></div></div>'), { entries: [], page: 1, next: null });
});

test('extracts product, reason, dates and business contact from the detail page', () => {
    const appliance = parseList(fixture('appliances-list')).entries[0];
    const detail = parseDetails(fixture('appliance-detail'), appliance);
    assert.equal(detail.company, '株式会社SACDOTNET');
    assert.equal(detail.product, 'リチウム電池内蔵充電器\nAlphaLing W-07');
    assert.equal(detail.registeredDate, appliance.registeredDate);
    assert.equal(detail.contactOrganization, '株式会社SACDOTNET お問い合わせ窓口');
    assert.equal(detail.salesPeriod, '2021年1月26日～2024年6月4日');
    assert.match(detail.reason, /異常発熱/u);
    assert.match(detail.hazard, /出火/u);
    assert.match(detail.targetDetails, /製造番号/u);
    assert.equal(detail.companyNoticeUrl, null);
    const food = parseDetails(fixture('food-detail'), parseList(fixture('new-list')).entries[0]);
    assert.match(food.targetDetails, /JANコード：4904686900189/u);
    assert.equal(food.salesPeriod, '2026年9月17日から10月31日まで');
    assert.match(food.reason, /表示欠落[\s\S]*重篤な健康被害/u);
    assert.throws(() => parseDetails('<div class="detail_title"><h3>Notice</h3></div>', appliance), LayoutError);
});

test('filters personal contact data and emits company notice and attachment links', () => {
    const entry = parseList(fixture('appliances-list')).entries[0];
    const extra = '<li><span class="detail_cap">リコール理由</span><span class="detail_text">'
        + '出火の危険<br>担当者 仮名太郎<br>（03） 0000-0000<br>private@example.com</span></li>'
        + '<li><span class="detail_cap">事業者のお知らせ・案内</span><span class="detail_text">'
        + '<a href="https://example.com/recall">回収案内</a>'
        + '<a href="/notice.pdf">資料</a><a href="mailto:private@example.com">個人のメール</a>'
        + '<a href="https://example.com/other.pdf?name=private">個人情報付きURL</a></span></li>'
        + '<li><span class="detail_cap">重大度</span><span class="detail_text">重大</span></li>';
    const html = fixture('appliance-detail').replace(/<\/ul>\s*<\/div>\s*<\/body>/u, extra + '</ul></div></body>');
    const detail = parseDetails(html, entry);
    assert.equal(detail.reason, '出火の危険');
    assert.equal(detail.severity, '重大');
    assert.equal(detail.companyNoticeUrl, 'https://example.com/recall');
    assert.deepEqual(detail.attachments, ['https://www.recall.caa.go.jp/notice.pdf']);
    assert.doesNotMatch(JSON.stringify(detail), /仮名太郎|0000-0000|private/u);
});

test('validates calendar dates and sanitizes local paths in messages', () => {
    assert.equal(dateIso('2024年2月29日'), '2024-02-29');
    assert.equal(dateIso('2026/1/2'), '2026-01-02');
    assert.equal(dateIso('2026-02-29'), null);
    assert.equal(dateIso('2026-13-01'), null);
    assert.equal(sanitize('open ' + ['Z:', 'project', 'secret.txt'].join('\\')), 'open <path>');
    assert.equal(sanitize('open ' + ['', 'home', 'sample', 'secret'].join('/')), 'open <path>');
});

test('the actor follows the announced next page and stops at maxItems in listing-only mode', async (t) => {
    const records = [];
    const requests = [];
    let time = 0;
    t.mock.method(performance, 'now', () => { time += 3000; return time; });
    t.mock.method(Actor, 'init', async () => {});
    t.mock.method(Actor, 'getInput', async () => ({ categories: ['家電製品'], fetchDetails: false, maxItems: 16 }));
    t.mock.method(Actor, 'pushData', async (item) => records.push(item));
    t.mock.method(Actor, 'setValue', async () => {});
    t.mock.method(Actor, 'exit', async (options) => assert.equal(options?.exitCode, undefined));
    t.mock.method(log, 'info', () => {});
    t.mock.method(globalThis, 'fetch', async (url, { method, body }) => {
        requests.push({ url, method, page: body?.get('pagingHidden') });
        return new Response(fixture(method === 'POST' ? 'appliances-list-page-2' : 'appliances-list'));
    });
    await import('../src/main.js?pagination');
    assert.deepEqual(requests, [
        { url: listRequest('家電製品').url, method: 'GET', page: undefined },
        { url: 'https://www.recall.caa.go.jp/result/index.php', method: 'POST', page: '1' },
    ]);
    assert.equal(records.length, 16);
    assert.equal(records.at(-1).recallId, '00000035640');
    assert.ok(records.every((item) => item.category === '家電製品' && item.targetDetails === null));
});

test('monitoring retries pending details and records only successful dataset pushes', async (t) => {
    const values = new Map();
    const pushed = [];
    const exits = [];
    const input = { onlyNew: true, stateKey: 'test', dateFrom: '2026-11-20', maxItems: 2,
        keywords: ['豆腐', '土佐茶', 'SACDOTNET'] };
    let time = 0;
    let run = 1;
    const teaId = '00000036168';
    const fetched = [];
    t.mock.method(performance, 'now', () => { time += 3000; return time; });
    t.mock.method(Actor, 'init', async () => {});
    t.mock.method(Actor, 'getInput', async () => input);
    t.mock.method(Actor, 'exit', async (options) => exits.push(options?.exitCode ?? 0));
    t.mock.method(Actor, 'openKeyValueStore', async (name) => {
        assert.equal(name, 'japan-product-recalls-state');
        return { getValue: async (key) => values.get(key), setValue: async (key, value) => values.set(key, value) };
    });
    t.mock.method(Actor, 'setValue', async () => {});
    t.mock.method(Actor, 'pushData', async (item) => pushed.push(item));
    t.mock.method(log, 'warning', () => {});
    t.mock.method(log, 'info', () => {});
    t.mock.method(globalThis, 'fetch', async (address, options) => {
        assert.equal(options.headers['User-Agent'], 'japan-product-recalls-actor/1.0');
        const id = new URL(address).searchParams.get('rcl');
        fetched.push(id);
        if (!id) return new Response(fixture('new-list'));
        if (id === teaId && run === 1) return new Response(null, { status: 404 });
        return new Response(id === '00000036172' ? fixture('appliance-detail') : fixture('food-detail'));
    });

    await import('../src/main.js?first');
    assert.deepEqual(values.get('seen-test'), ['00000036165', '00000036172']);
    assert.equal(values.get('pending-test')[0].recallId, teaId);
    assert.equal(values.get('pending-test')[0].failCount, 1);
    run++;
    fetched.length = 0;
    await import('../src/main.js?second');
    assert.deepEqual(fetched, [null, teaId]);
    assert.deepEqual(values.get('seen-test'), ['00000036165', '00000036172', teaId]);
    assert.deepEqual(values.get('pending-test'), []);
    assert.deepEqual(exits, [0, 0]);
    assert.equal(pushed.length, 3);
    assert.ok(pushed.every((item) => item.source.includes('消費者庁リコール情報サイト')));
});

test('a successful write that reaches the charge limit leaves the rest pending', async (t) => {
    const values = new Map();
    const pushed = [];
    const exits = [];
    let limited = true;
    let fetches = 0;
    const warning = t.mock.method(log, 'warning', () => {});
    t.mock.method(log, 'info', () => {});
    t.mock.method(Actor, 'init', async () => {});
    t.mock.method(Actor, 'getInput', async () => ({
        onlyNew: true, fetchDetails: false, dateFrom: '2026-11-20', maxItems: 3,
        keywords: ['茶', 'SACDOTNET'],
    }));
    t.mock.method(Actor, 'exit', async (options) => exits.push(options?.exitCode ?? 0));
    t.mock.method(Actor, 'openKeyValueStore', async () => ({
        getValue: async (key) => structuredClone(values.get(key)),
        setValue: async (key, value) => values.set(key, structuredClone(value)),
    }));
    t.mock.method(Actor, 'setValue', async (key, value) => values.set(key, value));
    t.mock.method(Actor, 'pushData', async (record) => {
        pushed.push(record.recallId);
        return { eventChargeLimitReached: limited, chargedCount: limited ? 1 : 0 };
    });
    t.mock.method(globalThis, 'fetch', async () => {
        fetches++;
        return new Response(fixture('new-list'));
    });

    await import('../src/main.js?charge-limit');
    assert.equal(fetches, 1);
    assert.equal(pushed.length, 1);
    assert.equal(values.get('RUN_SUMMARY').pushed, 1);
    assert.deepEqual(values.get('seen-default'), pushed);
    const pending = values.get('pending-default').map((item) => item.recallId);
    assert.ok(pending.length > 0);
    assert.match(warning.mock.calls[0].arguments[0], /charge limit reached/i);

    limited = false;
    await import('../src/main.js?after-charge-limit');
    assert.deepEqual(exits, [0, 0]);
    assert.deepEqual(pushed.slice(1, pending.length + 1), pending);
    assert.equal(values.get('RUN_SUMMARY').pushed, pending.length);
    assert.deepEqual(values.get('pending-default'), []);
});

test('prechecks the dataset item budget and allows non-PPE output', async (t) => {
    for (const [isPayPerEvent, budget] of [[true, 1], [true, 0], [false, 0]]) {
        const configureActor = (actor, records) => {
            actor.getChargingManager = () => ({
                getPricingInfo: () => ({ isPayPerEvent }),
                calculateMaxEventChargeCountWithinLimit(event) {
                    assert.equal(event, 'apify-default-dataset-item');
                    return budget - records.length;
                },
            });
        };
        const rows = [];
        let summary;
        const actor = {};
        configureActor(actor, rows);
        t.mock.method(Actor, 'getChargingManager', actor.getChargingManager);
        t.mock.method(Actor, 'init', async () => {});
        t.mock.method(Actor, 'getInput', async () => ({ categories: ['家電製品'], fetchDetails: false, maxItems: 3 }));
        t.mock.method(Actor, 'pushData', async (row) => rows.push(row));
        t.mock.method(Actor, 'setValue', async (_, value) => { summary = value; });
        t.mock.method(Actor, 'exit', async (options) => assert.equal(options?.exitCode, undefined));
        t.mock.method(log, 'info', () => {});
        t.mock.method(log, 'warning', () => {});
        t.mock.method(globalThis, 'fetch', async () => new Response(fixture('appliances-list')));
        await import(`../src/main.js?budget=${isPayPerEvent}-${budget}`);
        assert.equal(rows.length, isPayPerEvent ? budget : 3);
        assert.equal(summary.pushed, rows.length);
        assert.equal(summary.stopReason, isPayPerEvent ? 'spendingLimit' : undefined);
    }
});

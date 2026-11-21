import { load } from 'cheerio';

export const SITE = 'https://www.recall.caa.go.jp';
export const SOURCE = 'Consumer Affairs Agency, Japan (消費者庁リコール情報サイト)';
export const CATEGORIES = Object.freeze([
    '食料品', '家電製品', '住居品', '文具・娯楽用品', '光熱水品', '被服品', '保健衛生品',
    '車両・乗り物', '建物・設備', 'その他',
]);

const LIST_URL = SITE + '/result/index.php';
const FORM_FIELDS = [
    'search', 'viewCount', 'screenkbn', 'category', 'viewCountdden', 'portarorder', 'actionorder', 'pagingHidden',
];
const EMAIL = /[a-z0-9.!#$%&'*+/=?^_{}|~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/iu;
const PHONE = /(?<!\d)(?:\+81[\s.-]?(?:\(0\)[\s.-]?)?\d{1,4}[\s.-]?\d{2,4}[\s.-]?\d{4}|\(0\d{1,4}\)[ .-]?\d{1,4}[ .-]\d{4}|0\d{1,4}[- .(]\d{1,4}[) .-]+\d{4}|0[1-9]\d{8,9})(?!\d)/u;
const PERSONAL_LABEL = /(?:担当者(?:名|氏名)?|責任者(?:名)?|代表者(?:名)?|申出人|購入者|被害者|氏名|ご担当|個人名|電話(?:番号)?|携帯|メール(?:アドレス)?|フリーダイヤル|お問い合わせ先|問合せ先|連絡先|\b(?:e-?mail|tel|fax|phone|contact person)\b)(?:\s*[:：]|\s+(?=\S))/iu;
const HONORIFIC_NAME = /(?:[一-龯々]{2,5}[ \t　]+[一-龯々]{1,5}|[一-龯々]{2,5})(?:様|さん|氏)(?![一-龯々ぁ-ん])/u;
const CORPORATE_FORM = /株式会社|有限会社|合同会社|合資会社|合名会社|法人|協同組合|\b(?:inc|ltd|llc|corp)\b/i;

export class LayoutError extends Error {}

export function listRequest(category) {
    const url = new URL(LIST_URL);
    url.searchParams.set('screenkbn', category ? '01' : '03');
    if (category) url.searchParams.set('category', String(CATEGORIES.indexOf(category) + 1));
    return { url: url.href };
}

function recallUrl(recallId) {
    return SITE + '/result/detail.php?rcl=' + recallId + '&screenkbn=06';
}

function lines(value) {
    return value.replaceAll('\u200b', '').split(/\r?\n/)
        .map((line) => line.replace(/[ \t\u3000\u00a0]+/g, ' ').trim()).filter(Boolean);
}

function publicText(value) {
    return lines(value).filter((line) => {
        const normalized = line.normalize('NFKC').replace(/[‐‑‒–−ー]/g, '-');
        return !EMAIL.test(normalized) && !PHONE.test(normalized) && !PERSONAL_LABEL.test(normalized)
            && !HONORIFIC_NAME.test(normalized);
    }).join('\n') || null;
}

export function dateIso(value) {
    const match = /^(\d{4})(?:[-/](\d{1,2})[-/](\d{1,2})|年(\d{1,2})月(\d{1,2})日)$/.exec(value.trim());
    if (!match) return null;
    const iso = [match[1], (match[2] ?? match[4]).padStart(2, '0'), (match[3] ?? match[5]).padStart(2, '0')].join('-');
    const date = new Date(iso + 'T00:00:00Z');
    return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === iso ? iso : null;
}

function titleParts(title) {
    const divider = title.lastIndexOf(' - ');
    const subject = divider < 0 ? title : title.slice(0, divider);
    const quoted = /^([^「」]+)「(.+)」/.exec(subject);
    return {
        company: quoted?.[1].trim() ?? null,
        product: quoted?.[2].trim() ?? subject,
        recallType: divider < 0 ? null : title.slice(divider + 3),
    };
}

function pagination($, result, count) {
    const rangeText = result.find('.result_nav_box p').first().text().trim();
    if (count === 0 && /^(?:0件|該当(?:する)?(?:商品|情報|データ)(?:が|は)ありません)/u.test(rangeText)) {
        return { page: 1, next: null };
    }
    const range = /^([\d,]+)件中\s*([\d,]+)\s*[-～〜]\s*([\d,]+)件を表示中$/u.exec(rangeText);
    const page = Number(result.find('.pagination .pn_active').first().text() || 1);
    if (!range || !Number.isSafeInteger(page) || page < 1) throw new LayoutError('Unrecognized recall list pagination.');
    const [total, first, last] = range.slice(1).map((v) => Number(v.replaceAll(',', '')));
    if (first < 1 || last > total || count !== last - first + 1 || count === 0) {
        throw new LayoutError('Recall list rows do not match the displayed result range.');
    }
    if (last === total) return { page, next: null };

    const next = result.find('.pagination').first().find('a').filter((_, link) => /^次\s*>>$/u.test($(link).text().trim()));
    const nextIndex = /^goPageNum\(['"]?(\d+)['"]?\);\s*return false;$/u.exec(next.attr('onclick') ?? '');
    const form = result.closest('form#searchForm');
    const controls = form.find('input[name], select[name], textarea[name], button[name]').toArray();
    const names = controls.map((control) => $(control).attr('name'));
    if (!nextIndex || Number(nextIndex[1]) !== page || form.attr('method')?.toLowerCase() !== 'post'
        || form.attr('action') !== '/result/index.php' || names.length !== FORM_FIELDS.length
        || !FORM_FIELDS.every((name) => names.includes(name))) {
        throw new LayoutError('Unrecognized public recall pagination form.');
    }
    const body = new URLSearchParams();
    for (const control of controls) {
        const field = $(control);
        const name = field.attr('name');
        body.set(name, name === 'pagingHidden' ? nextIndex[1] : field.val());
    }
    return { page, next: { url: LIST_URL, method: 'POST', body } };
}

export function parseList(html, expectedCategory = null) {
    const $ = load(html);
    const result = $('.search_result').filter((_, node) => $(node).find('.search_result_main').length > 0);
    if (result.length !== 1) throw new LayoutError('Unrecognized recall list layout.');

    const entries = [];
    const rows = result.find('.search_result_main table > tbody > tr');
    for (const row of rows) {
        const link = $(row).find('td.new_window a').first();
        const id = /^\/result\/detail\.php\?rcl=(\d+)&screenkbn=0[1-6]$/.exec(link.attr('href') ?? '')?.[1];
        const category = $(row).find('.result_list_category').text().trim().replace(/^その他（特集など）$/u, 'その他');
        const registeredDate = dateIso($(row).find('.result_list_post_date').text());
        if (!id || !CATEGORIES.includes(category) || !registeredDate || !link.text().trim()
            || (expectedCategory && category !== expectedCategory)) {
            throw new LayoutError('Unrecognized recall list row.');
        }
        const title = publicText(link.text());
        if (title) entries.push({ recallId: id, url: recallUrl(id), registeredDate, category, title, ...titleParts(title) });
    }
    const { page, next } = pagination($, result, rows.length);
    return { entries, page, next };
}

function linkedUrl(value, base) {
    try {
        const url = new URL(value, base);
        const decoded = decodeURIComponent(url.pathname + url.search + url.hash).normalize('NFKC');
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
            || EMAIL.test(decoded) || PHONE.test(decoded)
            || [...url.searchParams.keys()].some((name) => /^(?:email|mail|tel|phone|name|氏名|電話番号)$/iu.test(name))) return null;
        return url.href;
    } catch {
        return null;
    }
}

function readDetailField($, field, base) {
    const links = [];
    for (const a of field.find('a[href]')) {
        const link = $(a);
        const url = linkedUrl(link.attr('href'), base);
        if (url) links.push({ url, label: publicText(link.text()) ?? '' });
    }
    const script = field.next('script');
    const id = field.attr('id');
    if (id && script.length) {
        // The page stores Quill deltas as quoted JSON. Decode the literal without executing JavaScript.
        const literal = /\bcontentsText\s*=\s*'((?:\\.|[^'\\])*)'\s*;/s.exec(script.html() ?? '')?.[1];
        try {
            const json = JSON.parse('"' + literal.replace(/\\(['v]|x[0-9a-f]{2})|\\./giu, (escape, jsEscape) => {
                if (jsEscape === "'") return "'";
                if (jsEscape === 'v') return '\\u000b';
                return jsEscape ? '\\u00' + jsEscape.slice(1) : escape;
            }) + '"');
            const { ops } = JSON.parse(json);
            if (!Array.isArray(ops)) throw new Error();
            let text = '';
            for (const op of ops) {
                if (typeof op.insert !== 'string') continue;
                text += op.insert;
                const url = op.attributes?.link ? linkedUrl(op.attributes.link, base) : null;
                if (url) links.push({ url, label: publicText(op.insert) ?? '' });
            }
            return { text: publicText(text), links };
        } catch {
            throw new LayoutError('Unrecognized recall detail text format.');
        }
    }
    if (field.hasClass('quilltext') && id && !field.text().trim()) {
        throw new LayoutError('Missing recall detail text.');
    }
    const copy = field.clone();
    copy.find('script, style').remove();
    copy.find('br').replaceWith('\n');
    copy.find('p, div, li, tr').append('\n');
    return { text: publicText(copy.text()), links };
}

function labelled(text, label) {
    const pattern = new RegExp('^(?:' + label + ')\\s*[:：]\\s*', 'u');
    const rows = lines(text ?? '');
    const index = rows.findIndex((line) => pattern.test(line));
    if (index < 0) return null;
    return rows[index].replace(pattern, '') || rows[index + 1] || null;
}

function contactOrganization(text, company) {
    if (!company) return null;
    const compact = (value) => value.normalize('NFKC').replace(/[\s（()）]/g, '').toLowerCase();
    const name = compact(company);
    for (const line of lines(text ?? '')) {
        const contact = compact(line);
        if (!contact.startsWith(name)) continue;
        const department = contact.slice(name.length);
        if (/^(?:お客様(?:相談|対応)?(?:室|窓口|センター)|消費者(?:相談)?(?:室|窓口|センター)|お問い合わせ(?:窓口|センター)|問合せ(?:窓口|センター)|(?:お客さま|リコール|回収|相談|サポート|カスタマーサービス|カスタマーサポート)(?:窓口|センター|室|部)|お客様係)$/u.test(department)) {
            return line;
        }
        if (!department && CORPORATE_FORM.test(company)) return company;
    }
    return null;
}

function noticeLinks(fields, company) {
    const attachments = new Set();
    let companyNoticeUrl = null;
    for (const [caption, field] of fields) {
        if (/連絡先|問い合わせ/u.test(caption)) continue;
        const explicitCompany = /(?:事業者|メーカー|企業|会社|販売元).*(?:情報|通知|告知|案内|ホームページ|サイト)/u.test(caption);
        const companyReference = caption === '参照情報' && field.links.length === 1
            && company && field.text?.startsWith(company);
        for (const { url, label } of field.links) {
            if (/\.pdf$/iu.test(new URL(url).pathname) || /添付|別紙|資料ダウンロード/u.test(caption + label)) {
                attachments.add(url);
            }
            if (!companyNoticeUrl && (explicitCompany || companyReference
                || /(?:事業者|メーカー|企業|会社|販売元).*(?:通知|告知|案内|ホームページ|サイト)/u.test(label))) {
                companyNoticeUrl = url;
            }
        }
    }
    return { companyNoticeUrl, attachments: [...attachments] };
}

export function parseDetails(html, entry) {
    const $ = load(html);
    const heading = $('.detail_title h3');
    const labels = $('.detail_box_top .detail_cap, .detail_box_bottom .detail_cap');
    if (heading.length !== 1 || !heading.text().trim() || !labels.length) {
        throw new LayoutError('Unrecognized recall detail layout.');
    }

    const fields = new Map();
    for (const label of labels) {
        const caption = $(label).text().trim().replace(/[:：]$/u, '');
        const field = $(label).next('.detail_text');
        if (field.length) fields.set(caption, readDetailField($, field, entry.url));
    }
    if (!['商品名', '対応方法', '対象の特定情報', '備考'].some((key) => fields.has(key))) {
        throw new LayoutError('Unrecognized recall detail fields.');
    }

    const value = (...names) => names.map((name) => fields.get(name)?.text).find(Boolean) ?? null;
    const targetDetails = value('対象の特定情報', '対象商品', '対象製品');
    const remarks = value('備考');
    const companyLabel = '(?:リコール|回収)?事業者名|販売事業者名|会社名|メーカー名|製造者|販売者';
    const companyText = value('リコール事業者名', '事業者名', '会社名', 'メーカー名')
        ?? labelled(targetDetails, companyLabel) ?? labelled(remarks, companyLabel);
    const companyName = companyText?.replace(/\s*[（(]法人番号.*$/u, '');
    const company = (companyName && (CORPORATE_FORM.test(companyName) || companyName === entry.company))
        ? companyName : entry.company;
    const reason = value('リコール理由', '回収理由', '理由')
        ?? remarks?.replace(/^(?:(?:リコール実施|リコール|自主回収|回収|交換)(?:の)?)?理由(?:の詳細)?\s*[:：]\s*/u, '')
        ?? null;
    const title = publicText(heading.text()) ?? entry.title;
    return {
        title,
        registeredDate: dateIso(value('掲載日', '登録日') ?? '') ?? entry.registeredDate,
        company,
        product: value('商品名', '製品名') ?? entry.product,
        recallType: titleParts(title).recallType ?? value('対応方法')?.split('\n')[0] ?? entry.recallType,
        reason,
        hazard: value('危険性', '危害', '危険') ?? publicText($('.detail_title p').first().text()),
        severity: value('重大度', '重篤度', '危険度'),
        targetDetails,
        salesPeriod: value('販売期間', '販売日') ?? labelled(targetDetails, '(?:対象)?販売期間|販売時期|販売日'),
        contactOrganization: contactOrganization(value('連絡先', '問い合わせ先'), company),
        ...noticeLinks(fields, company),
    };
}

export function sanitize(message) {
    return String(message)
        .replace(/(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s'"`)]*/g, '<path>')
        .replace(/\/(?:home|Users|root|tmp|var|usr)\/[^\s'"`)]*/g, '<path>');
}

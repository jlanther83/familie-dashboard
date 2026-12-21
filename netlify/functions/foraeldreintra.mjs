import * as cheerio from "cheerio";

const CACHE_TTL_MS = 10 * 60 * 1000;
let cachedResult = null;
let cachedAt = 0;

const USER_AGENT =
    "Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1";

const JSON_HEADERS = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, no-cache, must-revalidate"
};

function jsonResponse(data, status = 200) {
    return new Response(JSON.stringify(data), {
        status,
        headers: JSON_HEADERS
    });
}

function cleanText(str) {
    return String(str || "").replace(/\s+/g, " ").trim();
}

function resolveHref(currentUrl, href) {
    try {
        return new URL(href, currentUrl).toString();
    } catch (_) {
        return "";
    }
}

function updateCookieJar(headers, jar) {
    let setCookies = [];
    if (typeof headers.getSetCookie === "function") {
        setCookies = headers.getSetCookie();
    } else {
        const raw = headers.get("set-cookie");
        if (raw) {
            setCookies = raw.split(/,(?=\s*[^;,\s]+=)/);
        }
    }

    for (const cookieStr of setCookies) {
        const firstPart = String(cookieStr || "").split(";")[0];
        const eqIndex = firstPart.indexOf("=");
        if (eqIndex > 0) {
            const name = firstPart.slice(0, eqIndex).trim();
            const val = firstPart.slice(eqIndex + 1).trim();
            if (name) {
                jar.set(name, val);
            }
        }
    }
}

function buildCookieHeader(jar) {
    const parts = [];
    for (const [k, v] of jar.entries()) {
        parts.push(`${k}=${v}`);
    }
    return parts.join("; ");
}

async function fetchWithCookies(startUrl, jar, options = {}) {
    let currentUrl = startUrl;
    let method = options.method || "GET";
    let body = options.body;
    let extraHeaders = options.headers || {};

    for (let redirects = 0; redirects < 12; redirects++) {
        const headers = {
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "da-DK,da;q=0.9,en;q=0.8",
            ...extraHeaders
        };

        const cookieStr = buildCookieHeader(jar);
        if (cookieStr) {
            headers["Cookie"] = cookieStr;
        }

        const res = await fetch(currentUrl, {
            method,
            headers,
            body: method === "GET" || method === "HEAD" ? undefined : body,
            redirect: "manual"
        });

        updateCookieJar(res.headers, jar);

        if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get("location");
            if (!location) {
                const html = await res.text();
                return { res, url: currentUrl, html };
            }
            currentUrl = resolveHref(currentUrl, location);
            method = "GET";
            body = undefined;
            extraHeaders = {};
            continue;
        }

        const html = await res.text();
        return { res, url: currentUrl, html };
    }

    throw new Error("For mange omdirigeringer ved login til ForældreIntra.");
}

async function submitForm($, formEl, pageUrl, jar, overrides = {}) {
    const form = $(formEl);
    const actionAttr = form.attr("action") || pageUrl;
    const actionUrl = resolveHref(pageUrl, actionAttr) || pageUrl;
    const method = String(form.attr("method") || "POST").toUpperCase();

    const params = new URLSearchParams();
    form.find("input, select, textarea").each((_, el) => {
        const node = $(el);
        const name = node.attr("name");
        if (!name) return;

        const type = String(node.attr("type") || "").toLowerCase();
        if ((type === "checkbox" || type === "radio") && !node.is(":checked")) {
            return;
        }
        if (type === "submit" || type === "button" || type === "reset") {
            return;
        }
        params.set(name, node.val() ?? "");
    });

    for (const [k, v] of Object.entries(overrides)) {
        params.set(k, v);
    }

    if (method === "GET") {
        const target = new URL(actionUrl);
        for (const [k, v] of params.entries()) {
            target.searchParams.set(k, v);
        }
        return await fetchWithCookies(target.toString(), jar);
    }

    return await fetchWithCookies(actionUrl, jar, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Referer": pageUrl
        },
        body: params.toString()
    });
}

async function followAutoForms(page, jar) {
    let current = page;
    for (let step = 0; step < 5; step++) {
        const $ = cheerio.load(current.html || "");
        const samlInput = $('input[name="SAMLResponse"], input[name="SAMLRequest"], input[name="wresult"]');
        if (samlInput.length > 0) {
            const form = samlInput.first().closest("form");
            if (form.length > 0) {
                current = await submitForm($, form, current.url, jar);
                continue;
            }
        }
        break;
    }
    return current;
}

function isErrorPage(page) {
    if (!page || !page.html) return true;
    if (page.res && page.res.status >= 400) return true;
    const lower = page.html.toLowerCase();
    return (
        lower.includes("server error 404") ||
        lower.includes("404 - file or directory not found") ||
        lower.includes("the resource you are looking for might have been removed") ||
        lower.includes("runtime error")
    );
}

async function fetchFirstValidPage(candidateUrls, jar) {
    const tried = new Set();
    for (const url of candidateUrls) {
        if (!url || tried.has(url)) continue;
        tried.add(url);
        try {
            const page = await fetchWithCookies(url, jar);
            if (!isErrorPage(page)) {
                return page;
            }
        } catch (_) {}
    }
    return { html: "", url: candidateUrls[0] || "", res: { status: 404 } };
}

function extractChildrenFromHtml(html, currentUrl, baseUrl) {
    const childrenMap = new Map();

    function registerChild(fullUrl, linkText = "") {
        const match = String(fullUrl || "").match(/\/parent\/(\d+)\/([^/?#]+)/i);
        if (!match) return;

        const id = match[1];
        const rawSlug = match[2];

        // Ignorér tekniske endepunkter og sammenklistrede slugs som "Emmaitem"
        if (
            /^(item|messaging|account|api|settings|confirmcontacts|index|frontpage|diary|calendar)$/i.test(rawSlug) ||
            /(item|messaging|weeklyplan|diary|frontpage|index)$/i.test(rawSlug)
        ) {
            return;
        }

        const decodedSlug = decodeURIComponent(rawSlug).replace(/[-_]+/g, " ").trim();
        const cleanedText = cleanText(linkText);
        const name = decodedSlug || cleanedText;
        if (!name || name.length > 35) return;

        const prefixUrl = `${baseUrl}/parent/${id}/${rawSlug}`;

        if (!childrenMap.has(id)) {
            childrenMap.set(id, {
                id,
                name,
                prefixUrl,
                homeUrl: fullUrl.includes("/parent/") ? fullUrl : `${prefixUrl}/Index`
            });
        } else {
            const existing = childrenMap.get(id);
            if (/\/(index|frontpage)(\?|$)/i.test(fullUrl)) {
                existing.homeUrl = fullUrl;
            }
        }
    }

    registerChild(currentUrl);

    const $ = cheerio.load(html || "");
    $("a[href], option[value], [data-url]").each((_, el) => {
        const raw = $(el).attr("href") || $(el).attr("value") || $(el).attr("data-url") || "";
        if (!raw) return;
        const resolved = resolveHref(currentUrl, raw);
        if (/\/parent\/\d+\/[^/?#]+/i.test(resolved)) {
            registerChild(resolved, $(el).text());
        }
    });

    return [...childrenMap.values()];
}

function parseConfiguredChildPaths(baseUrl) {
    const raw = String(process.env.SKOLEINTRA_CHILD_PATHS || "").trim();
    if (!raw) return [];

    const results = [];
    for (const entry of raw.split(",")) {
        const trimmed = entry.trim();
        if (!trimmed) continue;
        const fullUrl = trimmed.startsWith("http")
            ? trimmed
            : `${baseUrl}${trimmed.startsWith("/") ? "" : "/"}${trimmed}`;
        const match = fullUrl.match(/\/parent\/(\d+)\/([^/?#]+)/i);
        if (!match) continue;

        const id = match[1];
        const rawSlug = match[2];
        const name = decodeURIComponent(rawSlug).replace(/[-_]+/g, " ").trim();
        results.push({
            id,
            name,
            prefixUrl: `${baseUrl}/parent/${id}/${rawSlug}`,
            homeUrl: fullUrl
        });
    }
    return results;
}

function findMenuLink($, pageUrl, patterns) {
    let found = "";
    $("a[href]").each((_, el) => {
        if (found) return;
        const href = $(el).attr("href") || "";
        const text = cleanText($(el).text());
        const combined = `${href} ${text}`;
        if (patterns.some((re) => re.test(combined))) {
            const resolved = resolveHref(pageUrl, href);
            if (resolved && !resolved.includes("javascript:")) {
                found = resolved;
            }
        }
    });
    return found;
}

function extractListItems(html, pageUrl, fallbackMeta, childName) {
    const $ = cheerio.load(html || "");
    $("script, style, noscript, svg").remove();

    const items = [];
    const seen = new Set();

    const selectors = [
        ".sk-list-item",
        ".sk-message-item",
        ".sk-bulletin-item",
        ".sk-weekly-plan-item",
        ".list-group-item",
        "article",
        "main li",
        "#content li",
        ".sk-page-content li",
        ".sk-page-content .sk-box",
        "table tbody tr"
    ];

    for (const sel of selectors) {
        $(sel).each((_, el) => {
            const node = $(el);
            if (node.closest("nav, header, footer, .sk-menu, .sk-navbar").length > 0) return;

            const linkEl = node.find("a[href]").first();
            const href = linkEl.attr("href") ? resolveHref(pageUrl, linkEl.attr("href")) : pageUrl;

            const headingText = cleanText(
                node.find("h1, h2, h3, h4, .sk-title, .title, strong").first().text() ||
                linkEl.text()
            );

            const fullText = cleanText(node.text());
            if (!fullText || fullText.length < 4) return;

            const title = headingText || fullText.slice(0, 90);
            if (/^(log ud|tilbage|forside|menu|indstillinger|hjælp)$/i.test(title)) return;

            let bodyText = fullText;
            if (headingText && bodyText.startsWith(headingText)) {
                bodyText = cleanText(bodyText.slice(headingText.length));
            }

            const dateMatch = fullText.match(/\b\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?\b/);
            const meta = dateMatch ? `${fallbackMeta} • ${dateMatch[0]}` : fallbackMeta;
            const unread = node.hasClass("unread") || node.hasClass("sk-unread") || node.find(".unread, .sk-unread").length > 0;

            const dedupKey = `${title.toLowerCase()}|${bodyText.slice(0, 60).toLowerCase()}`;
            if (seen.has(dedupKey)) return;
            seen.add(dedupKey);

            items.push({
                title: title.slice(0, 140),
                text: bodyText.slice(0, 800),
                meta,
                url: href || pageUrl,
                unread,
                childName,
                children: [childName]
            });
        });

        if (items.length >= 3) break;
    }

    if (items.length === 0) {
        const mainText = cleanText($("main, #content, .sk-page-content, body").first().text());
        if (mainText && mainText.length > 20) {
            items.push({
                title: `${fallbackMeta} (${childName})`,
                text: mainText.slice(0, 1000),
                meta: fallbackMeta,
                url: pageUrl,
                unread: false,
                childName,
                children: [childName]
            });
        }
    }

    return items.slice(0, 15);
}

function mergeChildItems(allItems) {
    const mergedMap = new Map();

    for (const item of allItems) {
        const key = `${String(item.title || "").toLowerCase().trim()}|${String(item.text || "").slice(0, 80).toLowerCase().trim()}`;
        if (!mergedMap.has(key)) {
            mergedMap.set(key, {
                ...item,
                children: [...(item.children || (item.childName ? [item.childName] : []))]
            });
        } else {
            const existing = mergedMap.get(key);
            for (const c of item.children || []) {
                if (c && !existing.children.includes(c)) {
                    existing.children.push(c);
                }
            }
            existing.childName = existing.children.join(" & ");
            existing.unread = existing.unread || item.unread;
        }
    }

    return [...mergedMap.values()].slice(0, 25);
}

async function fetchChildData(child, jar, existingHomePage = null) {
    const childHome =
        existingHomePage && !isErrorPage(existingHomePage)
            ? existingHomePage
            : await fetchFirstValidPage(
                  [
                      child.homeUrl,
                      `${child.prefixUrl}/Index`,
                      `${child.prefixUrl}/Frontpage`,
                      `${child.prefixUrl}/`,
                      child.prefixUrl
                  ],
                  jar
              );

    if (isErrorPage(childHome)) {
        return { ugeplan: [], beskeder: [], opslagstavle: [] };
    }

    const $home = cheerio.load(childHome.html);

    const ugeplanLink = findMenuLink($home, childHome.url, [/weeklyplan/i, /ugeplan/i, /lektiebog/i, /homework/i]);
    const beskederLink = findMenuLink($home, childHome.url, [/messaging/i, /besked/i, /messages/i]);
    const opslagLink = findMenuLink($home, childHome.url, [/bulletin/i, /opslagstavle/i, /nyheder/i, /frontpage/i]);

    // 1. Ugeplan (følg automatisk undermenu-linket "Ugeplaner" hvis siden kun viser menu)
    let ugeplanPage = await fetchFirstValidPage(
        [
            ugeplanLink,
            `${child.prefixUrl}/item/weeklyplansandhomework/item/class`,
            `${child.prefixUrl}/item/weeklyplansandhomework`,
            `${child.prefixUrl}/diary`
        ],
        jar
    );

    if (!isErrorPage(ugeplanPage)) {
        const $up = cheerio.load(ugeplanPage.html);
        const subUgeplanLink = findMenuLink($up, ugeplanPage.url, [
            /\/weeklyplansandhomework\/item\/class/i,
            /^ugeplaner?$/i,
            /weeklyplan/i
        ]);
        if (subUgeplanLink && subUgeplanLink !== ugeplanPage.url) {
            const deeperPage = await fetchFirstValidPage([subUgeplanLink], jar);
            if (!isErrorPage(deeperPage)) {
                ugeplanPage = deeperPage;
            }
        }
    }

    // 2. Beskeder
    const beskederPage = await fetchFirstValidPage(
        [beskederLink, `${child.prefixUrl}/messaging`, `${child.prefixUrl}/Messaging/Index`],
        jar
    );

    // 3. Opslagstavle
    const opslagPage =
        opslagLink && opslagLink !== childHome.url
            ? await fetchFirstValidPage([opslagLink, childHome.url], jar)
            : childHome;

    return {
        ugeplan: isErrorPage(ugeplanPage)
            ? []
            : extractListItems(ugeplanPage.html, ugeplanPage.url, "Ugeplan", child.name),
        beskeder: isErrorPage(beskederPage)
            ? []
            : extractListItems(beskederPage.html, beskederPage.url, "Besked", child.name),
        opslagstavle: isErrorPage(opslagPage)
            ? []
            : extractListItems(opslagPage.html, opslagPage.url, "Opslagstavle", child.name)
    };
}

async function loginAndFetchIntra() {
    const baseUrl = String(process.env.SKOLEINTRA_URL || "https://viborgrealskole.m.skoleintra.dk").replace(/\/+$/, "");
    const username = String(process.env.SKOLEINTRA_USERNAME || "").trim();
    const password = String(process.env.SKOLEINTRA_PASSWORD || "").trim();

    if (!username || !password) {
        return {
            configured: false,
            baseUrl,
            children: [],
            ugeplan: [],
            beskeder: [],
            opslagstavle: [],
            error: "ForældreIntra login mangler i Netlify Environment variables."
        };
    }

    const jar = new Map();

    // 1. Åbn login-siden
    let page = await fetchWithCookies(`${baseUrl}/Account/IdpLogin`, jar);
    page = await followAutoForms(page, jar);

    let $ = cheerio.load(page.html || "");
    let passInput = $('input[type="password"]').first();

    // Hvis skolen først viser en side med valg af login-metode, prøv direkte login-URL
    if (passInput.length === 0) {
        const directLogin = findMenuLink($, page.url, [/almindelig/i, /brugernavn/i, /login/i, /parent/i]);
        if (directLogin) {
            page = await fetchWithCookies(directLogin, jar);
            page = await followAutoForms(page, jar);
            $ = cheerio.load(page.html || "");
            passInput = $('input[type="password"]').first();
        }
    }

    // 2. Indsend brugernavn og adgangskode
    if (passInput.length > 0) {
        const form = passInput.closest("form");
        const userInput = form
            .find('input[type="text"], input[type="email"], input[name*="user" i], input[name*="login" i]')
            .first();

        const userFieldName = userInput.attr("name") || "UserName";
        const passFieldName = passInput.attr("name") || "Password";

        page = await submitForm($, form, page.url, jar, {
            [userFieldName]: username,
            [passFieldName]: password
        });
        page = await followAutoForms(page, jar);
    }

    // Tjek om vi stadig hænger på login-siden
    $ = cheerio.load(page.html || "");
    if ($('input[type="password"]').length > 0) {
        throw new Error("Login til ForældreIntra fejlede. Tjek brugernavn og adgangskode i Netlify.");
    }

    // 3. Find alle børn på kontoen (både automatisk og evt. fra SKOLEINTRA_CHILD_PATHS)
    const discovered = extractChildrenFromHtml(page.html, page.url, baseUrl);
    const configured = parseConfiguredChildPaths(baseUrl);

    const allChildrenMap = new Map();
    for (const c of [...discovered, ...configured]) {
        if (!allChildrenMap.has(c.id)) {
            allChildrenMap.set(c.id, c);
        }
    }

    const children = [...allChildrenMap.values()];
    if (children.length === 0) {
        return {
            configured: true,
            baseUrl,
            children: ["ForældreIntra"],
            ugeplan: [],
            beskeder: [],
            opslagstavle: extractListItems(page.html, page.url, "ForældreIntra", "ForældreIntra"),
            error: ""
        };
    }

    // 4. Hent data for hvert barn (Emma & Philip)
    const allUgeplan = [];
    const allBeskeder = [];
    const allOpslag = [];

    for (const child of children) {
        const isCurrentPageThisChild = page.url.includes(`/parent/${child.id}/`);
        const data = await fetchChildData(child, jar, isCurrentPageThisChild ? page : null);
        allUgeplan.push(...data.ugeplan);
        allBeskeder.push(...data.beskeder);
        allOpslag.push(...data.opslagstavle);
    }

    return {
        configured: true,
        baseUrl,
        children: children.map((c) => c.name),
        ugeplan: mergeChildItems(allUgeplan),
        beskeder: mergeChildItems(allBeskeder),
        opslagstavle: mergeChildItems(allOpslag),
        error: ""
    };
}

export default async (req) => {
    try {
        const url = new URL(req.url);
        const forceRefresh = url.searchParams.get("refresh") === "1";

        if (!forceRefresh && cachedResult && Date.now() - cachedAt < CACHE_TTL_MS) {
            return jsonResponse(cachedResult);
        }

        const result = await loginAndFetchIntra();
        if (!result.error) {
            cachedResult = result;
            cachedAt = Date.now();
        }
        return jsonResponse(result);
    } catch (err) {
        console.error("ForældreIntra fejl:", err);
        return jsonResponse(
            {
                configured: true,
                baseUrl: String(process.env.SKOLEINTRA_URL || "https://viborgrealskole.m.skoleintra.dk"),
                children: [],
                ugeplan: [],
                beskeder: [],
                opslagstavle: [],
                error: err.message || "Kunne ikke hente data fra ForældreIntra."
            },
            200
        );
    }
};

export const config = {
    path: "/api/foraeldreintra"
};

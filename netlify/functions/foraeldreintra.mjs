import * as cheerio from "cheerio";

const USER_AGENT =
    "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";

const CACHE_TTL_MS = 10 * 60 * 1000; // Gemmer data i 10 min. for ikke at blive blokeret af SkoleIntra
let cachedPayload = null;
let cachedAt = 0;

class CookieJar {
    constructor(initialCookieHeader = "") {
        this.cookies = new Map();
        if (initialCookieHeader) {
            for (const part of initialCookieHeader.split(";")) {
                const idx = part.indexOf("=");
                if (idx > 0) {
                    const name = part.slice(0, idx).trim();
                    const val = part.slice(idx + 1).trim();
                    if (name) this.cookies.set(name, val);
                }
            }
        }
    }

    absorb(headers) {
        const list = typeof headers.getSetCookie === "function"
            ? headers.getSetCookie()
            : (headers.get("set-cookie") ? [headers.get("set-cookie")] : []);

        for (const raw of list) {
            const firstPart = String(raw || "").split(";")[0];
            const idx = firstPart.indexOf("=");
            if (idx > 0) {
                const name = firstPart.slice(0, idx).trim();
                const val = firstPart.slice(idx + 1).trim();
                if (name) this.cookies.set(name, val);
            }
        }
    }

    toHeader() {
        return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    }
}

async function fetchWithCookies(url, jar, options = {}, maxRedirects = 8) {
    let currentUrl = url;
    let currentOptions = { ...options };

    for (let i = 0; i <= maxRedirects; i++) {
        const headers = {
            "User-Agent": USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "da-DK,da;q=0.9,en;q=0.8",
            ...(currentOptions.headers || {})
        };
        const cookieStr = jar.toHeader();
        if (cookieStr) headers["Cookie"] = cookieStr;

        const res = await fetch(currentUrl, {
            ...currentOptions,
            headers,
            redirect: "manual"
        });

        jar.absorb(res.headers);

        if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            if (!loc) return { res, url: currentUrl, html: await res.text() };
            currentUrl = new URL(loc, currentUrl).toString();
            currentOptions = { method: "GET" };
            continue;
        }

        const html = await res.text();
        return { res, url: currentUrl, html };
    }

    throw new Error("For mange omdirigeringer under login til ForældreIntra.");
}

async function handleAutoSubmitForms(page, jar) {
    let current = page;
    for (let step = 0; step < 3; step++) {
        const $ = cheerio.load(current.html);
        const samlInput = $('input[name="SAMLResponse"], input[name="wresult"]');
        if (samlInput.length === 0) break;

        const form = samlInput.closest("form");
        const action = form.attr("action") || current.url;
        const targetUrl = new URL(action, current.url).toString();
        const params = new URLSearchParams();
        form.find("input[name]").each((_, el) => {
            params.append($(el).attr("name"), $(el).attr("value") || "");
        });

        current = await fetchWithCookies(targetUrl, jar, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: params.toString()
        });
    }
    return current;
}

function cleanText(str) {
    return String(str || "")
        .replace(/\u00a0/g, " ")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

function resolveHref(baseUrl, href) {
    if (!href) return baseUrl;
    try {
        return new URL(href, baseUrl).toString();
    } catch {
        return baseUrl;
    }
}

function findMenuLink($, currentUrl, patterns) {
    const links = [];
    $("a[href]").each((_, el) => {
        const href = $(el).attr("href") || "";
        const text = cleanText($(el).text()).toLowerCase();
        if (!href || href.startsWith("#") || href.startsWith("javascript:")) return;
        links.push({ href: resolveHref(currentUrl, href), rawHref: href.toLowerCase(), text });
    });

    for (const pattern of patterns) {
        const found = links.find((l) => pattern.test(l.rawHref) || pattern.test(l.text));
        if (found) return found.href;
    }
    return null;
}

function extractListItems(html, pageUrl, fallbackMeta) {
    const $ = cheerio.load(html);
    $("script, style, nav, header, footer").remove();

    const items = [];
    const seen = new Set();

    const selectors = [
        ".sk-list-item",
        ".sk-message-list-item",
        ".sk-bulletin-item",
        ".sk-weekly-plan-item",
        ".sk-diary-note",
        "article",
        "li a[href]",
        ".panel",
        ".card",
        "tr"
    ];

    for (const sel of selectors) {
        $(sel).each((_, el) => {
            if (items.length >= 12) return;
            const $el = $(el);
            const isLink = el.tagName === "a";
            const $box = isLink ? $el.closest("li, div") : $el;
            const href = isLink ? $el.attr("href") : $box.find("a[href]").first().attr("href");

            const title = cleanText(
                $box.find("h1, h2, h3, h4, .title, .subject, strong, b").first().text() ||
                (isLink ? $el.text() : "")
            );
            const meta = cleanText(
                $box.find("time, .date, .meta, .sender, .author, small").first().text()
            ) || fallbackMeta;

            let bodyText = cleanText($box.text());
            if (title && bodyText.startsWith(title)) {
                bodyText = cleanText(bodyText.slice(title.length));
            }
            if (meta && bodyText.startsWith(meta)) {
                bodyText = cleanText(bodyText.slice(meta.length));
            }

            if (!title || title.length < 3 || title.length > 160) return;
            const key = `${title}|${meta}`.toLowerCase();
            if (seen.has(key)) return;
            seen.add(key);

            items.push({
                title,
                meta,
                text: bodyText.slice(0, 1200),
                unread: $box.hasClass("unread") || $box.find(".unread").length > 0,
                url: resolveHref(pageUrl, href)
            });
        });
        if (items.length >= 3) break;
    }

    // Fallback: hvis siden er én sammenhængende tekstblok (f.eks. en simpel ugeplan)
    if (items.length === 0) {
        const mainText = cleanText($("main, #main, .content, body").first().text());
        if (mainText.length > 20) {
            items.push({
                title: fallbackMeta,
                meta: "ForældreIntra",
                text: mainText.slice(0, 2000),
                url: pageUrl
            });
        }
    }

    return items.slice(0, 10);
}

async function loginAndFetchIntra() {
    const baseUrl = (process.env.SKOLEINTRA_URL || "https://viborgrealskole.m.skoleintra.dk").replace(/\/+$/, "");
    const username = (process.env.SKOLEINTRA_USERNAME || "").trim();
    const password = (process.env.SKOLEINTRA_PASSWORD || "").trim();
    const extraCookie = (process.env.SKOLEINTRA_COOKIE || "").trim();

    if (!username || !password) {
        return {
            configured: false,
            baseUrl,
            error: "Manglende loginoplysninger i Netlify (SKOLEINTRA_USERNAME / SKOLEINTRA_PASSWORD).",
            ugeplan: [],
            beskeder: [],
            opslagstavle: []
        };
    }

    const jar = new CookieJar(extraCookie);

    // 1. Hent loginsiden
    const loginPage = await fetchWithCookies(`${baseUrl}/Account/IdpLogin?role=Parent`, jar);
    const $login = cheerio.load(loginPage.html);

    // Find formular med password-felt
    const passInput = $login('input[type="password"]').first();
    if (passInput.length === 0 && !loginPage.url.toLowerCase().includes("/parent/")) {
        throw new Error(
            "SkoleIntra viste ikke almindeligt login-felt (evt. blokeret af automatiseringsbeskyttelse – se tippet om SKOLEINTRA_COOKIE i guiden)."
        );
    }

    let homePage = loginPage;

    // 2. Send brugernavn + password hvis vi ikke allerede er logget ind via cookie
    if (passInput.length > 0) {
        const form = passInput.closest("form");
        const action = form.attr("action") || loginPage.url;
        const postUrl = resolveHref(loginPage.url, action);

        const params = new URLSearchParams();
        let userFieldName = "UserName";
        const passFieldName = passInput.attr("name") || "Password";

        form.find("input").each((_, el) => {
            const type = ($login(el).attr("type") || "text").toLowerCase();
            const name = $login(el).attr("name");
            if (!name) return;

            if (type === "text" || type === "email" || /user|login|name/i.test(name)) {
                if (type !== "hidden" && type !== "password") {
                    userFieldName = name;
                    return;
                }
            }
            if (type === "hidden" || type === "submit") {
                params.set(name, $login(el).attr("value") || "");
            }
        });

        params.set(userFieldName, username);
        params.set(passFieldName, password);

        const postRes = await fetchWithCookies(postUrl, jar, {
            method: "POST",
            headers: {
                "Content-Type": "application/x-www-form-urlencoded",
                "Referer": loginPage.url
            },
            body: params.toString()
        });

        homePage = await handleAutoSubmitForms(postRes, jar);
    }

    // Tjek om login lykkedes
    if (homePage.url.toLowerCase().includes("idplogin") || homePage.html.includes('type="password"')) {
        throw new Error(
            "Login til ForældreIntra fejlede. Tjek brugernavn og adgangskode i Netlify (eller om skolen kræver MitID/UNI-Login)."
        );
    }

    // Find evt. barnets navn ud fra URL (f.eks. /parent/5468/Emma/...)
    const childMatch = homePage.url.match(/\/parent\/\d+\/([^/?#]+)/i);
    const childName = childMatch ? decodeURIComponent(childMatch[1]) : "";
    const parentPrefixMatch = homePage.url.match(/(https?:\/\/[^/]+\/parent\/\d+\/[^/?#]+)/i);
    const parentPrefix = parentPrefixMatch ? parentPrefixMatch[1] : baseUrl;

    const $home = cheerio.load(homePage.html);

    // 3. Find links til Ugeplan, Beskeder og Opslagstavle
    const ugeplanUrl =
        findMenuLink($home, homePage.url, [/weeklyplan/i, /ugeplan/i]) ||
        `${parentPrefix}/item/weeklyplans`;

    const beskederUrl =
        findMenuLink($home, homePage.url, [/messaging/i, /besked/i, /messages/i]) ||
        `${parentPrefix}/messaging`;

    const opslagUrl =
        findMenuLink($home, homePage.url, [/bulletin/i, /opslagstavle/i, /frontpage/i, /nyheder/i]) ||
        homePage.url;

    // 4. Hent siderne
    const [ugeplanPage, beskederPage, opslagPage] = await Promise.all([
        fetchWithCookies(ugeplanUrl, jar).catch(() => ({ html: "", url: ugeplanUrl })),
        fetchWithCookies(beskederUrl, jar).catch(() => ({ html: "", url: beskederUrl })),
        opslagUrl === homePage.url
            ? Promise.resolve(homePage)
            : fetchWithCookies(opslagUrl, jar).catch(() => homePage)
    ]);

    return {
        configured: true,
        baseUrl,
        childName,
        updatedAt: new Date().toISOString(),
        ugeplan: extractListItems(ugeplanPage.html, ugeplanPage.url, "Ugeplan"),
        beskeder: extractListItems(beskederPage.html, beskederPage.url, "Besked"),
        opslagstavle: extractListItems(opslagPage.html, opslagPage.url, "Opslagstavle")
    };
}

export default async (req) => {
    const url = new URL(req.url);
    const forceRefresh = url.searchParams.get("refresh") === "1";

    if (!forceRefresh && cachedPayload && Date.now() - cachedAt < CACHE_TTL_MS) {
        return Response.json(cachedPayload, {
            headers: { "Cache-Control": "no-store" }
        });
    }

    try {
        const data = await loginAndFetchIntra();
        if (!data.error) {
            cachedPayload = data;
            cachedAt = Date.now();
        }
        return Response.json(data, {
            headers: { "Cache-Control": "no-store" }
        });
    } catch (err) {
        return Response.json(
            {
                configured: true,
                error: err.message || "Ukendt fejl ved hentning fra ForældreIntra.",
                ugeplan: [],
                beskeder: [],
                opslagstavle: []
            },
            { status: 200, headers: { "Cache-Control": "no-store" } }
        );
    }
};

export const config = {
    path: "/api/foraeldreintra"
};

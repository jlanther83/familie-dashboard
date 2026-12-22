import * as cheerio from "cheerio";

const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutters cache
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

function cleanMultilineText(str) {
    return String(str || "")
        .replace(/\r/g, "")
        .split("\n")
        .map((line) => line.replace(/[ \t]+/g, " ").trim())
        .filter((line) => line.length > 0)
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

// Fjerner eventuelle rester af SkoleIntras mobilmenu og topbar fra teksten
function stripSkoleIntraChrome(text) {
    let out = String(text || "");

    const cutMarkers = [
        /×\s*Fortryd\s*/gi,
        /Valgte underside[^\n]*?(?:Fortryd|Lektiebog|Ugeplaner|Beskeder|Forside)\s*/gi,
        /Vis hovedmenu[\s\S]*?Planer\s*\d+\s*/gi,
        /Henter\.\.\.\s*fejl\s*Hent nye påmindelser/gi
    ];

    for (const re of cutMarkers) {
        if (re.test(out)) {
            const parts = out.split(re);
            const lastPart = parts[parts.length - 1];
            if (lastPart && lastPart.trim().length > 0) {
                out = lastPart;
            }
        }
    }

    const junkLineRe =
        /^(vis hovedmenu|fortryd|luk|×|log ud|indstillinger|hent nye påmindelser|valgte underside|forside\s*\d*|beskeder\s*\d*|kontaktbog\s*\d*|kalender\s*\d*|dagbøger\s*\d*|ugeplan\s*&\s*lektier\s*\d*|blanketter\s*\d*|læsekontrakt\s*\d*|kontakt\s*\d*|links\s*\d*|dokumenter\s*\d*|billeder\s*\d*|planer\s*\d*|ugeplaner|lektiebog)$/i;

    const lines = out
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !junkLineRe.test(line));

    return cleanMultilineText(lines.join("\n"));
}

// Udtrækker læsbar tekst med pæne linjeskift
function extractReadableText(doc, rootEl) {
    const clone = rootEl.clone();
    clone.find("br").replaceWith("\n");
    clone.find("p, div, li, tr, h1, h2, h3, h4, h5, h6, section, article").each((_, el) => {
        doc(el).append("\n");
    });
    return stripSkoleIntraChrome(clone.text());
}

// Renser HTML for menuer, topbar, barn-vælger og popups, og returnerer hovedindholdet
function getCleanedContentRoot(html) {
    const doc = cheerio.load(html || "");

    doc(
        [
            "script",
            "style",
            "noscript",
            "svg",
            "template",
            "iframe",
            "header",
            "nav",
            "footer",
            "aside",
            '[role="navigation"]',
            '[role="banner"]',
            '[role="dialog"]',
            '[aria-hidden="true"]'
        ].join(", ")
    ).remove();

    doc("[class], [id]").each((_, el) => {
        const node = doc(el);
        const cls = String(node.attr("class") || "");
        const id = String(node.attr("id") || "");
        const combined = `${cls} ${id}`;
        if (
            /(^|[\s_-])(header|topbar|top-bar|navbar|nav-bar|sidebar|side-bar|main-menu|sub-menu|submenu|mobile-menu|navigation|breadcrumb|notification|reminder|modal|dialog|popup|overlay|child-?select|user-?menu|footer|skip-link|sk-menu|sk-nav|sk-header|sk-top|sk-drawer|sk-flyout)([\s_-]|$)/i.test(
                combined
            )
        ) {
            node.remove();
        }
    });

    doc("div, ul, section").each((_, el) => {
        const node = doc(el);
        if (node.find('main, [role="main"]').length > 0) return;
        const txt = cleanText(node.text());
        if (
            txt.length < 1200 &&
            ((txt.includes("Vis hovedmenu") && txt.includes("Log ud")) ||
                (txt.includes("Beskeder") && txt.includes("Kontaktbog") && txt.includes("Blanketter")))
        ) {
            node.remove();
        }
    });

    const contentSelectors = [
        "main",
        '[role="main"]',
        "#sk-main-content",
        ".sk-main-content",
        "#main-content",
        ".main-content",
        "#content",
        ".sk-content",
        ".sk-page-content",
        ".sk-page-body",
        ".sk-body-content"
    ];

    for (const sel of contentSelectors) {
        const el = doc(sel).first();
        if (el.length > 0 && cleanText(el.text()).length > 3) {
            return { doc, root: el };
        }
    }

    return { doc, root: doc("body").first() };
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
            Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "da-DK,da;q=0.9,en;q=0.8",
            ...extraHeaders
        };

        const cookieStr = buildCookieHeader(jar);
        if (cookieStr) {
            headers.Cookie = cookieStr;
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

async function submitForm(doc, formEl, pageUrl, jar, overrides = {}) {
    const form = doc(formEl);
    const actionAttr = form.attr("action") || pageUrl;
    const actionUrl = resolveHref(pageUrl, actionAttr) || pageUrl;
    const method = String(form.attr("method") || "POST").toUpperCase();

    const params = new URLSearchParams();
    form.find("input, select, textarea").each((_, el) => {
        const node = doc(el);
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
            Referer: pageUrl
        },
        body: params.toString()
    });
}

async function followAutoForms(page, jar) {
    let current = page;
    for (let step = 0; step < 5; step++) {
        const doc = cheerio.load(current.html || "");
        const samlInput = doc('input[name="SAMLResponse"], input[name="SAMLRequest"], input[name="wresult"]');
        if (samlInput.length > 0) {
            const form = samlInput.first().closest("form");
            if (form.length > 0) {
                current = await submitForm(doc, form, current.url, jar);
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

// Finder alle tilknyttede børn (f.eks. Emma & Philip) uden dubletter eller tekniske slugs
function extractChildrenFromHtml(html, currentUrl, baseUrl) {
    const childrenMap = new Map();

    function registerChild(fullUrl, linkText = "") {
        const match = String(fullUrl || "").match(/\/parent\/(\d+)\/([^/?#]+)/i);
        if (!match) return;

        const id = match[1];
        const rawSlug = match[2];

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

    const doc = cheerio.load(html || "");
    doc("a[href], option[value], [data-url]").each((_, el) => {
        const raw = doc(el).attr("href") || doc(el).attr("value") || doc(el).attr("data-url") || "";
        if (!raw) return;
        const resolved = resolveHref(currentUrl, raw);
        if (/\/parent\/\d+\/[^/?#]+/i.test(resolved)) {
            registerChild(resolved, doc(el).text());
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

function findMenuLink(doc, pageUrl, patterns) {
    let found = "";
    doc("a[href]").each((_, el) => {
        if (found) return;
        const href = doc(el).attr("href") || "";
        const text = cleanText(doc(el).text());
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
    const { doc, root } = getCleanedContentRoot(html);
    const items = [];
    const seen = new Set();

    const selectors = [
        ".sk-list-item",
        ".sk-message-item",
        ".sk-message-row",
        ".sk-thread-item",
        ".sk-bulletin-item",
        ".sk-news-item",
        ".sk-homework-item",
        ".sk-diary-entry",
        ".sk-weekly-plan-item",
        ".sk-card",
        "article",
        "ul > li",
        "table tbody tr"
    ];

    for (const sel of selectors) {
        root.find(sel).each((_, el) => {
            const node = doc(el);
            const rawReadable = extractReadableText(doc, node);
            if (!rawReadable || rawReadable.length < 4) return;

            const linkEl = node.find("a[href]").first();
            const href = linkEl.attr("href") ? resolveHref(pageUrl, linkEl.attr("href")) : pageUrl;

            const headingText = cleanText(
                node.find("h1, h2, h3, h4, .sk-title, .title, .subject, strong").first().text() ||
                linkEl.text()
            );

            const lines = rawReadable.split("\n").filter(Boolean);
            const title = headingText || lines[0] || "";
            if (!title || title.length < 2) return;
            if (/^(log ud|tilbage|forside|menu|indstillinger|hjælp|vis hovedmenu|fortryd|ugeplaner|lektiebog)$/i.test(title)) {
                return;
            }

            let bodyText = rawReadable;
            if (headingText && bodyText.startsWith(headingText)) {
                bodyText = cleanMultilineText(bodyText.slice(headingText.length));
            } else if (!headingText && lines.length > 1) {
                bodyText = cleanMultilineText(lines.slice(1).join("\n"));
            }

            const dateMatch = rawReadable.match(/\b\d{1,2}[./-]\d{1,2}(?:[./-]\d{2,4})?\b/);
            const meta = dateMatch ? `${fallbackMeta} • ${dateMatch[0]}` : fallbackMeta;
            const unread =
                node.hasClass("unread") ||
                node.hasClass("sk-unread") ||
                node.find(".unread, .sk-unread").length > 0;

            const dedupKey = `${title.toLowerCase()}|${bodyText.slice(0, 60).toLowerCase()}`;
            if (seen.has(dedupKey)) return;
            seen.add(dedupKey);

            items.push({
                title: title.slice(0, 140),
                text: bodyText.slice(0, 2000),
                meta,
                url: href || pageUrl,
                unread,
                childName,
                children: [childName]
            });
        });

        if (items.length >= 2) break;
    }

    if (items.length === 0) {
        const cleanedBody = extractReadableText(doc, root);
        if (cleanedBody && cleanedBody.length > 5) {
            const lines = cleanedBody.split("\n").filter(Boolean);
            const isEmptyNotice = /der er ingen|ingen ugeplaner|ingen beskeder|ingen opslag|ingen lektier/i.test(
                cleanedBody
            );
            const title = isEmptyNotice
                ? `Ingen ${fallbackMeta.toLowerCase()} lige nu`
                : lines[0] && lines[0].length <= 90
                    ? lines[0]
                    : `${fallbackMeta} (${childName})`;
            const text =
                !isEmptyNotice && lines.length > 1 && lines[0] === title
                    ? lines.slice(1).join("\n")
                    : cleanedBody;

            items.push({
                title,
                text: text.slice(0, 2000),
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

// Henter fuld tekst for de nyeste punkter (beskeder/lektier) når oversigten kun viser overskrift
async function enrichDetailBodies(items, pageUrl, jar, limit = 4) {
    const toEnrich = items
        .filter((it) => it.url && it.url !== pageUrl && (!it.text || it.text.length < 140))
        .slice(0, limit);

    await Promise.all(
        toEnrich.map(async (item) => {
            try {
                const detailPage = await fetchWithCookies(item.url, jar);
                if (isErrorPage(detailPage)) return;
                const { doc, root } = getCleanedContentRoot(detailPage.html);
                const fullText = extractReadableText(doc, root);
                if (fullText && fullText.length > (item.text || "").length) {
                    item.text = fullText.slice(0, 2500);
                }
            } catch (_) {}
        })
    );

    return items;
}

// Slår identiske beskeder/opslag på tværs af Emma og Philip sammen til ét punkt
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
        return { lektiebog: [], beskeder: [], opslagstavle: [] };
    }

    const homeDoc = cheerio.load(childHome.html);

    const directLektieLink = findMenuLink(homeDoc, childHome.url, [/lektiebog/i, /homeworkdiary/i, /\/diary/i]);
    const ugeplanMenuLink = findMenuLink(homeDoc, childHome.url, [/weeklyplan/i, /ugeplan/i, /lektier/i, /homework/i]);
    const beskederLink = findMenuLink(homeDoc, childHome.url, [/messaging/i, /besked/i, /messages/i]);
    const opslagLink = findMenuLink(homeDoc, childHome.url, [/bulletin/i, /opslagstavle/i, /nyheder/i, /frontpage/i]);

    // 1. Lektiebog (direkte eller via undermenuen i "Ugeplan & Lektier")
    let lektiePage = null;

    if (directLektieLink) {
        const candidate = await fetchFirstValidPage([directLektieLink], jar);
        if (!isErrorPage(candidate)) {
            lektiePage = candidate;
        }
    }

    if (!lektiePage && ugeplanMenuLink) {
        const menuPage = await fetchFirstValidPage([ugeplanMenuLink], jar);
        if (!isErrorPage(menuPage)) {
            const menuDoc = cheerio.load(menuPage.html);
            const subLektieLink = findMenuLink(menuDoc, menuPage.url, [
                /lektiebog/i,
                /homeworkdiary/i,
                /\/diary/i,
                /homework/i
            ]);
            if (subLektieLink && subLektieLink !== menuPage.url) {
                const subPage = await fetchFirstValidPage([subLektieLink], jar);
                if (!isErrorPage(subPage)) {
                    lektiePage = subPage;
                }
            }
            if (!lektiePage) {
                lektiePage = menuPage;
            }
        }
    }

    if (!lektiePage) {
        lektiePage = await fetchFirstValidPage(
            [
                `${child.prefixUrl}/item/weeklyplansandhomework/item/diary`,
                `${child.prefixUrl}/item/weeklyplansandhomework/item/homework`,
                `${child.prefixUrl}/item/diary`
            ],
            jar
        );
    }

    let lektieItems = isErrorPage(lektiePage)
        ? []
        : extractListItems(lektiePage.html, lektiePage.url, "Lektiebog", child.name);
    if (lektieItems.length > 0) {
        lektieItems = await enrichDetailBodies(lektieItems, lektiePage.url, jar, 4);
    }

    // 2. Beskeder (inkl. fuld beskedtekst for de nyeste)
    const beskederPage = await fetchFirstValidPage(
        [beskederLink, `${child.prefixUrl}/messaging`, `${child.prefixUrl}/Messaging/Index`],
        jar
    );
    let beskederItems = isErrorPage(beskederPage)
        ? []
        : extractListItems(beskederPage.html, beskederPage.url, "Besked", child.name);
    if (beskederItems.length > 0) {
        beskederItems = await enrichDetailBodies(beskederItems, beskederPage.url, jar, 4);
    }

    // 3. Opslagstavle / Forside
    const opslagPage =
        opslagLink && opslagLink !== childHome.url
            ? await fetchFirstValidPage([opslagLink, childHome.url], jar)
            : childHome;
    const opslagItems = isErrorPage(opslagPage)
        ? []
        : extractListItems(opslagPage.html, opslagPage.url, "Opslagstavle", child.name);

    return {
        lektiebog: lektieItems,
        beskeder: beskederItems,
        opslagstavle: opslagItems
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
            lektiebog: [],
            beskeder: [],
            opslagstavle: [],
            error: "ForældreIntra login mangler i Netlify Environment variables."
        };
    }

    const jar = new Map();

    let page = await fetchWithCookies(`${baseUrl}/Account/IdpLogin`, jar);
    page = await followAutoForms(page, jar);

    let doc = cheerio.load(page.html || "");
    let passInput = doc('input[type="password"]').first();

    if (passInput.length === 0) {
        const directLogin = findMenuLink(doc, page.url, [/almindelig/i, /brugernavn/i, /login/i, /parent/i]);
        if (directLogin) {
            page = await fetchWithCookies(directLogin, jar);
            page = await followAutoForms(page, jar);
            doc = cheerio.load(page.html || "");
            passInput = doc('input[type="password"]').first();
        }
    }

    if (passInput.length > 0) {
        const form = passInput.closest("form");
        const userInput = form
            .find('input[type="text"], input[type="email"], input[name*="user" i], input[name*="login" i]')
            .first();

        const userFieldName = userInput.attr("name") || "UserName";
        const passFieldName = passInput.attr("name") || "Password";

        page = await submitForm(doc, form, page.url, jar, {
            [userFieldName]: username,
            [passFieldName]: password
        });
        page = await followAutoForms(page, jar);
    }

    doc = cheerio.load(page.html || "");
    if (doc('input[type="password"]').length > 0) {
        throw new Error("Login til ForældreIntra fejlede. Tjek brugernavn og adgangskode i Netlify.");
    }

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
            lektiebog: [],
            beskeder: [],
            opslagstavle: extractListItems(page.html, page.url, "ForældreIntra", "ForældreIntra"),
            error: ""
        };
    }

    const allLektiebog = [];
    const allBeskeder = [];
    const allOpslag = [];

    for (const child of children) {
        const isCurrentPageThisChild = page.url.includes(`/parent/${child.id}/`);
        const data = await fetchChildData(child, jar, isCurrentPageThisChild ? page : null);
        allLektiebog.push(...data.lektiebog);
        allBeskeder.push(...data.beskeder);
        allOpslag.push(...data.opslagstavle);
    }

    return {
        configured: true,
        baseUrl,
        children: children.map((c) => c.name),
        lektiebog: mergeChildItems(allLektiebog),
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
                lektiebog: [],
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

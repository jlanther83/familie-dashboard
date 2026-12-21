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
    // Brug fornavnet fra sluggen (f.eks. "Emma" eller "Philip")
    const name = decodedSlug || cleanedText;
    if (!name || name.length > 35) return;

    const prefixUrl = `${baseUrl}/parent/${id}/${rawSlug}`;

    // Registrér KUN ét barn pr. numerisk ID, så dubletter som "Emmaitem" aldrig opstår
    if (!childrenMap.has(id)) {
        childrenMap.set(id, {
            id,
            name,
            prefixUrl,
            homeUrl: fullUrl.includes("/parent/") ? fullUrl : `${prefixUrl}/Index`
        });
    } else {
        const existing = childrenMap.get(id);
        // Opdater homeUrl hvis vi finder en bedre forside-URL (f.eks. /Index eller /Frontpage)
        if (/\/(index|frontpage)(\?|$)/i.test(fullUrl)) {
            existing.homeUrl = fullUrl;
        }
    }
}

// 1. Registrér barnet fra den aktuelle URL
registerChild(currentUrl);

// 2. Find alle links til børn i navigation / barn-skifter på siden
const $= cheerio.load(html);$("a[href], option[value], [data-url]").each((_, el) => {
    const raw = $(el).attr("href") || $(el).attr("value") \vert{}\vert{} $(el).attr("data-url") || "";
    if (!raw) return;
    const resolved = resolveHref(currentUrl, raw);
    if (/\/parent\/\d+\/[^/?#]+/i.test(resolved)) {
        registerChild(resolved, $(el).text());
    }
});

return [...childrenMap.values()];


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

function parseConfiguredChildPaths(baseUrl) {

async function fetchChildData(child, jar, existingHomePage = null) {
// Prøv barnets forside-URL samt kendte SkoleIntra-forsider så vi undgår 404
const childHome = (existingHomePage && !isErrorPage(existingHomePage))
? existingHomePage
: await fetchFirstValidPage([
child.homeUrl,
${child.prefixUrl}/Index,
${child.prefixUrl}/Frontpage,
${child.prefixUrl}/,
child.prefixUrl
], jar);

if (isErrorPage(childHome)) {
    return { ugeplan: [], beskeder: [], opslagstavle: [] };
}

const $home = cheerio.load(childHome.html);

const ugeplanLink = findMenuLink($home, childHome.url, [/weeklyplan/i, /ugeplan/i, /lektiebog/i, /homework/i]);
const beskederLink = findMenuLink($home, childHome.url, [/messaging/i, /besked/i, /messages/i]);
const opslagLink = findMenuLink($home, childHome.url, [/bulletin/i, /opslagstavle/i, /nyheder/i, /frontpage/i]);

// 1. Ugeplan: Hent ugeplan-siden (og følg automatisk undermenu-linket "Ugeplaner", hvis siden kun viser menuen)
let ugeplanPage = await fetchFirstValidPage([
    ugeplanLink,
    `${child.prefixUrl}/item/weeklyplansandhomework/item/class`,
    `${child.prefixUrl}/item/weeklyplansandhomework`,
    `${child.prefixUrl}/diary`
], jar);

if (!isErrorPage(ugeplanPage)) {
    const $up = cheerio.load(ugeplanPage.html);
    const subUgeplanLink = findMenuLink($up, ugeplanPage.url, [/\/weeklyplansandhomework\/item\/class/i, /^ugeplaner?$/i, /weeklyplan/i]);
    if (subUgeplanLink && subUgeplanLink !== ugeplanPage.url) {
        const deeperPage = await fetchFirstValidPage([subUgeplanLink], jar);
        if (!isErrorPage(deeperPage)) {
            ugeplanPage = deeperPage;
        }
    }
}

// 2. Beskeder
const beskederPage = await fetchFirstValidPage([
    beskederLink,
    `${child.prefixUrl}/messaging`,
    `${child.prefixUrl}/Messaging/Index`
], jar);

// 3. Opslagstavle
const opslagPage = (opslagLink && opslagLink !== childHome.url)
    ? await fetchFirstValidPage([opslagLink, childHome.url], jar)
    : childHome;

return {
    ugeplan: isErrorPage(ugeplanPage) ? [] : extractListItems(ugeplanPage.html, ugeplanPage.url, "Ugeplan", child.name),
    beskeder: isErrorPage(beskederPage) ? [] : extractListItems(beskederPage.html, beskederPage.url, "Besked", child.name),
    opslagstavle: isErrorPage(opslagPage) ? [] : extractListItems(opslagPage.html, opslagPage.url, "Opslagstavle", child.name)
};


}

async function loginAndFetchIntra() {

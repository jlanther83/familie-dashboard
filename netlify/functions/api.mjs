import { getDatabase } from "@netlify/database";

const db = getDatabase();

// Slå caching helt fra i både Netlify CDN og Safari på iPad/iPhone
const NO_CACHE_HEADERS = {
    "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    "Pragma": "no-cache",
    "Expires": "0"
};

async function getAllItems() {
    return await db.sql`
        SELECT id, text, checked, created_at
        FROM shopping_items
        ORDER BY checked ASC, created_at DESC
    `;
}

export default async (req) => {
    try {
        // Hent indkøbsliste og indstillinger
        if (req.method === "GET") {
            const items = await getAllItems();
            const settingsRows = await db.sql`
                SELECT value FROM dashboard_settings WHERE key = 'main' LIMIT 1
            `;

            return Response.json(
                {
                    items,
                    settings: settingsRows[0]?.value || null
                },
                { headers: NO_CACHE_HEADERS }
            );
        }

        // Opdater indkøbsliste eller indstillinger
        if (req.method === "POST") {
            const body = await req.json();

            if (body.action === "add_item" && body.text) {
                const createdAt = Number(body.createdAt) || Date.now();
                const inserted = await db.sql`
                    INSERT INTO shopping_items (text, checked, created_at)
                    VALUES (${String(body.text).trim()}, FALSE, ${createdAt})
                    RETURNING id, text, checked, created_at
                `;
                const items = await getAllItems();
                return Response.json(
                    { item: inserted[0], items },
                    { headers: NO_CACHE_HEADERS }
                );
            }

            if (body.action === "toggle_item" && body.id) {
                await db.sql`
                    UPDATE shopping_items
                    SET checked = ${Boolean(body.checked)}
                    WHERE id = ${Number(body.id)}
                `;
                const items = await getAllItems();
                return Response.json(
                    { ok: true, items },
                    { headers: NO_CACHE_HEADERS }
                );
            }

            if (body.action === "delete_item" && body.id) {
                await db.sql`
                    DELETE FROM shopping_items
                    WHERE id = ${Number(body.id)}
                `;
                const items = await getAllItems();
                return Response.json(
                    { ok: true, items },
                    { headers: NO_CACHE_HEADERS }
                );
            }

            if (body.action === "clear_checked") {
                await db.sql`
                    DELETE FROM shopping_items
                    WHERE checked = TRUE
                `;
                const items = await getAllItems();
                return Response.json(
                    { ok: true, items },
                    { headers: NO_CACHE_HEADERS }
                );
            }

            if (body.action === "save_settings" && body.settings) {
                await db.sql`
                    INSERT INTO dashboard_settings (key, value)
                    VALUES ('main', ${JSON.stringify(body.settings)}::jsonb)
                    ON CONFLICT (key)
                    DO UPDATE SET value = EXCLUDED.value
                `;
                return Response.json(
                    { ok: true },
                    { headers: NO_CACHE_HEADERS }
                );
            }

            return Response.json(
                { error: "Ukendt handling" },
                { status: 400, headers: NO_CACHE_HEADERS }
            );
        }

        return new Response("Method Not Allowed", {
            status: 405,
            headers: NO_CACHE_HEADERS
        });
    } catch (err) {
        return Response.json(
            { error: err.message },
            { status: 500, headers: NO_CACHE_HEADERS }
        );
    }
};

export const config = {
    path: "/api/dashboard"
};

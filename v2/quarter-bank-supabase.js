/**
 * Supabase persistence for V2 quarter bank.
 * Stores CSV rows in chunked JSONB; overwrites active quarter only.
 */
(function (global) {
    'use strict';

    const CHUNK_SIZE = 1500;
    const INSERT_BATCH = 4;

    function getClient() {
        if (global.__reportSupabaseClient) return global.__reportSupabaseClient;
        if (typeof global.getSupabaseClient === 'function') return global.getSupabaseClient();
        return null;
    }

    function isMissingTableError(err) {
        const msg = String(err?.message || err?.details || err || '').toLowerCase();
        const code = String(err?.code || '');
        return code === '42P01' || code === 'PGRST205' || msg.includes('does not exist') || msg.includes('could not find the table');
    }

    async function probeTables(client) {
        if (!client) return { ok: false, reason: 'no_client' };
        const { error } = await client.from('artists').select('id').limit(1);
        if (error) {
            if (isMissingTableError(error)) return { ok: false, reason: 'tables_missing' };
            return { ok: false, reason: error.message || 'probe_failed' };
        }
        return { ok: true };
    }

    async function ensureArtist(client, artistName, recordLabel) {
        const artistKey = global.RepQuarterBank.slugifyArtistKey(artistName);
        const { data, error } = await client.from('artists').upsert({
            artist_key: artistKey,
            artist_name: artistName,
            record_label: recordLabel || null,
            updated_at: new Date().toISOString()
        }, { onConflict: 'artist_key' }).select('id, artist_key, artist_name, active_quarter').single();
        if (error) throw error;
        return data;
    }

    function storefrontKeyOf(bankOrKey) {
        const raw = bankOrKey && typeof bankOrKey === 'object' ? bankOrKey.storefrontKey : bankOrKey;
        return global.RepQuarterBank.normalizeStorefrontKey(raw);
    }

    function mapQuartersToBank(bank, quarters) {
        (quarters || []).forEach(q => {
            bank.quarters[q.quarter_key] = {
                status: q.status || 'active',
                rowCount: q.row_count || 0,
                uploadedAt: q.uploaded_at || null,
                bankedAt: q.banked_at || null,
                fileName: q.file_name || null
            };
        });
    }

    async function loadBankFromSupabase(artistName, recordLabel, storefrontKey) {
        const client = getClient();
        if (!client) throw new Error('Supabase client not ready.');
        const sf = storefrontKeyOf(storefrontKey);
        const artist = await ensureArtist(client, artistName, recordLabel);
        const { data: quarters, error } = await client
            .from('artist_quarters')
            .select('quarter_key, status, row_count, file_name, uploaded_at, banked_at, storefront_key')
            .eq('artist_id', artist.id)
            .eq('storefront_key', sf)
            .order('quarter_key');
        if (error) throw error;

        const bank = global.RepQuarterBank.createEmptyBank(artistName, 'sales', sf);
        bank.artistId = artist.id;
        bank.storefrontKey = sf;
        bank.activeQuarter = null;
        bank._supabase = true;
        bank._sessionRows = {};
        mapQuartersToBank(bank, quarters);
        const active = (quarters || []).find(q => q.status === 'active');
        bank.activeQuarter = active?.quarter_key || (quarters && quarters.length ? quarters[quarters.length - 1].quarter_key : null);
        return bank;
    }

    async function loadQuarterRows(client, artistId, quarterKey, storefrontKey) {
        const sf = storefrontKeyOf(storefrontKey);
        const out = [];
        const pageSize = 8;
        for (let from = 0; ; from += pageSize) {
            let data = null;
            let error = null;
            for (let attempt = 0; attempt < 2; attempt++) {
                const res = await client
                    .from('artist_quarter_chunks')
                    .select('chunk_index, rows')
                    .eq('artist_id', artistId)
                    .eq('storefront_key', sf)
                    .eq('quarter_key', quarterKey)
                    .order('chunk_index', { ascending: true })
                    .range(from, from + pageSize - 1);
                data = res.data;
                error = res.error;
                if (!error) break;
            }
            if (error) throw error;
            if (!data || !data.length) break;
            data.forEach(chunk => {
                if (Array.isArray(chunk.rows)) chunk.rows.forEach(r => out.push(r));
            });
            if (data.length < pageSize) break;
        }
        return out;
    }

    async function hydrateBankRows(bank, options) {
        if (!bank?.artistId) return bank;
        const client = getClient();
        if (!client) throw new Error('Supabase client not ready.');
        const quarterKeysOpt = options?.quarterKeys || null;
        const onlyQuarter = options?.quarterKey || null;
        const keys = quarterKeysOpt?.length
            ? quarterKeysOpt
            : onlyQuarter
                ? [onlyQuarter]
                : global.RepQuarterBank.listQuarterKeys(bank);
        bank._sessionRows = bank._sessionRows || {};
        for (const qk of keys) {
            const known = Number(bank.quarters?.[qk]?.rowCount) || 0;
            const have = bank._sessionRows[qk]?.length || 0;
            if (have && (!known || have >= known)) continue;
            const rows = await loadQuarterRows(client, bank.artistId, qk, bank.storefrontKey);
            bank._sessionRows[qk] = rows;
            if (bank.quarters[qk]) {
                bank.quarters[qk].rows = rows;
                bank.quarters[qk].rowCount = rows.length;
            }
        }
        return bank;
    }

    async function saveQuarterRows(bank, quarterKey, rows, meta) {
        if (!bank?.artistId) throw new Error('Artist not synced to Supabase yet.');
        const client = getClient();
        if (!client) throw new Error('Supabase client not ready.');

        const sf = storefrontKeyOf(bank);
        const { data: existing, error: readErr } = await client
            .from('artist_quarters')
            .select('status')
            .eq('artist_id', bank.artistId)
            .eq('storefront_key', sf)
            .eq('quarter_key', quarterKey)
            .maybeSingle();
        if (readErr) throw readErr;
        if (existing?.status === 'banked') {
            throw new Error(`Quarter ${quarterKey} is banked in Supabase. Re-open it before overwriting.`);
        }

        const { error: delErr } = await client
            .from('artist_quarter_chunks')
            .delete()
            .eq('artist_id', bank.artistId)
            .eq('storefront_key', sf)
            .eq('quarter_key', quarterKey);
        if (delErr) throw delErr;

        const chunks = [];
        for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
            chunks.push({
                artist_id: bank.artistId,
                storefront_key: sf,
                quarter_key: quarterKey,
                chunk_index: Math.floor(i / CHUNK_SIZE),
                rows: rows.slice(i, i + CHUNK_SIZE)
            });
        }
        for (let i = 0; i < chunks.length; i += INSERT_BATCH) {
            const batch = chunks.slice(i, i + INSERT_BATCH);
            const { error: insErr } = await client.from('artist_quarter_chunks').insert(batch);
            if (insErr) throw insErr;
        }

        const now = new Date().toISOString();
        const { error: qErr } = await client.from('artist_quarters').upsert({
            artist_id: bank.artistId,
            storefront_key: sf,
            quarter_key: quarterKey,
            status: 'active',
            row_count: rows.length,
            file_name: meta?.fileName || null,
            uploaded_at: now
        }, { onConflict: 'artist_id,storefront_key,quarter_key' });
        if (qErr) throw qErr;

        if (sf === 'global') {
            const { error: aErr } = await client.from('artists').update({
                active_quarter: quarterKey,
                updated_at: now
            }).eq('id', bank.artistId);
            if (aErr) throw aErr;
        }

        bank.activeQuarter = quarterKey;
        bank._sessionRows = bank._sessionRows || {};
        bank._sessionRows[quarterKey] = rows;
        bank.quarters[quarterKey] = {
            status: 'active',
            rows,
            rowCount: rows.length,
            uploadedAt: now,
            fileName: meta?.fileName || null,
            bankedAt: bank.quarters[quarterKey]?.bankedAt || null
        };
        global.RepQuarterBank.saveBank(bank);
        return bank;
    }

    async function setQuarterStatus(bank, quarterKey, status) {
        if (!bank?.artistId) throw new Error('Artist not synced to Supabase yet.');
        const client = getClient();
        if (!client) throw new Error('Supabase client not ready.');

        const updates = { status };
        if (status === 'banked') updates.banked_at = new Date().toISOString();
        if (status === 'active') updates.banked_at = null;

        const { error } = await client
            .from('artist_quarters')
            .update(updates)
            .eq('artist_id', bank.artistId)
            .eq('storefront_key', storefrontKeyOf(bank))
            .eq('quarter_key', quarterKey);
        if (error) throw error;

        if (status === 'active') {
            if (storefrontKeyOf(bank) === 'global') {
                await client.from('artists').update({
                    active_quarter: quarterKey,
                    updated_at: new Date().toISOString()
                }).eq('id', bank.artistId);
            }
            bank.activeQuarter = quarterKey;
        } else if (status === 'banked' && bank.activeQuarter === quarterKey) {
            const next = global.RepQuarterBank.listQuarterKeys(bank)
                .find(qk => qk !== quarterKey && bank.quarters[qk]?.status === 'active');
            bank.activeQuarter = next || null;
            if (storefrontKeyOf(bank) === 'global') {
                await client.from('artists').update({
                    active_quarter: bank.activeQuarter,
                    updated_at: new Date().toISOString()
                }).eq('id', bank.artistId);
            }
        }

        if (bank.quarters[quarterKey]) {
            bank.quarters[quarterKey].status = status;
            if (status === 'banked') bank.quarters[quarterKey].bankedAt = updates.banked_at;
        }
        global.RepQuarterBank.saveBank(bank);
        return bank;
    }

    function numericField(value) {
        if (value == null || value === '') return 0;
        const n = Number(String(value).replace(/[^0-9.-]/g, ''));
        return Number.isFinite(n) ? n : 0;
    }

    function contributionFromRollup(rollup, storefrontKey) {
        const currency = String(rollup?.currency || 'GBP').toUpperCase();
        return {
            key: storefrontKey,
            label: rollup?.storefrontLabel || (storefrontKey === 'global' ? 'Global' : storefrontKey),
            currency: currency === 'EUR' || currency === 'USD' ? currency : 'GBP',
            revenueAmount: rollup?.revenueAmount != null ? numericField(rollup.revenueAmount) : numericField(rollup?.revenue),
            ordersCount: rollup?.ordersCount != null ? numericField(rollup.ordersCount) : numericField(rollup?.orders),
            itemsCount: rollup?.itemsCount != null ? numericField(rollup.itemsCount) : numericField(rollup?.items),
            chartUnitsCount: rollup?.chartUnitsCount != null ? numericField(rollup.chartUnitsCount) : numericField(rollup?.chartUnits),
            sessionsCount: rollup?.sessionsCount == null || rollup.sessionsCount === '' ? null : numericField(rollup.sessionsCount),
            computedAt: rollup?.computedAt || null
        };
    }

    function toGbp(amount, currency) {
        const code = currency || 'GBP';
        const n = Number(amount) || 0;
        if (code === 'GBP') return n;
        const perGbp = code === 'EUR' ? 1.17 : code === 'USD' ? 1.27 : 1;
        return n / perGbp;
    }

    function formatGbp(amount) {
        return '£' + Number(amount || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function sumStorefrontRollup(storefronts) {
        let orders = 0;
        let items = 0;
        let chartUnits = 0;
        let revenueGbp = 0;
        let sessions = 0;
        let sessionsComplete = true;
        Object.values(storefronts || {}).forEach(part => {
            orders += numericField(part.ordersCount);
            items += numericField(part.itemsCount);
            chartUnits += numericField(part.chartUnitsCount);
            revenueGbp += toGbp(part.revenueAmount, part.currency);
            if (part.sessionsCount == null) sessionsComplete = false;
            else sessions += numericField(part.sessionsCount);
        });
        const aov = orders > 0 ? revenueGbp / orders : 0;
        return {
            revenue: formatGbp(revenueGbp),
            revenueAmount: revenueGbp,
            currency: 'GBP',
            revenueCurrency: 'GBP',
            orders: Math.round(orders).toLocaleString(),
            ordersCount: orders,
            items: Math.round(items).toLocaleString(),
            itemsCount: items,
            aov: formatGbp(aov),
            chartUnits: Math.round(chartUnits).toLocaleString(),
            chartUnitsCount: chartUnits,
            sessionsCount: sessionsComplete ? sessions : null,
            conversionRate: sessionsComplete && sessions > 0
                ? ((orders / sessions) * 100).toFixed(1) + '%'
                : null,
            scope: 'storefront_sum',
            storefronts
        };
    }

    async function saveArtistRollup(bank, rollup) {
        if (!bank?.artistId || !rollup) return;
        const client = getClient();
        if (!client) return;
        const sf = storefrontKeyOf(bank);
        const summary = global.RepQuarterBank.buildBankSummary(bank);
        const { data: existing, error: readErr } = await client
            .from('artist_rollups')
            .select('rollup, banked_quarters')
            .eq('artist_id', bank.artistId)
            .maybeSingle();
        if (readErr) throw readErr;

        const prev = existing?.rollup && typeof existing.rollup === 'object' ? existing.rollup : {};
        const storefronts = { ...(prev.storefronts || {}) };
        if (!prev.storefronts && sf !== 'global' && (prev.orders || prev.revenue || prev.revenueAmount)) {
            storefronts.global = contributionFromRollup(prev, 'global');
        }
        storefronts[sf] = contributionFromRollup({
            ...rollup,
            storefrontLabel: rollup.storefrontLabel
        }, sf);
        const merged = sumStorefrontRollup(storefronts);
        merged.computedAt = new Date().toISOString();
        const banked = Array.from(new Set([...(existing?.banked_quarters || []), ...(summary.bankedQuarters || [])]));
        await client.from('artist_rollups').upsert({
            artist_id: bank.artistId,
            rollup: merged,
            banked_quarters: sf === 'global' ? summary.bankedQuarters : banked,
            active_quarter: sf === 'global' ? summary.activeQuarter : (prev.activeQuarter || summary.activeQuarter),
            updated_at: merged.computedAt
        }, { onConflict: 'artist_id' });
        return merged;
    }

    async function listArtists(client) {
        if (!client) return [];
        const { data, error } = await client
            .from('artists')
            .select('artist_name, artist_key, record_label, updated_at')
            .order('artist_name', { ascending: true });
        if (error) throw error;
        return data || [];
    }

    /**
     * Hard-reset one artist's sales bank in Supabase (chunks + quarters + rollup).
     * Keeps the artists directory row so the name still appears for re-upload.
     * Does not modify published reports — republish after uploading correct CSVs.
     */
    async function deleteArtistBank(artistName) {
        const client = getClient();
        if (!client) throw new Error('Supabase client not ready.');
        const artistKey = global.RepQuarterBank.slugifyArtistKey(artistName);
        const { data: artist, error } = await client
            .from('artists')
            .select('id, artist_key, artist_name')
            .eq('artist_key', artistKey)
            .maybeSingle();
        if (error) throw error;
        if (!artist?.id) {
            return { deleted: false, artistKey, reason: 'not_in_supabase' };
        }

        const { error: chunkErr } = await client
            .from('artist_quarter_chunks')
            .delete()
            .eq('artist_id', artist.id);
        if (chunkErr) throw chunkErr;

        const { error: quarterErr } = await client
            .from('artist_quarters')
            .delete()
            .eq('artist_id', artist.id);
        if (quarterErr) throw quarterErr;

        const { error: rollupErr } = await client
            .from('artist_rollups')
            .delete()
            .eq('artist_id', artist.id);
        if (rollupErr && !isMissingTableError(rollupErr)) throw rollupErr;

        const { error: artistErr } = await client
            .from('artists')
            .update({ active_quarter: null, updated_at: new Date().toISOString() })
            .eq('id', artist.id);
        if (artistErr) throw artistErr;

        return {
            deleted: true,
            artistId: artist.id,
            artistKey: artist.artist_key || artistKey,
            artistName: artist.artist_name || artistName
        };
    }

    function normalizeSkuEntry(entry) {
        const sku = String(entry?.sku || '').trim();
        if (!sku) return null;
        return {
            sku,
            product_title: String(entry.product_title || '').trim(),
            variant_title: String(entry.variant_title || '').trim(),
            product_type: String(entry.product_type || '').trim() || null,
            artist_name: String(entry.artist_name || '').trim() || null,
            record_label: String(entry.record_label || '').trim() || null
        };
    }

    async function upsertProductSkus(entries) {
        const rows = (entries || []).map(normalizeSkuEntry).filter(Boolean);
        if (!rows.length) return { added: 0, seen: 0, total: null };
        const client = getClient();
        if (!client) throw new Error('Supabase client not ready.');

        const { data: rpcData, error: rpcError } = await client.rpc('upsert_product_skus', { entries: rows });
        if (!rpcError) {
            const result = rpcData && typeof rpcData === 'object' ? rpcData : {};
            return {
                added: Number(result.added) || 0,
                seen: Number(result.seen) || rows.length,
                total: result.total == null ? null : Number(result.total)
            };
        }
        if (!isMissingTableError(rpcError) && !String(rpcError.message || '').toLowerCase().includes('could not find the function')) {
            throw rpcError;
        }

        const skus = rows.map(r => r.sku);
        const { data: existingRows, error: existingErr } = await client
            .from('product_skus')
            .select('sku')
            .in('sku', skus);
        if (existingErr) throw existingErr;
        const existing = new Set((existingRows || []).map(r => r.sku));
        const { error: upsertErr } = await client.from('product_skus').upsert(rows, { onConflict: 'sku' });
        if (upsertErr) throw upsertErr;
        const added = rows.filter(r => !existing.has(r.sku)).length;
        const { count } = await client.from('product_skus').select('sku', { count: 'exact', head: true });
        return { added, seen: rows.length, total: count };
    }

    global.RepQuarterBankSupabase = {
        CHUNK_SIZE,
        getClient,
        isMissingTableError,
        probeTables,
        ensureArtist,
        listArtists,
        loadBankFromSupabase,
        loadQuarterRows,
        hydrateBankRows,
        saveQuarterRows,
        setQuarterStatus,
        saveArtistRollup,
        deleteArtistBank,
        upsertProductSkus
    };
})(typeof window !== 'undefined' ? window : globalThis);
